import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { _resetMemoryLimiter, _resetTurnstileWarning, TURNSTILE_VERIFY_URL } from "../src/handler.js";
import { b64url } from "../src/intake.js";
import { env, deps, post, call, priceFetch, T0 } from "./helpers.js";

// The secret below is a test-only placeholder, not a real Cloudflare secret.
const SECRET = "test-only-turnstile-secret";
const BUYER = "buyer.one+swl@example.com";
const WALLET = "CDf6xGYwXewzHHypf9ptYW95UR3EFoz3VWR83nwaZN4f";
const ORDER = { product: "wallet_report", currency: "USDC", target: WALLET, email: BUYER };
const CC = { repo_or_address: "https://github.com/example/vault", tier: "quick", contact_email: "dev@example.org", accept_disclaimer: true, currency: "USDC" };
beforeEach(() => { _resetMemoryLimiter(); _resetTurnstileWarning(); });

// Fake Cloudflare siteverify: "good" passes, anything else fails. Records every verification call.
function verifier(seen, answer) {
  return priceFetch(200, async (url, init) => {
    if (String(url) !== TURNSTILE_VERIFY_URL) return null;
    seen.push({ method: init.method, secret: init.body.get("secret"), response: init.body.get("response"), remoteip: init.body.get("remoteip") });
    if (answer) return answer(init);
    return new Response(JSON.stringify(init.body.get("response") === "good" ? { success: true } : { success: false, "error-codes": ["invalid-input-response"] }));
  });
}
function capture(fn) {
  const logs = [], orig = console.warn;
  console.warn = (...a) => logs.push(a.join(" "));
  return fn(logs).finally(() => { console.warn = orig; });
}

test("with a secret: no token is a clear 400 and nothing is sent", async () => {
  const seen = [];
  const r = await call(post("/order", ORDER), env({ TURNSTILE_SECRET: SECRET }), deps({ fetch: verifier(seen) }));
  assert.equal(r.res.status, 400); assert.equal(r.j.error, "turnstile"); assert.equal(r.j.ok, false);
  assert.match(r.j.message, /complete the check/i);
  assert.equal(r.d.sent.length, 0); assert.equal(seen.length, 0, "no siteverify call without a token");
});

test("with a secret: a bad token is a 400, a good token creates the order; siteverify gets secret, token and remote IP", async () => {
  const seen = [], e = env({ TURNSTILE_SECRET: SECRET });
  let r = await call(post("/order", { ...ORDER, turnstile_token: "bad" }), e, deps({ fetch: verifier(seen) }));
  assert.equal(r.res.status, 400); assert.equal(r.j.error, "turnstile"); assert.equal(r.d.sent.length, 0);
  r = await call(post("/order", { ...ORDER, turnstile_token: "good" }, { ip: "198.51.100.9" }), e, deps({ fetch: verifier(seen) }));
  assert.equal(r.res.status, 200); assert.equal(r.d.sent.length, 1);
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1], { method: "POST", secret: SECRET, response: "good", remoteip: "198.51.100.9" });
});

test("siteverify outage or junk fails closed with the same 400", async () => {
  const e = env({ TURNSTILE_SECRET: SECRET });
  await capture(async (logs) => {
    for (const answer of [() => { throw new Error("network down"); }, () => new Response("<html>oops</html>", { status: 502 }),
      () => new Response(JSON.stringify({ success: "true" })), () => new Response(JSON.stringify({}))]) {
      _resetMemoryLimiter();
      const r = await call(post("/order", { ...ORDER, turnstile_token: "good" }), e, deps({ fetch: verifier([], answer) }));
      assert.equal(r.res.status, 400); assert.equal(r.j.error, "turnstile"); assert.equal(r.d.sent.length, 0);
    }
    assert.ok(logs.length >= 4);
  });
});

test("oversized tokens are refused without calling siteverify", async () => {
  const seen = [];
  const r = await call(post("/order", { ...ORDER, turnstile_token: "x".repeat(2049) }), env({ TURNSTILE_SECRET: SECRET }), deps({ fetch: verifier(seen) }));
  assert.equal(r.res.status, 400); assert.equal(r.j.error, "turnstile"); assert.equal(seen.length, 0);
});

