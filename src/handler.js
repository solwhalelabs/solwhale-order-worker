// Order intake handler. Pure request -> response logic with injected side effects so it can be
// unit-tested without the Workers runtime. See src/index.js for the Workers entry point.
//
// POST /order     -> validates product + target + email, creates a server-side order ID and
//                    Solana Pay reference, emails the private details to the intake inbox, and
//                    returns the exact amount / recipient / reference / memo to the browser.
// POST /order/tx  -> optional: the browser reports its own transaction ID for its own order
//                    (authorised by the tx_token from /order). Only a pointer; the poller still
//                    verifies everything on-chain.
// GET  /health    -> {"ok":true}
// POST /rpc/scan  -> Dust Sweeper full scan: getTokenAccountsByOwner (Token, Token-2022) and getMultipleAccounts,
//                    plus getTokenLargestAccounts for Token Check's Top holders; read-only, forwarded to Helius
//                    with the server-side key (src/scan-proxy.js).
// POST /mail/send -> box-only, Ed25519-signed (MAIL_PUBKEY only; no fallback to INTAKE_PUBKEY): sends one
//                    fixed-template mail (customer confirmation, report delivery, internal alert)
//                    From/Reply-To support@ through the EMAIL binding (src/mail.js). No free text, no CORS,
//                    refused when Origin is present. Refused with 401 when MAIL_PUBKEY is unset.
// GET  /intake/pending, POST /intake/ack -> box-only pull of the signed order blocks (src/intake-api.js);
//                    Ed25519-authenticated, no CORS, refused when an Origin header is present.
//
// The buyer's email never leaves this Worker except inside the intake email and the fixed-template
// confirmation mails sent through /mail/send. It is never put in
// the memo, the reference, the Solana Pay link, or any response.
import {
  SALES_SOL, SOLANA_USDC_MINT, USDC_DECIMALS, SOL_DECIMALS, PRODUCTS, ORDER_TTL_SECONDS,
  QUOTE_TTL_SECONDS, MAX_SOL_LAMPORTS, RAYDIUM_SOL_VAULT, RAYDIUM_USDC_VAULT, DEFAULT_SOLANA_RPC,
  DEFAULT_ALLOWED_ORIGIN, ORDER_ID_RE, CC_TIERS, CC_MIN_CUSTOM_USDC, CC_MAX_CUSTOM_USDC, CC_SESSION_SECONDS,
  CC_MAX_SOL_LAMPORTS, CC_REFUND_TERMS, CC_DISCLAIMER, SALES_EVM, BASE_USDC, BASE_CHAIN_ID, EVM_MAX_UNIQUE,
} from "./config.js";
import { isSolanaAddress, randomReference } from "./b58.js";
import { signedBlock, txHintBlock, txToken, mime, tag, importSigningKey, ccRequestBlock, unb64url, signHex } from "./intake.js";
import { putPending, verifyIntakeAuth, listPending, ack, AuthError } from "./intake-api.js";
import { SCAN_PATH, handleScan } from "./scan-proxy.js";
import { validateToolRequest, requestText, RequestError } from "./request.js";
import { sendTemplatedMail, MailError, MAX_MAIL_BODY } from "./mail.js";

const ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}$/;
const MAX_BODY = 16384;

export class HttpError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

// ---- amounts (BigInt, no floats for USDC) ----
export function toAtomic(str, decimals) {
  if (typeof str !== "string" || !/^\d+(\.\d+)?$/.test(str)) throw new Error("bad decimal");
  const [i, f = ""] = str.split(".");
  if (f.length > decimals) throw new Error("too many decimals");
  return BigInt(i + f.padEnd(decimals, "0"));
}
export function fromAtomic(v, decimals) {
  const s = v.toString().padStart(decimals + 1, "0");
  const i = s.slice(0, s.length - decimals), f = s.slice(s.length - decimals).replace(/0+$/, "");
  return f ? i + "." + f : i;
}

export function orderId(randomBytes) {
  const b = randomBytes(8);
  let s = "SWP-";
  for (let i = 0; i < 8; i++) s += ID_CHARS[b[i] % 36];   // 256 % 36 bias is negligible for an ID
  return s;
}

export function validEmail(e) {
  return typeof e === "string" && e.length <= 64 && EMAIL_RE.test(e);
}

export function solanaPayUrl({ recipient, amount, splToken, reference, label, message, memo }) {
  const q = [["amount", amount]];
  if (splToken) q.push(["spl-token", splToken]);
  q.push(["reference", reference]);
  if (label) q.push(["label", label]);
  if (message) q.push(["message", message]);
  if (memo) q.push(["memo", memo]);
  return "solana:" + recipient + "?" + q.map(([k, v]) => k + "=" + encodeURIComponent(v)).join("&");
}

