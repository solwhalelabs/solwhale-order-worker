import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { _resetMemoryLimiter, rateKeyIp, solanaPayUrl, toAtomic, fromAtomic, validEmail } from "../src/handler.js";
import { PRODUCTS, SALES_SOL, SOLANA_USDC_MINT } from "../src/config.js";
import { b58decode, isOnCurve, isSolanaAddress } from "../src/b58.js";
import { canonical, FIELDS, decodeMime } from "../src/intake.js";
import { ORIGIN, env, deps, post, call, priceFetch, verifySig } from "./helpers.js";

const WALLET = "CDf6xGYwXewzHHypf9ptYW95UR3EFoz3VWR83nwaZN4f";
const BUYER = "buyer.one+swl@example.com";
beforeEach(() => _resetMemoryLimiter());

export function textOf(raw) { return decodeMime(raw).text; }
function blockOf(raw) {
  const m = /-----BEGIN SWL ORDER v1-----\r\n([\s\S]*?)\r\n-----END SWL ORDER v1-----\r\nsig: ([0-9a-f]{128})/.exec(textOf(raw));
  assert.ok(m, "signed block present");
  const fields = {};
  for (const line of m[1].split("\r\n")) { const i = line.indexOf(": "); fields[line.slice(0, i)] = line.slice(i + 2); }
  return { body: m[1].replace(/\r\n/g, "\n"), sig: m[2], fields };
}