test("without a secret the check is off and a warning is logged once, with no secret value", async () => {
  await capture(async (logs) => {
    for (let i = 0; i < 3; i++) {
      const r = await call(post("/order", ORDER));
      assert.equal(r.res.status, 200);
    }
    const w = logs.filter((l) => l.includes("TURNSTILE_SECRET is not set"));
    assert.equal(w.length, 1);
  });
});

test("Contract Check requests (quick and custom) need a token when the secret is set", async () => {
  const e = env({ TURNSTILE_SECRET: SECRET });
  for (const tier of ["quick", "custom"]) {
    _resetMemoryLimiter();
    const body = { ...CC, tier, currency: tier === "custom" ? undefined : "USDC" };
    let r = await call(post("/contract-check", body), e, deps({ fetch: verifier([]) }));
    assert.equal(r.res.status, 400, tier); assert.equal(r.j.error, "turnstile"); assert.equal(r.d.sent.length, 0);
    r = await call(post("/contract-check", { ...body, turnstile_token: "good" }), e, deps({ fetch: verifier([]) }));
    assert.equal(r.res.status, 200, tier + " " + JSON.stringify(r.j)); assert.equal(r.d.sent.length, 1);
  }
});

test("Custom quote acceptance needs a token too, and a good one still needs a valid quote", async () => {
  const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const pub = Buffer.from(await crypto.subtle.exportKey("raw", kp.publicKey)).toString("hex");
  const nowS = T0 / 1000, q = { o: "SWP-ABCDEFGH", u: "450.00", d: "5 days", s: "Vault", i: nowS - 60, x: nowS + 86400 };
  const line = b64url(new TextEncoder().encode(JSON.stringify(q)));
  const sig = Buffer.from(await crypto.subtle.sign({ name: "Ed25519" }, kp.privateKey, new TextEncoder().encode("swl-quote-v1\n" + line))).toString("hex");
  const quote = "q1." + line + "." + sig, e = env({ TURNSTILE_SECRET: SECRET, QUOTE_PUBKEY: pub });
  const body = { quote, currency: "USDC", accept_disclaimer: true };
  let r = await call(post("/contract-check/accept", body), e, deps({ fetch: verifier([]) }));
  assert.equal(r.res.status, 400); assert.equal(r.j.error, "turnstile"); assert.equal(r.d.sent.length, 0);
  r = await call(post("/contract-check/accept", { ...body, turnstile_token: "good" }), e, deps({ fetch: verifier([]) }));
  assert.equal(r.res.status, 200, JSON.stringify(r.j)); assert.equal(r.j.order_id, "SWP-ABCDEFGH");
});

test("/order/tx is not gated by Turnstile (tx hints carry a signed tx_token)", async () => {
  const first = await call(post("/order", ORDER));
  const r = await call(post("/order/tx", { order_id: first.j.order_id, chain: "solana", tx: "5".repeat(88), tx_token: first.j.tx_token }), env({ TURNSTILE_SECRET: SECRET }), deps({ fetch: verifier([]) }));
  assert.equal(r.res.status, 200);
});

test("the rate limit still applies, ahead of Turnstile, so floods never reach siteverify", async () => {
  const seen = [], e = env({ TURNSTILE_SECRET: SECRET, FALLBACK_RATE_MAX: "2" }), d = deps({ fetch: verifier(seen) });
  assert.equal((await call(post("/order", ORDER), e, d)).res.status, 400);
  assert.equal((await call(post("/order", ORDER), e, d)).res.status, 400);
  const r = await call(post("/order", { ...ORDER, turnstile_token: "good" }), e, d);
  assert.equal(r.res.status, 429); assert.equal(seen.length, 0);
});

test("the secret never appears in any response body", async () => {
  const e = env({ TURNSTILE_SECRET: SECRET });
  await capture(async (logs) => {
    const r = await call(post("/order", { ...ORDER, turnstile_token: "bad" }), e, deps({ fetch: verifier([]) }));
    assert.ok(!JSON.stringify(r.j).includes(SECRET));
    assert.ok(!logs.join("\n").includes(SECRET));
    assert.ok(!logs.join("\n").includes("bad"), "token not logged");
  });
});