// ---- SOL price (on-chain Raydium reserves) ----
export async function solUsd(fetchFn, rpcUrl) {
  const r = await fetchFn(rpcUrl, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getMultipleAccounts",
      params: [[RAYDIUM_SOL_VAULT, RAYDIUM_USDC_VAULT], { encoding: "jsonParsed", commitment: "confirmed" }] }),
  });
  if (!r.ok) throw new Error("rpc http " + r.status);
  const j = await r.json();
  const v = j && j.result && j.result.value;
  const amt = (x) => parseFloat(x.data.parsed.info.tokenAmount.uiAmountString);
  const s = amt(v[0]), u = amt(v[1]);
  const p = u / s;
  if (!(s > 0 && u > 0 && isFinite(p) && p > 1 && p < 100000)) throw new Error("price out of range");
  return p;
}

export function lamportsFor(usdcAtomic, usd) {
  // Same rounding as the poller's quote.py: round(usdc / usd * 1e9 / 1e6).
  return BigInt(Math.round(Number(usdcAtomic) / usd * 1e9 / 1e6));
}

// ---- CORS ----
function allowedOrigin(env) { return (env.ALLOWED_ORIGIN || DEFAULT_ALLOWED_ORIGIN).trim(); }
function cors(env, origin) {
  const h = { "vary": "Origin" };
  if (origin && origin === allowedOrigin(env)) {
    h["access-control-allow-origin"] = origin;
    h["access-control-allow-methods"] = "POST, OPTIONS";
    h["access-control-allow-headers"] = "content-type";
    h["access-control-max-age"] = "600";
  }
  return h;
}
function json(status, obj, extra) {
  return new Response(JSON.stringify(obj), { status, headers: {
    "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
    "x-content-type-options": "nosniff", ...extra } });
}

// ---- rate limiting ----
// Two layers, both always on. The Workers Rate Limiting binding (ORDER_LIMITER) is per-location,
// eventually consistent and permissive, so a fast burst can pass it; a live test on 29 Nov 2026 saw
// 100 requests from one IP in about 70 s with no 429. The per-isolate counter below therefore runs on
// every request too, not only when the binding is missing. A request is refused if either layer says so.
const memoryHits = new Map();
export function _resetMemoryLimiter() { memoryHits.clear(); }
function memoryLimited(env, key, nowMs) {
  const windowMs = 60 * 1000, max = Number(env.FALLBACK_RATE_MAX || 10);
  const hits = (memoryHits.get(key) || []).filter((t) => nowMs - t < windowMs);
  hits.push(nowMs); memoryHits.set(key, hits);
  if (memoryHits.size > 5000) memoryHits.clear();
  return hits.length > max;
}
// IPv6 clients often get a new address per connection inside one /64 (privacy addresses, some
// proxies), so a per-address key never trips. Count IPv6 by its /64 network; IPv4 stays per address.
export function rateKeyIp(ip) {
  if (!ip.includes(":")) return ip;
  let parts = ip.split("%")[0].toLowerCase().split("::");
  const head = parts[0] ? parts[0].split(":") : [];
  const tail = parts.length > 1 && parts[1] ? parts[1].split(":") : [];
  const full = parts.length > 1 ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail] : head;
  return full.slice(0, 4).map((h) => (parseInt(h || "0", 16) || 0).toString(16)).join(":") + "::/64";
}
async function rateLimited(env, key, nowMs) {
  const local = memoryLimited(env, key, nowMs);
  let bound = false;
  if (env.ORDER_LIMITER && typeof env.ORDER_LIMITER.limit === "function") {
    try { const { success } = await env.ORDER_LIMITER.limit({ key }); bound = success === false; }
    catch { bound = false; }   // binding error: the local counter still applies
  }
  if (local || bound) console.log("rate_limited path=" + key.split(":")[0] + " by=" + (bound ? "binding" : "isolate"));
  return local || bound;
}

// ---- Turnstile: server-side siteverify, enforced whenever the TURNSTILE_SECRET secret is set ----
// The secret only ever comes from the Worker's environment (`wrangler secret put TURNSTILE_SECRET`);
// it is never in the repo, a response or a log line. Without it the check is off and the Worker
// logs one warning per isolate so a missing secret is visible in `wrangler tail`.
export const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TURNSTILE_MISSING = "Please complete the check above the button, then try again.";
const TURNSTILE_FAILED = "The check did not pass or has expired. Please complete it again and try again.";
let turnstileWarned = false;
export function _resetTurnstileWarning() { turnstileWarned = false; }
async function turnstileCheck(env, fetchFn, token, ip) {
  if (!env.TURNSTILE_SECRET) {
    if (!turnstileWarned) { turnstileWarned = true; console.warn("TURNSTILE_SECRET is not set: orders are accepted without a Turnstile check."); }
    return;
  }
  if (typeof token !== "string" || !token) throw new HttpError(400, "turnstile", TURNSTILE_MISSING);
  if (token.length > 2048) throw new HttpError(400, "turnstile", TURNSTILE_FAILED);
  const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token });
  if (ip && ip !== "unknown") form.set("remoteip", ip);
  let j = null;
  try {
    const r = await fetchFn(TURNSTILE_VERIFY_URL, { method: "POST", body: form });
    j = await r.json();
  } catch { j = null; }
  if (j && j.success === true) return;
  // Fail closed. Log only Cloudflare's error codes (never the token or the secret).
  const codes = j && Array.isArray(j["error-codes"]) ? j["error-codes"].filter((c) => typeof c === "string").slice(0, 5).join(",") : "no-answer";
  console.warn("Turnstile check failed: " + codes);
  throw new HttpError(400, "turnstile", TURNSTILE_FAILED);
}

