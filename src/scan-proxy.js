// POST /rpc/scan: read-only Solana RPC proxy for the Dust Sweeper's full scan.
//
// The browser cannot list a wallet's token accounts through the keyless PublicNode RPC, so the sweeper sends
// exactly two kinds of JSON-RPC call here, and Token Check sends one more (its "Top holders" row; the keyless
// PublicNode RPC refuses that method). The Worker forwards them to Helius mainnet with its own server-side key
// (the HELIUS_API_KEY secret):
//   getTokenAccountsByOwner(owner, { programId: Token | Token-2022 }, { encoding, commitment })
//   getMultipleAccounts([1..100 addresses], { encoding: jsonParsed | base64, commitment })
//   getTokenLargestAccounts(mint, { commitment })
// Nothing else: no batches, no other methods, no mint filter, no other config keys. All three are reads. The
// upstream body is rebuilt from the validated fields, never passed through.
//
// The key never reaches the browser: responses are rebuilt from the upstream `result` only, upstream errors
// become a fixed message, a response that still contained the key would be refused, and no log line carries
// the key, the upstream URL, the request body or the wallet address. Nothing is stored (no KV, no cache).
//
// Origins: https://solwhalelabs.com, https://www.solwhalelabs.com, https://swl-preview.pages.dev, and the
// Pages branch / deployment previews https://<one-label>.swl-preview.pages.dev (lowercase letters, digits and
// inner hyphens, 1-63 chars, exactly one label); any other or missing Origin gets 403, preflight included. Rate limit per client IP (CF-Connecting-IP,
// IPv6 counted per /64): the SCAN_LIMITER Workers Rate Limiting binding is REQUIRED (missing or erroring binding:
// 503 not_configured, fail closed, nothing forwarded), plus an always-on per-isolate counter (SCAN_RATE_MAX per
// 60 s, default 30). Body at most 8 KB. Upstream timeout 10 s.
import { isSolanaAddress } from "./b58.js";

export const SCAN_PATH = "/rpc/scan";
export const SCAN_ORIGINS = Object.freeze(["https://solwhalelabs.com", "https://www.solwhalelabs.com", "https://swl-preview.pages.dev"]);
// Cloudflare Pages branch aliases and per-deployment URLs of the swl-preview project, e.g. https://audit.swl-preview.pages.dev.
export const SCAN_PREVIEW_ORIGIN_RE = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.swl-preview\.pages\.dev$/;
export function scanOriginAllowed(origin) {
  return typeof origin === "string" && (SCAN_ORIGINS.includes(origin) || SCAN_PREVIEW_ORIGIN_RE.test(origin));
}
export const HELIUS_MAINNET = "https://mainnet.helius-rpc.com/";
export const TOKEN_PROGRAMS = Object.freeze(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]);
export const SCAN_MAX_BODY = 8192;
export const SCAN_MAX_KEYS = 100;
export const SCAN_RATE_DEFAULT = 30;          // requests per IP per 60 s (one full scan uses about 3 to 8)
export const SCAN_TIMEOUT_MS = 10000;
export const SCAN_MAX_RESPONSE = 8 * 1024 * 1024;
const ENCODINGS = new Set(["jsonParsed", "base64"]);
const COMMITMENTS = new Set(["processed", "confirmed", "finalized"]);
// Local testing only: a stub upstream on this machine (wrangler dev). Anything else is ignored, so a
// mis-set variable can never send the key to another host.
const DEV_UPSTREAM_RE = /^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}\/?$/;

function headers(origin, extra) {
  const h = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
    "x-content-type-options": "nosniff", "vary": "Origin", ...extra };
  if (origin) {
    h["access-control-allow-origin"] = origin;
    h["access-control-allow-methods"] = "POST, OPTIONS";
    h["access-control-allow-headers"] = "content-type";
    h["access-control-max-age"] = "600";
  }
  return h;
}
function out(status, obj, origin, extra) {
  return new Response(JSON.stringify(obj), { status, headers: headers(origin, extra) });
}
function fail(status, code, origin, extra) { return out(status, { ok: false, error: code }, origin, extra); }

// ---- rate limiting (same two layers as the order routes, separate counters) ----
const hits = new Map();
export function _resetScanLimiter() { hits.clear(); }
function memoryLimited(env, key, nowMs) {
  const max = Number(env.SCAN_RATE_MAX || SCAN_RATE_DEFAULT);
  const list = (hits.get(key) || []).filter((t) => nowMs - t < 60000);
  list.push(nowMs); hits.set(key, list);
  if (hits.size > 5000) hits.clear();
  return list.length > max;
}
export function hasScanLimiter(env) { return !!(env.SCAN_LIMITER && typeof env.SCAN_LIMITER.limit === "function"); }
// Returns "ok", "limited" or "unavailable" (binding threw: fail closed).
async function limited(env, key, nowMs) {
  const local = memoryLimited(env, key, nowMs);
  let bound = false;
  try { const r = await env.SCAN_LIMITER.limit({ key }); bound = !r || r.success !== true; }
  catch { console.log("scan_limiter error"); return "unavailable"; }
  if (local || bound) { console.log("rate_limited path=/rpc/scan by=" + (bound ? "binding" : "isolate")); return "limited"; }
  return "ok";
}