test("Sales address is the approved one", () => {
  assert.equal(SALES_SOL, "EswD7FenHrwKLHpfNkEXZctd1Luz5yLKEsUjFv1TCA4H");
  assert.equal(SOLANA_USDC_MINT, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
});

test("price list equals the checkout config tiers", () => {
  const fx = JSON.parse(readFileSync(new URL("./fixtures/checkout-tiers.json", import.meta.url)));
  assert.deepEqual(Object.keys(PRODUCTS).sort(), fx.tiers.map((t) => t.id).sort());
  for (const t of fx.tiers) {
    assert.equal(PRODUCTS[t.id].usdc, t.usdc, t.id);
    assert.equal(PRODUCTS[t.id].target, t.needs_subject, t.id);
  }
});

test("USDC order: locked amount, server reference and memo, email only in the intake mail", async () => {
  const { res, j, d } = await call(post("/order", { product: "wallet_report", currency: "USDC", target: WALLET, email: BUYER, amount: "0.01" }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), ORIGIN);
  assert.equal(j.amount, "5"); assert.equal(j.amount_atomic, "5000000");
  assert.equal(j.recipient, SALES_SOL); assert.equal(j.spl_token, SOLANA_USDC_MINT);
  assert.match(j.order_id, /^SWP-[A-Z0-9]{8}$/);
  assert.equal(j.memo, j.order_id);
  assert.ok(isSolanaAddress(j.reference) && isOnCurve(b58decode(j.reference)));
  assert.equal(j.expires_at - j.created_at, 86400);
  assert.equal(j.quote, null);
  assert.match(j.tx_token, /^[0-9a-f]{32}$/);
  assert.ok(!JSON.stringify(j).includes("buyer.one"), "email never in the response");
  assert.ok(!j.solana_pay_url.includes("buyer"), "email never in the link");
  assert.equal(j.solana_pay_url, solanaPayUrl({ recipient: SALES_SOL, amount: "5", splToken: SOLANA_USDC_MINT,
    reference: j.reference, label: "SolWhale Labs", message: "Wallet intelligence report", memo: j.order_id }));
  assert.equal(d.sent.length, 1);
  const raw = textOf(d.sent[0].raw);
  assert.ok(!/^Subject:.*buyer/m.test(d.sent[0].raw), "email not in the subject");
  assert.equal(d.sent[0].to, "intake@example.invalid");
  assert.ok(raw.includes("Delivery email: " + BUYER));
  const b = blockOf(d.sent[0].raw);
  assert.deepEqual(Object.keys(b.fields), FIELDS);
  assert.equal(b.fields.email, BUYER); assert.equal(b.fields.target, WALLET);
  assert.equal(b.fields.reference, j.reference); assert.equal(b.fields.amount_atomic, "5000000");
  assert.equal(b.fields.payer, "-");
  assert.ok(await verifySig("swl-order-v1\n" + b.body, b.sig), "Ed25519 signature verifies");
  assert.ok(!(await verifySig("swl-order-v1\n" + b.body.replace("5000000", "1"), b.sig)), "tampered block fails");
  assert.equal(b.body, canonical({ ...b.fields, payer: null, quote_usd: null, quote_expires_at: null }));
});

test("SOL orders are refused until checkout in SOL is available again", async () => {
  const d = deps({ fetch: priceFetch(200) });
  const { res, j } = await call(post("/order", { product: "token_report", currency: "SOL", target: WALLET, email: BUYER }), env(), d);
  assert.equal(res.status, 400);
  assert.equal(j.error, "currency");
  assert.match(j.message, /Pay in USDC/);
  assert.equal(d.sent.length, 0);
  assert.equal(d.fetch ? d.fetch.calls.length : 0, 0);
  const usdc = await call(post("/order", { product: "wallet_report", currency: "USDC", target: WALLET, email: BUYER }));
  assert.equal(usdc.res.status, 200);
  assert.equal(usdc.j.currency, "USDC");
});

test("validation: product, currency, target, email, chain", async () => {
  const cases = [
    [{ product: "free_report", currency: "USDC", email: BUYER }, "product"],
    [{ product: "bundle_5", currency: "USDC", email: BUYER }, "product"],
    [{ product: "__proto__", currency: "USDC", email: BUYER }, "product"],
    [{ product: "wallet_report", currency: "BTC", email: BUYER }, "currency"],
    [{ product: "wallet_report", currency: "USDC", email: BUYER }, "target"],
    [{ product: "wallet_report", currency: "USDC", target: "0OIl" + WALLET.slice(4), email: BUYER }, "target"],
    [{ product: "wallet_report", currency: "USDC", target: WALLET.slice(0, 30), email: BUYER }, "target"],
    [{ product: "wallet_report", currency: "USDC", target: SALES_SOL, email: BUYER }, "target"],
    [{ product: "wallet_report", currency: "USDC", target: WALLET, email: "not-an-email" }, "email"],
    [{ product: "wallet_report", currency: "USDC", target: WALLET, email: "a@b.c\r\nBcc: x@y.z" }, "email"],
    [{ product: "wallet_report", currency: "USDC", target: WALLET, email: "x".repeat(60) + "@example.com" }, "email"],
    [{ product: "wallet_report", currency: "USDC", target: WALLET, email: BUYER, chain: "bitcoin" }, "chain"],
  ];
  for (const [body, code] of cases) {
    _resetMemoryLimiter();
    const { res, j, d } = await call(post("/order", body));
    assert.equal(res.status, 400, JSON.stringify(body)); assert.equal(j.error, code, JSON.stringify(body));
    assert.equal(d.sent.length, 0);
  }
  const ok = await call(post("/order", { product: "wallet_report", currency: "USDC", email: BUYER, target: WALLET }));
  assert.equal(ok.res.status, 200);
  assert.equal(blockOf(ok.d.sent[0].raw).fields.target, WALLET);
  assert.equal(ok.j.amount, "5");
});

test("bundle_5 is not offered online", async () => {
  const { res, j, d } = await call(post("/order", { product: "bundle_5", currency: "USDC", email: BUYER }));
  assert.equal(res.status, 400);
  assert.equal(j.error, "product");
  assert.match(j.message || "", /not available to order online/i);
  assert.equal(d.sent.length, 0);
});

test("alerts_30d is not offered online", async () => {
  const { res, j, d } = await call(post("/order", { product: "alerts_30d", currency: "USDC", email: BUYER }));
  assert.equal(res.status, 400);
  assert.equal(j.error, "product");
  assert.match(j.message || "", /not available to order online/i);
  assert.equal(d.sent.length, 0);
});

test("CORS and origin: only https://solwhalelabs.com", async () => {
  for (const origin of [null, "https://evil.example", "http://solwhalelabs.com", "https://solwhalelabs.github.io"]) {
    const { res, j } = await call(post("/order", { product: "wallet_report", currency: "USDC", target: WALLET, email: BUYER }, { origin }));
    assert.equal(res.status, 403); assert.equal(j.error, "origin");
    assert.equal(res.headers.get("access-control-allow-origin"), null);
  }
  const { handle } = await import("../src/handler.js");
  const pre = await handle(new Request("https://api.solwhalelabs.com/order", { method: "OPTIONS", headers: { origin: ORIGIN } }), env(), deps());
  assert.equal(pre.status, 204); assert.equal(pre.headers.get("access-control-allow-methods"), "POST, OPTIONS");
  const bad = await handle(new Request("https://api.solwhalelabs.com/order", { method: "OPTIONS", headers: { origin: "https://evil.example" } }), env(), deps());
  assert.equal(bad.status, 403);
  const h = await handle(new Request("https://api.solwhalelabs.com/health"), env(), deps());
  assert.equal(h.status, 200);
  const nf = await handle(new Request("https://api.solwhalelabs.com/order"), env(), deps());
  assert.equal(nf.status, 404);
});

test("not configured without a signing key; bad content type; honeypot; size", async () => {
  let r = await call(post("/order", { product: "wallet_report", currency: "USDC", target: WALLET, email: BUYER }), env({ ORDER_SIGNING_JWK: "" }));
  assert.equal(r.res.status, 503);
  r = await call(post("/order", "product=bundle_5", { ct: "application/x-www-form-urlencoded" }));
  assert.equal(r.res.status, 415);
  r = await call(post("/order", { product: "wallet_report", currency: "USDC", target: WALLET, email: BUYER, website: "http://spam" }));
  assert.equal(r.res.status, 400); assert.equal(r.d.sent.length, 0);
  r = await call(post("/order", JSON.stringify({ product: "alerts_30d", pad: "x".repeat(20000) })));
  assert.equal(r.res.status, 413);
  r = await call(post("/order", "[1,2]"));
  assert.equal(r.res.status, 400);
});

test("intake failure returns 502 and no order", async () => {
  const d = deps({ sendIntake: async () => { throw new Error("binding down"); } });
  const { res, j } = await call(post("/order", { product: "wallet_report", currency: "USDC", target: WALLET, email: BUYER }), env(), d);
  assert.equal(res.status, 502); assert.equal(j.order_id, undefined);
});

test("rate limiting: fallback per IP, and the Workers binding when bound", async () => {
  const e = env({ FALLBACK_RATE_MAX: "3" });
  const d = deps();
  for (let i = 0; i < 3; i++) assert.equal((await call(post("/order", { product: "wallet_report", currency: "USDC", target: WALLET, email: BUYER }), e, d)).res.status, 200);
  assert.equal((await call(post("/order", { product: "wallet_report", currency: "USDC", target: WALLET, email: BUYER }), e, d)).res.status, 429);
  assert.equal((await call(post("/order", { product: "wallet_report", currency: "USDC", target: WALLET, email: BUYER }, { ip: "198.51.100.1" }), e, d)).res.status, 200);
  const keys = [];
  const bound = env({ ORDER_LIMITER: { limit: async ({ key }) => { keys.push(key); return { success: false }; } } });
  const r = await call(post("/order", { product: "wallet_report", currency: "USDC", target: WALLET, email: BUYER }), bound);
  assert.equal(r.res.status, 429); assert.deepEqual(keys, ["/order:203.0.113.7"]);
});

test("rate limiting: a permissive binding (always success) still gets the per-isolate limit", async () => {
  const e = env({ ORDER_LIMITER: { limit: async () => ({ success: true }) } });
  const statuses = [];
  for (let i = 0; i < 25; i++) statuses.push((await call(post("/order", { product: "nope" }), e)).res.status);
  assert.deepEqual(statuses.slice(0, 10), Array(10).fill(400));   // invalid body, counted before validation
  assert.ok(statuses.slice(10).every((s) => s === 429));
});

test("rate limiting: a binding that throws falls back to the per-isolate limit", async () => {
  const e = env({ FALLBACK_RATE_MAX: "2", ORDER_LIMITER: { limit: async () => { throw new Error("down"); } } });
  const s = [];
  for (let i = 0; i < 3; i++) s.push((await call(post("/contract-check", {}), e)).res.status);
  assert.equal(s[2], 429); assert.notEqual(s[0], 429);
});

test("rate limiting: IPv6 counts per /64, IPv4 per address", async () => {
  assert.equal(rateKeyIp("203.0.113.7"), "203.0.113.7");
  assert.equal(rateKeyIp("2a09:bac5:277f:3adc::5dd:11"), "2a09:bac5:277f:3adc::/64");
  assert.equal(rateKeyIp("2a09:bac5:277f:3adc:1:2:3:4"), "2a09:bac5:277f:3adc::/64");
  assert.equal(rateKeyIp("2001:db8::1"), "2001:db8:0:0::/64");
  const e = env({ FALLBACK_RATE_MAX: "3" });
  const s = [];
  for (let i = 0; i < 5; i++) s.push((await call(post("/order", { product: "nope" }, { ip: "2001:db8:1:2::" + (i + 1).toString(16) }), e)).res.status);
  assert.deepEqual(s, [400, 400, 400, 429, 429]);
});

test("/order/tx needs the order's tx_token and a valid signature", async () => {
  const first = await call(post("/order", { product: "wallet_report", currency: "USDC", target: WALLET, email: BUYER }));
  const sig = "5".repeat(88);
  let r = await call(post("/order/tx", { order_id: first.j.order_id, chain: "solana", tx: sig, tx_token: "0".repeat(32) }));
  assert.equal(r.res.status, 403); assert.equal(r.d.sent.length, 0);
  r = await call(post("/order/tx", { order_id: first.j.order_id, chain: "solana", tx: "bad", tx_token: first.j.tx_token }));
  assert.equal(r.res.status, 400);
  r = await call(post("/order/tx", { order_id: first.j.order_id, chain: "solana", tx: sig, tx_token: first.j.tx_token }));
  assert.equal(r.res.status, 200); assert.equal(r.d.sent.length, 1);
  const raw = textOf(r.d.sent[0].raw);
  const m = /-----BEGIN SWL TXHINT v1-----\r\n([\s\S]*?)\r\n-----END SWL TXHINT v1-----\r\nsig: ([0-9a-f]{128})/.exec(raw);
  assert.ok(await verifySig("swl-txhint-v1\n" + m[1].replace(/\r\n/g, "\n"), m[2]));
  assert.ok(!raw.includes(BUYER));
});

test("amount helpers and email check", () => {
  assert.equal(toAtomic("12.00", 6), 12000000n); assert.equal(fromAtomic(12000000n, 6), "12");
  assert.equal(fromAtomic(15000000n, 9), "0.015");
  assert.throws(() => toAtomic("1e3", 6));
  assert.ok(validEmail("a.b+c@sub.example.co")); assert.ok(!validEmail("a@b")); assert.ok(!validEmail("a b@c.de"));
});