async function readJson(request) {
  const ct = request.headers.get("content-type") || "";
  if (!ct.toLowerCase().startsWith("application/json")) throw new HttpError(415, "content_type", "Send JSON.");
  const text = await request.text();
  if (text.length > MAX_BODY) throw new HttpError(413, "too_large", "Request too large.");
  try { const o = JSON.parse(text); if (o && typeof o === "object" && !Array.isArray(o)) return o; } catch { /* fallthrough */ }
  throw new HttpError(400, "bad_json", "Invalid request.");
}

// ---- the order itself ----
// Generic Solana payment for a locked USDC price. sessionSeconds: how long the order stays payable;
// a SOL quote inside it is valid for QUOTE_TTL_SECONDS.
const SOL_UNAVAILABLE = "Pay in USDC. SOL checkout is not available right now.";
function requireUsdc(currency) {
  if (currency === "USDC") return;
  if (currency === "SOL") throw new HttpError(400, "currency", SOL_UNAVAILABLE);
  throw new HttpError(400, "currency", "Pay in USDC.");
}

export async function solanaPayment(p, env, deps) {
  const { productId, productName, usdc, currency, target, email } = p;
  requireUsdc(currency);
  const nowS = Math.floor(deps.now() / 1000);
  const usdcAtomic = toAtomic(usdc, USDC_DECIMALS);
  let amountAtomic, decimals, splToken = null, quoteUsd = null, quoteExpires = null;
  let expires = nowS + (p.sessionSeconds || ORDER_TTL_SECONDS);
  if (currency === "USDC") {
    amountAtomic = usdcAtomic; decimals = USDC_DECIMALS; splToken = SOLANA_USDC_MINT;
  } else {
    let usd;
    try { usd = await solUsd(deps.fetch, env.SOLANA_RPC_URL || DEFAULT_SOLANA_RPC); }
    catch { throw new HttpError(503, "price", "The live SOL price is not available right now. Try again, or pay in USDC."); }
    amountAtomic = lamportsFor(usdcAtomic, usd); decimals = SOL_DECIMALS;
    if (amountAtomic <= 0n || amountAtomic > (p.maxLamports || MAX_SOL_LAMPORTS))
      throw new HttpError(503, "price", "A SOL amount cannot be quoted for this product right now. Pay in USDC instead.");
    quoteUsd = usd.toFixed(6); quoteExpires = nowS + QUOTE_TTL_SECONDS;
    if (!p.sessionSeconds) expires = quoteExpires;      // Watch: the SOL order ends with its quote
  }
  const id = p.orderId || orderId(deps.randomBytes);
  const reference = randomReference(deps.randomBytes);
  const amount = fromAtomic(amountAtomic, decimals);
  return {
    fields: {
      order_id: id, chain: "solana", product: productId, currency, amount, amount_atomic: amountAtomic.toString(),
      token: splToken, recipient: SALES_SOL, reference, memo: id, target: target || null, email, payer: null,
      created_at: nowS, expires_at: expires, quote_usd: quoteUsd, quote_expires_at: quoteExpires,
    },
    public: {
      ok: true, order_id: id, chain: "solana", product: { id: productId, name: productName, usdc },
      currency, amount, amount_atomic: amountAtomic.toString(), recipient: SALES_SOL, reference, memo: id,
      spl_token: splToken, created_at: nowS, expires_at: expires,
      quote: quoteUsd ? { sol_usd: quoteUsd, source: "raydium_sol_usdc_reserves", expires_at: quoteExpires } : null,
      solana_pay_url: solanaPayUrl({ recipient: SALES_SOL, amount, splToken, reference,
        label: "SolWhale Labs", message: productName, memo: id }),
    },
  };
}

// Product, currency, report target and delivery email: the same checks for every network.
function orderInput(body) {
  const product = PRODUCTS[body.product];
  if (!product || !Object.prototype.hasOwnProperty.call(PRODUCTS, body.product))
    throw new HttpError(400, "product", "Choose a product from the list.");
  if (product.online === false)
    throw new HttpError(400, "product", "This product is not available to order online yet.");
  requireUsdc(body.currency);
  let target = null;
  if (product.target) {
    target = typeof body.target === "string" ? body.target.trim() : "";
    if (!isSolanaAddress(target))
      throw new HttpError(400, "target", product.target === "wallet" ? "Enter a valid Solana wallet address." : "Enter a valid Solana token mint address.");
    if (target === SALES_SOL) throw new HttpError(400, "target", "Enter the wallet or mint you want the report on.");
  }
  const email = typeof body.email === "string" ? body.email.trim() : "";
  if (!validEmail(email)) throw new HttpError(400, "email", "Enter a valid email address for delivery.");
  return { product, target, email };
}

