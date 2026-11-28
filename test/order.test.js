import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { _resetMemoryLimiter, solanaPayUrl, toAtomic, fromAtomic, validEmail } from "../src/handler.js";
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

test("SOL order: on-chain quote, 15-minute validity, cap", async () => {
  const d = deps({ fetch: priceFetch(200) });
  const { res, j } = await call(post("/order", { product: "token_report", currency: "SOL", target: WALLET, email: BUYER }), env(), d);
  assert.equal(res.status, 200);
  assert.equal(j.amount, "0.015"); assert.equal(j.amount_atomic, "15000000");
  assert.equal(j.spl_token, null);
  assert.equal(j.quote.sol_usd, "200.000000");
  assert.equal(j.expires_at - j.created_at, 900);
  assert.ok(!j.solana_pay_url.includes("spl-token"));
  assert.equal(d.fetch.calls[0].url, "https://solana-rpc.publicnode.com");
  const b = blockOf(d.sent[0].raw);
  assert.equal(b.fields.quote_expires_at, String(j.expires_at));
  // Price too low for the cap -> refuse SOL, offer USDC
  const low = await call(post("/order", { product: "alerts_30d", currency: "SOL", email: BUYER }), env(), deps({ fetch: priceFetch(10) }));
  assert.equal(low.res.status, 503); assert.equal(low.j.error, "price");
  const down = await call(post("/order", { product: "alerts_30d", currency: "SOL", email: BUYER }), env(),
    deps({ fetch: async () => new Response("no", { status: 500 }) }));
  assert.equal(down.res.status, 503);
});

test("validation: product, currency, target, email, chain", async () => {
  const cases = [
    [{ product: "free_report", currency: "USDC", email: BUYER }, "product"],
    [{ product: "bundle_5", currency: "USDC", email: BUYER }, "product"],
    [{ product: "__proto__", currency: "USDC", email: BUYER }, "product"],
    [{ product: "alerts_30d", currency: "BTC", email: BUYER }, "currency"],
    [{ product: "wallet_report", currency: "USDC", email: BUYER }, "target"],
    [{ product: "wallet_report", currency: "USDC", target: "0OIl" + WALLET.slice(4), email: BUYER }, "target"],
    [{ product: "wallet_report", currency: "USDC", target: WALLET.slice(0, 30), email: BUYER }, "target"],
    [{ product: "wallet_report", currency: "USDC", target: SALES_SOL, email: BUYER }, "target"],
    [{ product: "alerts_30d", currency: "USDC", email: "not-an-email" }, "email"],
    [{ product: "alerts_30d", currency: "USDC", email: "a@b.c\r\nBcc: x@y.z" }, "email"],
    [{ product: "alerts_30d", currency: "USDC", email: "x".repeat(60) + "@example.com" }, "email"],
    [{ product: "alerts_30d", currency: "USDC", email: BUYER, chain: "bitcoin" }, "chain"],
  ];
  for (const [body, code] of cases) {
    _resetMemoryLimiter();
    const { res, j, d } = await call(post("/order", body));
    assert.equal(res.status, 400, JSON.stringify(body)); assert.equal(j.error, code, JSON.stringify(body));
    assert.equal(d.sent.length, 0);
  }
  const ok = await call(post("/order", { product: "alerts_30d", currency: "USDC", email: BUYER, target: WALLET }));
  assert.equal(ok.res.status, 200);
  assert.equal(blockOf(ok.d.sent[0].raw).fields.target, "-", "target dropped for products without one");
  assert.equal(ok.j.amount, "9");
});

test("bundle_5 is not offered online", async () => {
  const { res, j, d } = await call(post("/order", { product: "bundle_5", currency: "USDC", email: BUYER }));
  assert.equal(res.status, 400);
  assert.equal(j.error, "product");
  assert.match(j.message || "", /not available to order online/i);
  assert.equal(d.sent.length, 0);
});

test("CORS and origin: only https://solwhalelabs.com", async () => {
  for (const origin of [null, "https://evil.example", "http://solwhalelabs.com", "https://solwhalelabs.github.io"]) {
    const { res, j } = await call(post("/order", { product: "alerts_30d", currency: "USDC", email: BUYER }, { origin }));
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
  let r = await call(post("/order", { product: "alerts_30d", currency: "USDC", email: BUYER }), env({ ORDER_SIGNING_JWK: "" }));
  assert.equal(r.res.status, 503);
  r = await call(post("/order", "product=bundle_5", { ct: "application/x-www-form-urlencoded" }));
  assert.equal(r.res.status, 415);
  r = await call(post("/order", { product: "alerts_30d", currency: "USDC", email: BUYER, website: "http://spam" }));
  assert.equal(r.res.status, 400); assert.equal(r.d.sent.length, 0);
  r = await call(post("/order", JSON.stringify({ product: "alerts_30d", pad: "x".repeat(20000) })));
  assert.equal(r.res.status, 413);
  r = await call(post("/order", "[1,2]"));
  assert.equal(r.res.status, 400);
});

test("intake failure returns 502 and no order", async () => {
  const d = deps({ sendIntake: async () => { throw new Error("binding down"); } });
  const { res, j } = await call(post("/order", { product: "alerts_30d", currency: "USDC", email: BUYER }), env(), d);
  assert.equal(res.status, 502); assert.equal(j.order_id, undefined);
});

test("rate limiting: fallback per IP, and the Workers binding when bound", async () => {
  const e = env({ FALLBACK_RATE_MAX: "3" });
  const d = deps();
  for (let i = 0; i < 3; i++) assert.equal((await call(post("/order", { product: "alerts_30d", currency: "USDC", email: BUYER }), e, d)).res.status, 200);
  assert.equal((await call(post("/order", { product: "alerts_30d", currency: "USDC", email: BUYER }), e, d)).res.status, 429);
  assert.equal((await call(post("/order", { product: "alerts_30d", currency: "USDC", email: BUYER }, { ip: "198.51.100.1" }), e, d)).res.status, 200);
  const keys = [];
  const bound = env({ ORDER_LIMITER: { limit: async ({ key }) => { keys.push(key); return { success: false }; } } });
  const r = await call(post("/order", { product: "alerts_30d", currency: "USDC", email: BUYER }), bound);
  assert.equal(r.res.status, 429); assert.deepEqual(keys, ["/order:203.0.113.7"]);
});

test("Turnstile hook is enforced only when a secret is set", async () => {
  const seen = [];
  const ts = async (url, init) => {
    if (String(url).includes("turnstile")) { seen.push(String(init.body)); return new Response(JSON.stringify({ success: init.body.get("response") === "good" })); }
  };
  const e = env({ TURNSTILE_SECRET: "test-only" });
  let r = await call(post("/order", { product: "alerts_30d", currency: "USDC", email: BUYER }), e, deps({ fetch: priceFetch(200, ts) }));
  assert.equal(r.res.status, 403); assert.equal(r.j.error, "turnstile");
  r = await call(post("/order", { product: "alerts_30d", currency: "USDC", email: BUYER, turnstile_token: "bad" }), e, deps({ fetch: priceFetch(200, ts) }));
  assert.equal(r.res.status, 403);
  r = await call(post("/order", { product: "alerts_30d", currency: "USDC", email: BUYER, turnstile_token: "good" }), e, deps({ fetch: priceFetch(200, ts) }));
  assert.equal(r.res.status, 200);
  assert.equal(seen.length, 2);
});

test("/order/tx needs the order's tx_token and a valid signature", async () => {
  const first = await call(post("/order", { product: "alerts_30d", currency: "USDC", email: BUYER }));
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
