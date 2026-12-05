import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { _resetMemoryLimiter, _resetTurnstileWarning, TURNSTILE_VERIFY_URL } from "../src/handler.js";
import { validateToolRequest, PRICE_BANDS } from "../src/request.js";
import { env, deps, post, call, priceFetch } from "./helpers.js";

const REQ_TO = "requests@example.invalid";
const OK = { tool_name: "Airdrop checker", what: "List airdrops a wallet can claim.", who: "Solana wallet holders", cost: "no_charge" };
const E = (over = {}) => env({ REQUEST_TO: REQ_TO, ...over });
beforeEach(() => { _resetMemoryLimiter(); _resetTurnstileWarning(); });

const quiet = async (fn) => { const o = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = o; } };

test("a valid request is emailed to REQUEST_TO only, never to the order intake, and writes nothing else", async () => {
  const kv = { puts: 0, put: async () => { kv.puts++; }, get: async () => null };
  const r = await quiet(() => call(post("/request", { ...OK, email: "me@example.org" }), E({ ORDERS_INTAKE: kv }), deps()));
  assert.equal(r.res.status, 200); assert.deepEqual(r.j, { ok: true });
  assert.equal(r.d.sent.length, 1);
  assert.equal(r.d.sent[0].to, REQ_TO);
  assert.notEqual(r.d.sent[0].to, "intake@example.invalid");
  assert.equal(kv.puts, 0, "no pending-intake write");
  const raw = String(r.d.sent[0].raw);
  assert.match(raw, /Subject: Tool request: Airdrop checker/);
  const text = Buffer.from(raw.split("\r\n\r\n")[1].replace(/\s+/g, ""), "base64").toString("utf8");
  assert.match(text, /not an order; nothing to import/);
  assert.match(text, /Cost model: No charge/);
  assert.doesNotMatch(text, /SWP-|Import with|-----BEGIN/);
  assert.equal(r.res.headers.get("access-control-allow-origin"), "https://solwhalelabs.com");
});

test("without REQUEST_TO the route is closed (503) and nothing is sent", async () => {
  const r = await call(post("/request", OK), env(), deps());
  assert.equal(r.res.status, 503); assert.equal(r.j.error, "not_configured"); assert.equal(r.d.sent.length, 0);
});

test("same origin rule as orders", async () => {
  const r = await call(post("/request", OK, { origin: "https://evil.example" }), E(), deps());
  assert.equal(r.res.status, 403); assert.equal(r.d.sent.length, 0);
});

test("same size rule as orders", async () => {
  const r = await quiet(() => call(post("/request", JSON.stringify({ ...OK, what: "x".repeat(20000) })), E(), deps()));
  assert.equal(r.res.status, 413); assert.equal(r.d.sent.length, 0);
});

test("honeypot and Turnstile: a secret set means a good token is required", async () => {
  let r = await quiet(() => call(post("/request", { ...OK, website: "x" }), E(), deps()));
  assert.equal(r.res.status, 400); assert.equal(r.d.sent.length, 0);
  const verify = priceFetch(200, async (url, init) => String(url) === TURNSTILE_VERIFY_URL
    ? new Response(JSON.stringify({ success: init.body.get("response") === "good" })) : null);
  r = await quiet(() => call(post("/request", OK), E({ TURNSTILE_SECRET: "test-only" }), deps({ fetch: verify })));
  assert.equal(r.res.status, 400); assert.equal(r.j.error, "turnstile");
  r = await quiet(() => call(post("/request", { ...OK, turnstile_token: "bad" }), E({ TURNSTILE_SECRET: "test-only" }), deps({ fetch: verify })));
  assert.equal(r.res.status, 400);
  r = await call(post("/request", { ...OK, turnstile_token: "good" }), E({ TURNSTILE_SECRET: "test-only" }), deps({ fetch: verify }));
  assert.equal(r.res.status, 200); assert.equal(r.d.sent.length, 1);
});

test("rate limit applies per IP", async () => {
  const e = E();
  let last;
  await quiet(async () => { for (let i = 0; i < 40; i++) last = await call(post("/request", OK), e, deps()); });
  assert.equal(last.res.status, 429);
});

test("field rules: required fields, cost model, price band only when paid, optional email", () => {
  assert.throws(() => validateToolRequest({ ...OK, tool_name: " " }), /name the tool/);
  assert.throws(() => validateToolRequest({ ...OK, what: "" }), /should do/);
  assert.throws(() => validateToolRequest({ ...OK, who: "" }), /who the tool is for/);
  assert.throws(() => validateToolRequest({ ...OK, cost: "gratis" }), /No charge or Paid/);
  assert.throws(() => validateToolRequest({ ...OK, cost: "paid" }), /price range/);
  assert.throws(() => validateToolRequest({ ...OK, price_band: "under_10" }), /only applies to a paid tool/);
  for (const b of Object.keys(PRICE_BANDS)) assert.equal(validateToolRequest({ ...OK, cost: "paid", price_band: b }).price_band, b);
  assert.equal(validateToolRequest(OK).email, "");
  assert.throws(() => validateToolRequest({ ...OK, email: "not-an-email" }), /email address/);
  assert.throws(() => validateToolRequest({ ...OK, tool_name: "x".repeat(81) }), /shorter/);
  assert.equal(validateToolRequest({ ...OK, tool_name: "a\u0000b" }).tool_name, "a b");
});