export async function buildSolanaOrder(body, env, deps) {
  const { product, target, email } = orderInput(body);
  return solanaPayment({ productId: body.product, productName: product.name, usdc: product.usdc,
    currency: body.currency, target, email }, env, deps);
}

// ---- Base (EVM) USDC, Phase 2 ----
export function evmEnabled(env) { return env.EVM_ENABLED === "1"; }
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

// EVM has no memo. The order is identified by its EXACT amount: the list price plus 1 to 9999 micro-USDC
// (under one cent). The buyer may also name the wallet they will pay from; the poller then only accepts a
// transfer from it. The price and the extra amount are set here; the page never sends an amount.
export async function buildEvmOrder(body, env, deps) {
  const { product, target, email } = orderInput(body);
  let payer = null;
  if (body.payer !== undefined && body.payer !== null && body.payer !== "") {
    const p = typeof body.payer === "string" ? body.payer.trim() : "";
    if (!EVM_ADDRESS_RE.test(p) || /^0x0{40}$/.test(p) || p.toLowerCase() === SALES_EVM.toLowerCase())
      throw new HttpError(400, "payer", "Enter your wallet address on Base (0x followed by 40 letters and numbers), or leave it empty.");
    payer = p.toLowerCase();
  }
  const rb = deps.randomBytes(2);
  const unique = 1n + BigInt(((rb[0] << 8) | rb[1]) % EVM_MAX_UNIQUE);
  const nowS = Math.floor(deps.now() / 1000);
  const amountAtomic = toAtomic(product.usdc, USDC_DECIMALS) + unique;
  const id = orderId(deps.randomBytes);
  const amount = fromAtomic(amountAtomic, USDC_DECIMALS);
  const expires = nowS + ORDER_TTL_SECONDS;
  return {
    fields: {
      order_id: id, chain: "base", product: body.product, currency: "USDC", amount, amount_atomic: amountAtomic.toString(),
      token: BASE_USDC, recipient: SALES_EVM, reference: null, memo: id, target, email, payer,
      created_at: nowS, expires_at: expires, quote_usd: null, quote_expires_at: null,
    },
    public: {
      ok: true, order_id: id, chain: "base", chain_id: BASE_CHAIN_ID, product: { id: body.product, name: product.name, usdc: product.usdc },
      currency: "USDC", amount, amount_atomic: amountAtomic.toString(), recipient: SALES_EVM, token: BASE_USDC, payer,
      created_at: nowS, expires_at: expires,
      eip681_url: "ethereum:" + BASE_USDC + "@" + BASE_CHAIN_ID + "/transfer?address=" + SALES_EVM + "&uint256=" + amountAtomic.toString(),
    },
  };
}

function intakeText(f, block, extra) {
  return [
    "New order from the SolWhale Labs online checkout.",
    "",
    "Order ID: " + f.order_id,
    "Product: " + f.product,
    "Amount: " + f.amount + " " + f.currency + " on " + f.chain,
    "Target: " + (f.target || "-"),
    "Delivery email: " + f.email,
    "Created (UTC): " + new Date(f.created_at * 1000).toISOString(),
    "",
    "Not paid yet. The poller marks it paid only after a finalized on-chain match.",
    "Import into the order store with: python3 -m solwhale_pay import-order < this-email.txt",
    "",
    block,
    extra ? "\n" + extra : "",
    "",
  ].join("\n");
}

// ---- Contract Check request form ----
const HTTPS_URL_MAX = 2048;
export function validRepoOrAddress(v) {
  if (typeof v !== "string") return false;
  const s = v.trim();
  if (!s || s.length > HTTPS_URL_MAX || /[\s\x00-\x1f\x7f]/.test(s)) return false;
  if (/^0x[0-9a-fA-F]{40}$/.test(s)) return true;
  if (isSolanaAddress(s)) return true;
  if (!s.startsWith("https://")) return false;
  try {
    const u = new URL(s);
    return u.protocol === "https:" && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) && !u.username && !u.password;
  } catch { return false; }
}
const CC_EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}$/;
export function validCcEmail(e) { return typeof e === "string" && e.length <= 254 && CC_EMAIL_RE.test(e); }
const COMMIT_RE = /\b[0-9a-f]{40}\b/i;
const ADDR_RE = /\b0x[0-9a-fA-F]{40}\b|\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/;

