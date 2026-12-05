import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { _resetMemoryLimiter, _resetTurnstileWarning, TURNSTILE_VERIFY_URL, validTx } from "../src/handler.js";
import { SALES_EVM, BASE_USDC, BASE_CHAIN_ID, SALES_SOL, PRODUCTS } from "../src/config.js";
import { FIELDS, canonical, decodeMime } from "../src/intake.js";
import { env, deps, post, call, priceFetch, verifySig, prng } from "./helpers.js";

const WALLET = "CDf6xGYwXewzHHypf9ptYW95UR3EFoz3VWR83nwaZN4f";
const BUYER = "buyer.one+swl@example.com";
const PAYER = "0xAbCdEf1111111111111111111111111111111111";
const ON = () => env({ EVM_ENABLED: "1" });
const base = (over = {}) => ({ product: "wallet_report", chain: "base", currency: "USDC", target: WALLET, email: BUYER, ...over });
beforeEach(() => { _resetMemoryLimiter(); _resetTurnstileWarning(); });

function blockOf(raw) {
  const text = decodeMime(raw).text;
  const m = /-----BEGIN SWL ORDER v1-----\r?\n([\s\S]*?)\r?\n-----END SWL ORDER v1-----\r?\nsig: ([0-9a-f]{128})/.exec(text);
  assert.ok(m, "signed block present");
  const fields = {};
  for (const line of m[1].split(/\r?\n/)) { const i = line.indexOf(": "); fields[line.slice(0, i)] = line.slice(i + 2); }
  return { body: m[1].replace(/\r\n/g, "\n"), sig: m[2], fields, text };
}