// ---- validation: returns the exact upstream request body, or null ----
function config(c) {
  if (c === undefined) return {};
  if (!c || typeof c !== "object" || Array.isArray(c)) return null;
  const keys = Object.keys(c);
  if (keys.some((k) => k !== "encoding" && k !== "commitment")) return null;
  const o = {};
  if ("encoding" in c) { if (!ENCODINGS.has(c.encoding)) return null; o.encoding = c.encoding; }
  if ("commitment" in c) { if (!COMMITMENTS.has(c.commitment)) return null; o.commitment = c.commitment; }
  return o;
}
export function validateScanCall(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (Object.keys(body).some((k) => !["jsonrpc", "id", "method", "params"].includes(k))) return null;
  if (body.jsonrpc !== "2.0") return null;
  let id = body.id === undefined ? 1 : body.id;
  if (!((Number.isInteger(id) && id >= 0 && id < 2 ** 31) || (typeof id === "string" && id.length <= 64))) return null;
  const p = body.params;
  if (!Array.isArray(p)) return null;
  if (body.method === "getTokenAccountsByOwner") {
    if (p.length < 2 || p.length > 3 || !isSolanaAddress(p[0])) return null;
    const f = p[1];
    if (!f || typeof f !== "object" || Array.isArray(f) || Object.keys(f).length !== 1 || !TOKEN_PROGRAMS.includes(f.programId)) return null;
    const c = config(p[2]); if (!c) return null;
    return { jsonrpc: "2.0", id, method: "getTokenAccountsByOwner", params: [p[0], { programId: f.programId }, { encoding: "jsonParsed", ...c }] };
  }
  if (body.method === "getMultipleAccounts") {
    if (p.length < 1 || p.length > 2) return null;
    const keys = p[0];
    if (!Array.isArray(keys) || keys.length < 1 || keys.length > SCAN_MAX_KEYS || !keys.every(isSolanaAddress)) return null;
    const c = config(p[1]); if (!c) return null;
    return { jsonrpc: "2.0", id, method: "getMultipleAccounts", params: [keys.slice(), { encoding: "jsonParsed", ...c }] };
  }
  if (body.method === "getTokenLargestAccounts") {
    if (p.length < 1 || p.length > 2 || !isSolanaAddress(p[0])) return null;
    let c = {};
    if (p.length === 2) {
      const x = p[1];
      if (!x || typeof x !== "object" || Array.isArray(x) || Object.keys(x).some((k) => k !== "commitment")) return null;
      if ("commitment" in x) { if (!COMMITMENTS.has(x.commitment)) return null; c = { commitment: x.commitment }; }
    }
    return { jsonrpc: "2.0", id, method: "getTokenLargestAccounts", params: Object.keys(c).length ? [p[0], c] : [p[0]] };
  }
  return null;
}

function upstreamUrl(env) {
  const base = env.SCAN_UPSTREAM_DEV && DEV_UPSTREAM_RE.test(env.SCAN_UPSTREAM_DEV) ? env.SCAN_UPSTREAM_DEV.replace(/\/?$/, "/") : HELIUS_MAINNET;
  return base + "?api-key=" + encodeURIComponent(env.HELIUS_API_KEY);
}

export async function handleScan(request, env, deps, rateKeyIp) {
  const origin = request.headers.get("origin") || "";
  if (!scanOriginAllowed(origin)) return fail(403, "origin", null);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: headers(origin) });
  if (request.method !== "POST") return fail(405, "method", origin, { allow: "POST, OPTIONS" });
  if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return fail(415, "content_type", origin);
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > SCAN_MAX_BODY) return fail(413, "too_large", origin);
  if (!hasScanLimiter(env)) { console.log("scan_limiter missing"); return fail(503, "not_configured", origin); }
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const lim = await limited(env, "scan:" + rateKeyIp(ip), deps.now());
  if (lim === "unavailable") return fail(503, "not_configured", origin);
  if (lim === "limited") return fail(429, "rate", origin, { "retry-after": "60" });
  let text;
  try { text = await request.text(); } catch { return fail(400, "bad_request", origin); }
  if (text.length > SCAN_MAX_BODY) return fail(413, "too_large", origin);
  let body;
  try { body = JSON.parse(text); } catch { return fail(400, "bad_json", origin); }
  if (Array.isArray(body)) return fail(400, "batch", origin);
  const call = validateScanCall(body);
  if (!call) return fail(400, "not_allowed", origin);
  if (!env.HELIUS_API_KEY) return fail(503, "not_configured", origin);

  const key = String(env.HELIUS_API_KEY);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), SCAN_TIMEOUT_MS);
  let status = 0, raw = "";
  try {
    const r = await deps.fetch(upstreamUrl(env), { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(call), signal: ctl.signal });
    status = r.status;
    raw = await r.text();
  } catch (e) {
    console.log("scan_upstream error=" + (e && e.name === "AbortError" ? "timeout" : "network"));
    return fail(e && e.name === "AbortError" ? 504 : 502, "upstream", origin);
  } finally { clearTimeout(timer); }
  if (raw.length > SCAN_MAX_RESPONSE) { console.log("scan_upstream error=too_large"); return fail(502, "upstream", origin); }
  let j = null;
  try { j = JSON.parse(raw); } catch { j = null; }
  if (status === 429) { console.log("scan_upstream status=429"); return fail(503, "upstream_busy", origin, { "retry-after": "30" }); }
  if (!j || typeof j !== "object" || Array.isArray(j) || !("result" in j) || status < 200 || status >= 300) {
    console.log("scan_upstream status=" + status + (j && j.error && Number.isInteger(j.error.code) ? " rpc=" + j.error.code : ""));
    return fail(502, "upstream", origin);
  }
  const res = JSON.stringify({ jsonrpc: "2.0", id: call.id, result: j.result });
  if (key && res.includes(key)) { console.log("scan_upstream error=refused_echo"); return fail(502, "upstream", origin); }
  return new Response(res, { status: 200, headers: headers(origin) });
}