// Returns the cleaned request or throws HttpError(400, field, message). The registry confirmation is
// required (and checked) only when registry_opt_in is true; when the box is unticked it is ignored.
export function validateCcRequest(b) {
  const err = (f, m) => { throw new HttpError(400, f, m); };
  if (!validRepoOrAddress(b.repo_or_address)) err("repo_or_address", "Enter a https repository URL, an EVM address (0x plus 40 hex characters) or a Solana address.");
  const repo = b.repo_or_address.trim();
  if (!Object.prototype.hasOwnProperty.call(CC_TIERS, b.tier || "")) err("tier", "Choose Quick, Standard or Custom.");
  const email = typeof b.contact_email === "string" ? b.contact_email.trim() : "";
  if (!validCcEmail(email)) err("contact_email", "Enter a valid email address. The private report is sent there.");
  let tg = b.telegram_handle == null ? "" : b.telegram_handle;
  if (typeof tg !== "string") err("telegram_handle", "Invalid Telegram handle.");
  tg = tg.trim();
  if (tg && (tg.length > 64 || !/^@?[A-Za-z0-9_]{1,63}$/.test(tg))) err("telegram_handle", "Use letters, numbers and underscores, with or without @ (max 64).");
  const notes = b.notes == null ? "" : b.notes;
  if (typeof notes !== "string" || notes.length > 4000) err("notes", "Notes can be up to 4000 characters.");
  if (b.registry_opt_in !== undefined && typeof b.registry_opt_in !== "boolean") err("registry_opt_in", "Invalid opt-in value.");
  const optIn = b.registry_opt_in === true;
  let conf = "";
  if (optIn) {
    conf = typeof b.registry_opt_in_confirmation === "string" ? b.registry_opt_in_confirmation.trim() : "";
    if (!conf) err("registry_opt_in_confirmation", "You ticked the registry box: type your written confirmation, or untick the box.");
    if (conf.length > 2000) err("registry_opt_in_confirmation", "The confirmation can be up to 2000 characters.");
    const namesTarget = conf.includes(repo) || COMMIT_RE.test(conf) || ADDR_RE.test(conf);
    if (!namesTarget || !/registry/i.test(conf) || conf.length < 30)
      err("registry_opt_in_confirmation", "The confirmation must name the project, the exact commit or address, and agree to a public registry entry.");
  }
  if (b.accept_disclaimer !== true) err("accept_disclaimer", "Please tick the box to confirm you have read: " + CC_DISCLAIMER);
  return { repo_or_address: repo, tier: b.tier, contact_email: email, telegram_handle: tg || null, notes: notes.trim() || null,
    registry_opt_in: optIn, registry_opt_in_confirmation: optIn ? conf : null, accept_disclaimer: true };
}

function ccText(r) {
  return [
    "Contract Check request details (private):",
    "Tier: " + r.tier,
    "Repository URL or contract address: " + r.repo_or_address,
    "Contact email: " + r.contact_email,
    "Telegram: " + (r.telegram_handle || "-"),
    "Registry opt-in: " + (r.registry_opt_in ? "ticked, with written confirmation below" : "no"),
    r.registry_opt_in ? "Registry confirmation:\n" + r.registry_opt_in_confirmation : "",
    "Notes:\n" + (r.notes || "-"),
  ].filter((x) => x !== "").join("\n");
}