test("the constants are the approved ones", () => {
  assert.equal(SALES_EVM, "0x672791c02ff009e8ba37A4C59ed9E2e0F67D201d");
  assert.equal(BASE_USDC, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  assert.equal(BASE_CHAIN_ID, 8453);
});

test("Base is refused unless EVM_ENABLED=1", async () => {
  for (const e of [env(), env({ EVM_ENABLED: "true" }), env({ EVM_ENABLED: "0" })]) {
    _resetMemoryLimiter();
    const r = await call(post("/order", base()), e);
    assert.equal(r.res.status, 400); assert.equal(r.j.error, "chain"); assert.equal(r.d.sent.length, 0);
  }
  const first = await call(post("/order", { product: "wallet_report", currency: "USDC", target: WALLET, email: BUYER }));
  const r = await call(post("/order/tx", { order_id: first.j.order_id, chain: "base", tx: "0x" + "a".repeat(64), tx_token: first.j.tx_token }));
  assert.equal(r.res.status, 400); assert.equal(r.j.error, "chain"); assert.equal(r.d.sent.length, 0);
});

test("Base order: server-set price plus a small identifying amount, Sales EVM recipient, signed fields", async () => {
  const { res, j, d } = await call(post("/order", base({ payer: PAYER, amount: "0.01", recipient: "0x" + "9".repeat(40) })), ON());
  assert.equal(res.status, 200);
  assert.equal(j.chain, "base"); assert.equal(j.chain_id, 8453); assert.equal(j.currency, "USDC");
  assert.equal(j.recipient, SALES_EVM); assert.equal(j.token, BASE_USDC);
  const atomic = BigInt(j.amount_atomic), extra = atomic - 5000000n;
  assert.ok(extra >= 1n && extra <= 9999n, "extra " + extra);
  assert.match(j.amount, /^5\.\d{1,6}$/);
  assert.equal(j.payer, PAYER.toLowerCase());
  assert.equal(j.expires_at - j.created_at, 86400);
  assert.match(j.tx_token, /^[0-9a-f]{32}$/);
  assert.equal(j.requote_token, undefined); assert.equal(j.solana_pay_url, undefined);
  assert.equal(j.eip681_url, "ethereum:" + BASE_USDC + "@8453/transfer?address=" + SALES_EVM + "&uint256=" + j.amount_atomic);
  assert.ok(!JSON.stringify(j).includes("buyer.one"), "email never in the response");
  assert.equal(d.sent.length, 1);
  const b = blockOf(d.sent[0].raw);
  assert.deepEqual(Object.keys(b.fields), FIELDS);
  assert.deepEqual({ chain: b.fields.chain, token: b.fields.token, recipient: b.fields.recipient, payer: b.fields.payer, reference: b.fields.reference,
    memo: b.fields.memo, currency: b.fields.currency, target: b.fields.target, amount_atomic: b.fields.amount_atomic, quote_usd: b.fields.quote_usd },
  { chain: "base", token: BASE_USDC, recipient: SALES_EVM, payer: PAYER.toLowerCase(), reference: "-", memo: j.order_id, currency: "USDC", target: WALLET,
    amount_atomic: j.amount_atomic, quote_usd: "-" });
  assert.ok(await verifySig("swl-order-v1\n" + b.body, b.sig), "Ed25519 signature verifies");
  assert.ok(!/^Subject:.*buyer/m.test(d.sent[0].raw));
});

test("the amount is the list price for every product, never from the page", async () => {
  for (const [id, p] of Object.entries(PRODUCTS)) {
    if (p.online === false) continue;
    _resetMemoryLimiter();
    const body = base({ product: id, target: p.target ? WALLET : undefined });
    const { res, j } = await call(post("/order", body), ON());
    assert.equal(res.status, 200, id);
    const price = BigInt(Math.round(Number(p.usdc) * 1e6));
    const extra = BigInt(j.amount_atomic) - price;
    assert.ok(extra >= 1n && extra <= 9999n, id);
  }
});

test("the identifying amount spans 1..9999 and differs between orders", async () => {
  const seen = new Set();
  for (let i = 0; i < 60; i++) {
    _resetMemoryLimiter();
    const r = await call(post("/order", base()), ON(), deps({ randomBytes: prng }));
    const extra = Number(BigInt(r.j.amount_atomic) - 5000000n);
    assert.ok(extra >= 1 && extra <= 9999);
    seen.add(extra);
  }
  assert.ok(seen.size > 40, "spread " + seen.size);
  const edges = [[0, 0, 1], [0x27, 0x0e, 9999], [0x27, 0x0f, 1], [0xff, 0xff, 1 + (65535 % 9999)]];   // 1 at the bottom, 9999 at the top, then it wraps
  for (const [a, b, want] of edges) {
    _resetMemoryLimiter();
    const r = await call(post("/order", base()), ON(), deps({ randomBytes: (n) => (n === 2 ? Uint8Array.of(a, b) : prng(n)) }));
    assert.equal(Number(BigInt(r.j.amount_atomic) - 5000000n), want);
  }
});

test("Base validation: payer, currency, product, target, email", async () => {
  const cases = [
    [{ payer: "0x1234" }, "payer"], [{ payer: "0x" + "g".repeat(40) }, "payer"], [{ payer: SALES_EVM }, "payer"],
    [{ payer: SALES_EVM.toUpperCase().replace("0X", "0x") }, "payer"], [{ payer: "0x" + "0".repeat(40) }, "payer"], [{ payer: 5 }, "payer"],
    [{ currency: "SOL" }, "currency"], [{ currency: "ETH" }, "currency"], [{ product: "bundle_5", target: undefined }, "product"],
    [{ product: "nope" }, "product"], [{ target: "not-an-address" }, "target"], [{ target: SALES_SOL }, "target"], [{ email: "bad" }, "email"],
  ];
  for (const [over, code] of cases) {
    _resetMemoryLimiter();
    const r = await call(post("/order", base(over)), ON());
    assert.equal(r.res.status, 400, JSON.stringify(over)); assert.equal(r.j.error, code, JSON.stringify(over)); assert.equal(r.d.sent.length, 0);
  }
  for (const empty of [undefined, null, ""]) {
    _resetMemoryLimiter();
    const r = await call(post("/order", base({ payer: empty })), ON());
    assert.equal(r.res.status, 200); assert.equal(r.j.payer, null);
  }
});

test("Solana orders are unchanged when EVM is on", async () => {
  const r = await call(post("/order", { product: "wallet_report", currency: "USDC", target: WALLET, email: BUYER }), ON());
  assert.equal(r.res.status, 200); assert.equal(r.j.chain, "solana"); assert.equal(r.j.recipient, SALES_SOL); assert.equal(r.j.amount, "5");
});

test("Contract Check stays on Solana: no Base path there", async () => {
  const r = await call(post("/contract-check", { repo_or_address: "https://github.com/example/vault", tier: "quick", contact_email: "dev@example.org",
    accept_disclaimer: true, currency: "USDC", chain: "base" }), ON());
  assert.equal(r.res.status, 200); assert.equal(r.j.chain, "solana"); assert.equal(r.j.recipient, SALES_SOL);
});

test("Turnstile and the rate limit apply to Base orders", async () => {
  const verify = priceFetch(200, async (url, init) => {
    if (String(url) === TURNSTILE_VERIFY_URL) return new Response(JSON.stringify({ success: init.body.get("response") === "good" }));
  });
  const e = env({ EVM_ENABLED: "1", TURNSTILE_SECRET: "test-only", FALLBACK_RATE_MAX: "3" });
  let r = await call(post("/order", base()), e, deps({ fetch: verify }));
  assert.equal(r.res.status, 400); assert.equal(r.j.error, "turnstile");
  r = await call(post("/order", base({ turnstile_token: "good" })), e, deps({ fetch: verify }));
  assert.equal(r.res.status, 200); assert.equal(r.j.chain, "base");
  _resetMemoryLimiter();
  const d = deps({ fetch: verify });
  for (let i = 0; i < 3; i++) await call(post("/order", base({ turnstile_token: "good" })), e, d);
  assert.equal((await call(post("/order", base({ turnstile_token: "good" })), e, d)).res.status, 429);
});

test("/order/tx accepts a Base hash for a Base order, lowercased, and signs the hint", async () => {
  const first = await call(post("/order", base()), ON());
  const hash = "0x" + "AbCdEf0123456789".repeat(4);
  const r = await call(post("/order/tx", { order_id: first.j.order_id, chain: "base", tx: hash, tx_token: first.j.tx_token }), ON());
  assert.equal(r.res.status, 200, JSON.stringify(r.j)); assert.equal(r.d.sent.length, 1);
  const text = decodeMime(r.d.sent[0].raw).text;
  assert.ok(text.includes("chain: base\ntx: " + hash.toLowerCase()) || text.includes("chain: base\r\ntx: " + hash.toLowerCase()));
  assert.ok(/-----BEGIN SWL TXHINT v1-----/.test(text));
  for (const bad of ["0x12", "0x" + "z".repeat(64), "a".repeat(64), "0x" + "a".repeat(63)]) {
    _resetMemoryLimiter();
    const x = await call(post("/order/tx", { order_id: first.j.order_id, chain: "base", tx: bad, tx_token: first.j.tx_token }), ON());
    assert.equal(x.res.status, 400, bad); assert.equal(x.j.error, "tx");
  }
  _resetMemoryLimiter();
  const wrongToken = await call(post("/order/tx", { order_id: first.j.order_id, chain: "base", tx: hash, tx_token: "0".repeat(32) }), ON());
  assert.equal(wrongToken.res.status, 403);
});

test("validTx knows Base hashes and still refuses everything else", () => {
  assert.ok(validTx("base", "0x" + "a".repeat(64)));
  assert.ok(!validTx("base", "0x" + "A".repeat(64)), "the route lowercases first; validTx itself is strict");
  assert.ok(!validTx("ethereum", "0x" + "a".repeat(64)));
  assert.ok(!validTx("solana", "0x" + "a".repeat(64)));
});