// ---- signed quote codes for Custom (made by the operator CLI; QUOTE_PUBKEY is public) ----
export async function verifyQuote(code, env, nowS) {
  const err = () => { throw new HttpError(400, "quote", "This quote link is not valid. Use the link from your quote email, or contact support@solwhalelabs.com."); };
  if (typeof code !== "string" || code.length > 4096) err();
  const m = /^q1\.([A-Za-z0-9_-]+)\.([0-9a-f]{128})$/.exec(code);
  if (!m || !/^[0-9a-f]{64}$/.test(env.QUOTE_PUBKEY || "")) err();
  const pub = Uint8Array.from(env.QUOTE_PUBKEY.match(/../g).map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey("raw", pub, { name: "Ed25519" }, false, ["verify"]);
  const sig = Uint8Array.from(m[2].match(/../g).map((h) => parseInt(h, 16)));
  const ok = await crypto.subtle.verify({ name: "Ed25519" }, key, sig, new TextEncoder().encode("swl-quote-v1\n" + m[1]));
  if (!ok) err();
  let q;
  try { q = JSON.parse(new TextDecoder().decode(unb64url(m[1]))); } catch { err(); }
  if (!q || !ORDER_ID_RE.test(q.o || "") || typeof q.u !== "string" || !/^\d+\.\d{2}$/.test(q.u)) err();
  const u = toAtomic(q.u, USDC_DECIMALS);
  if (u < toAtomic(CC_MIN_CUSTOM_USDC, USDC_DECIMALS) || u > toAtomic(CC_MAX_CUSTOM_USDC, USDC_DECIMALS)) err();
  if (!Number.isInteger(q.x) || !Number.isInteger(q.i) || q.x - q.i > 7 * 24 * 3600 || q.x <= q.i) err();
  if (nowS > q.x) throw new HttpError(410, "quote_expired", "This quote has expired. Contact support@solwhalelabs.com for a new one.");
  return q;
}

async function sendOrderMail(env, deps, fields, extraBlock, extraText, kvSuffix) {
  const block = await signedBlock(fields, env.ORDER_SIGNING_JWK);
  const subject = "Order " + fields.order_id + " (" + fields.product + ", " + fields.amount + " " + fields.currency + ")";
  const nonce = await tag(env.ORDER_SIGNING_JWK, fields.order_id + "\n" + fields.reference);
  await sendMail(env, deps, subject, intakeText(fields, block, [extraBlock, extraText].filter(Boolean).join("\n\n")), fields.order_id + "." + nonce);
  // Part B: the same signed text for the box puller (a Contract Check request block first, then the order block).
  await putPending(env, fields.order_id, [extraBlock, block].filter(Boolean).join("\n\n") + "\n", kvSuffix);
}
async function sendMail(env, deps, subject, text, idPart) {
  try {
    await deps.sendIntake({ from: env.INTAKE_FROM, to: env.INTAKE_TO, raw: mime({ from: env.INTAKE_FROM, to: env.INTAKE_TO,
      subject, text, messageId: "<" + idPart + "@" + String(env.INTAKE_FROM).split("@")[1] + ">", date: new Date(deps.now()) }) });
  } catch {
    throw new HttpError(502, "intake", "Your order could not be registered. Nothing was charged. Please try again.");
  }
}
// Lets the same browser ask for a fresh SOL quote for its own order (same order ID, new reference).
async function requoteToken(env, id, product, usdc) { return (await signHex(env.ORDER_SIGNING_JWK, "swl-requote-v1\n" + id + "\n" + product + "\n" + usdc)).slice(0, 32); }
async function withTokens(env, pub, product, usdc) {
  return { ...pub, tx_token: await txToken(pub.order_id, env.ORDER_SIGNING_JWK),
    requote_token: await requoteToken(env, pub.order_id, product, usdc) };
}

const ROUTES = new Set(["/order", "/order/tx", "/order/requote", "/contract-check", "/contract-check/accept", "/request"]);

// Box-only intake routes. No CORS headers on any answer; a request with an Origin header is refused.
const INTAKE_ROUTES = { "/intake/pending": "GET", "/intake/ack": "POST" };
async function handleIntake(request, env, deps, url) {
  const plain = (status, obj) => json(status, obj);
  if (request.headers.get("origin")) return plain(403, { ok: false, error: "origin" });
  if (request.method !== INTAKE_ROUTES[url.pathname]) return plain(405, { ok: false, error: "method" });
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (await rateLimited(env, "/intake:" + rateKeyIp(ip), deps.now())) return plain(429, { ok: false, error: "rate" });
  // Hash the raw body bytes exactly as received; decode the text separately for JSON.
  const bytes = request.method === "POST" ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array(0);
  if (bytes.length > MAX_BODY) return plain(413, { ok: false, error: "too_large" });
  try { await verifyIntakeAuth(request, url.pathname, bytes, env, deps.now(), env.INTAKE_PUBKEY); }
  catch (e) {
    if (e instanceof AuthError) { console.warn("intake_auth_refused code=" + e.code); return plain(e.status, { ok: false, error: e.code }); }
    throw e;
  }
  if (!env.ORDERS_INTAKE) return plain(503, { ok: false, error: "not_configured" });
  const text = new TextDecoder().decode(bytes);
  if (url.pathname === "/intake/pending") return plain(200, { ok: true, ...(await listPending(env)) });
  let body = null;
  try { body = JSON.parse(text); } catch { body = null; }
  const done = body && typeof body === "object" && !Array.isArray(body) ? await ack(env, body) : null;
  if (!done) return plain(400, { ok: false, error: "bad_request" });
  return plain(200, { ok: true, deleted: done });
}


// Box-only mail route. Same transport rules as the intake routes (no CORS, no Origin, signed, replay-safe)
// with its own key (MAIL_PUBKEY) so the intake key cannot send mail and the mail key cannot read orders.
// `env.MAIL_PUBKEY || ""` is passed explicitly: if MAIL_PUBKEY is unset there is no fallback to INTAKE_PUBKEY.
async function handleMail(request, env, deps, url) {
  const plain = (status, obj) => json(status, obj);
  if (request.headers.get("origin")) return plain(403, { ok: false, error: "origin" });
  if (request.method !== "POST") return plain(405, { ok: false, error: "method" });
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (await rateLimited(env, "/mail:" + rateKeyIp(ip), deps.now())) return plain(429, { ok: false, error: "rate" });
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > MAX_MAIL_BODY) return plain(413, { ok: false, error: "too_large" });
  try { await verifyIntakeAuth(request, url.pathname, bytes, env, deps.now(), env.MAIL_PUBKEY || ""); }
  catch (e) {
    if (e instanceof AuthError) { console.warn("mail_auth_refused code=" + e.code); return plain(e.status, { ok: false, error: e.code }); }
    throw e;
  }
  let body = null;
  try { body = JSON.parse(new TextDecoder().decode(bytes)); } catch { body = null; }
  try {
    const r = await sendTemplatedMail(env, body);
    return plain(200, { ok: true, kind: r.kind, message_id: r.messageId });
  } catch (e) {
    if (e instanceof MailError) return plain(e.status, { ok: false, error: e.code });
    throw e;
  }
}

export async function handle(request, env, deps) {
  const url = new URL(request.url);
  // Dust Sweeper full scan: read-only RPC proxy with its own origins, limits and errors (src/scan-proxy.js).
  if (url.pathname === SCAN_PATH) {
    try { return await handleScan(request, env, deps, rateKeyIp); }
    catch { return json(500, { ok: false, error: "internal" }); }
  }
  if (url.pathname === "/mail/send") {
    try { return await handleMail(request, env, deps, url); }
    catch { return json(500, { ok: false, error: "internal" }); }
  }
  if (Object.prototype.hasOwnProperty.call(INTAKE_ROUTES, url.pathname)) {
    try { return await handleIntake(request, env, deps, url); }
    catch { return json(500, { ok: false, error: "internal" }); }
  }
  const origin = request.headers.get("origin") || "";
  const ch = cors(env, origin);
  try {
    if (request.method === "OPTIONS") {
      if (!ch["access-control-allow-origin"]) return new Response(null, { status: 403, headers: ch });
      return new Response(null, { status: 204, headers: ch });
    }
    if (url.pathname === "/health" && request.method === "GET") return json(200, { ok: true }, ch);
    if (request.method !== "POST" || !ROUTES.has(url.pathname)) throw new HttpError(404, "not_found", "Not found.");
    if (origin !== allowedOrigin(env)) throw new HttpError(403, "origin", "Orders are accepted from the checkout page only.");
    // Tool requests: same origin, size, rate and Turnstile rules, but no signing key and nothing the poller reads.
    if (url.pathname === "/request") return await handleToolRequest(request, env, deps, ch);
    try { await importSigningKey(env.ORDER_SIGNING_JWK); }
    catch { throw new HttpError(503, "not_configured", "Online checkout is not available right now."); }
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    if (await rateLimited(env, url.pathname + ":" + rateKeyIp(ip), deps.now()))
      throw new HttpError(429, "rate", "Too many requests. Wait a few minutes and try again.");
    const body = await readJson(request);
    if (body.website) throw new HttpError(400, "bad_request", "Invalid request.");   // honeypot field
    // Every path that creates an order or a payment request needs a fresh Turnstile token.
    if (url.pathname === "/order" || url.pathname === "/contract-check" || url.pathname === "/contract-check/accept")
      await turnstileCheck(env, deps.fetch, body.turnstile_token, ip);

    if (url.pathname === "/order") {
      const o = await buildOrder(body, env, deps);
      await sendOrderMail(env, deps, o.fields);
      if (o.fields.chain === "base") return json(200, { ...o.public, tx_token: await txToken(o.public.order_id, env.ORDER_SIGNING_JWK) }, ch);
      return json(200, await withTokens(env, o.public, o.fields.product, o.public.product.usdc), ch);
    }

    if (url.pathname === "/contract-check") {
      const r = validateCcRequest(body);
      const t = CC_TIERS[r.tier];
      const nowS = Math.floor(deps.now() / 1000);
      if (t.quoted) {
        const id = orderId(deps.randomBytes);
        const req = { order_id: id, state: "submitted", product: t.product, created_at: nowS, ...r };
        const block = await ccRequestBlock(req, env.ORDER_SIGNING_JWK);
        await sendMail(env, deps, "Contract Check request " + id + " (custom, quote needed)",
          "New Contract Check Custom request. No payment yet: scope it and send a quote.\n" +
          "Import with: python3 -m solwhale_pay import-order < this-email.txt\n\n" + ccText(r) + "\n\n" + block + "\n",
          id + "." + (await tag(env.ORDER_SIGNING_JWK, id)));
        await putPending(env, id, block + "\n");
        return json(200, { ok: true, order_id: id, state: "submitted", product: { id: t.product, name: t.name, usdc_from: t.usdc } }, ch);
      }
      const o = await solanaPayment({ productId: t.product, productName: t.name, usdc: t.usdc, currency: body.currency,
        target: null, email: r.contact_email, sessionSeconds: CC_SESSION_SECONDS, maxLamports: CC_MAX_SOL_LAMPORTS }, env, deps);
      const req = { order_id: o.fields.order_id, state: "payment_pending", product: t.product, created_at: o.fields.created_at, ...r };
      await sendOrderMail(env, deps, o.fields, await ccRequestBlock(req, env.ORDER_SIGNING_JWK), ccText(r));
      return json(200, { ...(await withTokens(env, o.public, t.product, t.usdc)), refund_terms: CC_REFUND_TERMS }, ch);
    }

    if (url.pathname === "/contract-check/accept") {
      if (body.accept_disclaimer !== true) throw new HttpError(400, "accept_disclaimer", "Please tick the box to confirm you have read: " + CC_DISCLAIMER);
      const q = await verifyQuote(body.quote, env, Math.floor(deps.now() / 1000));
      const t = CC_TIERS.custom;
      const o = await solanaPayment({ productId: t.product, productName: t.name, usdc: q.u, currency: body.currency,
        target: null, email: "-", orderId: q.o, sessionSeconds: CC_SESSION_SECONDS, maxLamports: CC_MAX_SOL_LAMPORTS }, env, deps);
      o.fields.email = null;   // the poller already holds the contact for this request
      await sendOrderMail(env, deps, o.fields, null, "Custom quote accepted online (quote valid until " + new Date(q.x * 1000).toISOString() + ").", "accept");
      return json(200, { ...(await withTokens(env, o.public, t.product, q.u)), refund_terms: CC_REFUND_TERMS }, ch);
    }

    if (url.pathname === "/order/requote") {
      // Re-quote was SOL-only. It stays off until SOL checkout returns.
      throw new HttpError(400, "currency", SOL_UNAVAILABLE);
    }

    // POST /order/tx
    const id = body.order_id, chain = body.chain;
    if (chain !== "solana" && !evmEnabled(env)) throw new HttpError(400, "chain", "This network is not accepted.");
    const tx = chain === "base" && typeof body.tx === "string" ? body.tx.toLowerCase() : body.tx;
    if (typeof id !== "string" || !ORDER_ID_RE.test(id)) throw new HttpError(400, "order_id", "Invalid order ID.");
    if (typeof body.tx_token !== "string" || body.tx_token !== (await txToken(id, env.ORDER_SIGNING_JWK)))
      throw new HttpError(403, "tx_token", "Invalid request.");
    if (!validTx(chain, tx)) throw new HttpError(400, "tx", "Invalid transaction ID.");
    const block = await txHintBlock(id, chain, tx, env.ORDER_SIGNING_JWK);
    await sendMail(env, deps, "Payment sent for " + id + " (" + chain + ")",
      "The buyer's browser reports a transaction for " + id + ". Not verified yet; the poller checks it on-chain.\n" +
      "Import with: python3 -m solwhale_pay import-tx < this-email.txt\n\n" + block + "\n",
      id + ".tx." + (await tag(env.ORDER_SIGNING_JWK, id + "\n" + tx)));
    return json(200, { ok: true }, ch);
  } catch (e) {
    if (e instanceof HttpError) return json(e.status, { ok: false, error: e.code, message: e.message }, ch);
    return json(500, { ok: false, error: "internal", message: "Something went wrong. Nothing was charged." }, ch);
  }
}

export function validTx(chain, tx) {
  if (typeof tx !== "string") return false;
  if (chain === "solana") return /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(tx);
  if (EVM_CHAINS_FOR_TX.includes(chain)) return /^0x[0-9a-f]{64}$/.test(tx);
  return false;
}

async function handleToolRequest(request, env, deps, ch) {
  if (!env.REQUEST_TO) throw new HttpError(503, "not_configured", "Tool requests are not open online yet. Please email hello@solwhalelabs.com.");
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (await rateLimited(env, "/request:" + rateKeyIp(ip), deps.now()))
    throw new HttpError(429, "rate", "Too many requests. Wait a few minutes and try again.");
  const body = await readJson(request);
  if (body.website) throw new HttpError(400, "bad_request", "Invalid request.");   // honeypot field
  await turnstileCheck(env, deps.fetch, body.turnstile_token, ip);
  let r;
  try { r = validateToolRequest(body); }
  catch (e) { if (e instanceof RequestError) throw new HttpError(400, e.field, e.message); throw e; }
  const id = "req-" + Array.from(deps.randomBytes(6), (b) => b.toString(16).padStart(2, "0")).join("");
  try {
    await deps.sendIntake({ from: env.INTAKE_FROM, to: env.REQUEST_TO, raw: mime({ from: env.INTAKE_FROM, to: env.REQUEST_TO,
      subject: "Tool request: " + r.tool_name.slice(0, 60), text: requestText(r, deps.now()),
      messageId: "<" + id + "@" + String(env.INTAKE_FROM).split("@")[1] + ">", date: new Date(deps.now()) }) });
  } catch {
    throw new HttpError(502, "intake", "Your request could not be sent. Please try again, or email hello@solwhalelabs.com.");
  }
  return json(200, { ok: true }, ch);
}

// Chains accepted by /order/tx. Base is only usable when EVM_ENABLED=1 (checked in the route).
const EVM_CHAINS_FOR_TX = ["base"];

async function buildOrder(body, env, deps) {
  const chain = body.chain === undefined ? "solana" : body.chain;
  if (chain === "solana") return buildSolanaOrder(body, env, deps);
  if (chain === "base" && evmEnabled(env)) return buildEvmOrder(body, env, deps);
  throw new HttpError(400, "chain", "This network is not accepted.");
}
