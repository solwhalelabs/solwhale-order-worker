import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { _resetMemoryLimiter } from "../src/handler.js";
import { _resetReplay, signedText, INTAKE_TTL_SECONDS } from "../src/intake-api.js";
import { env, deps, post, call, T0, ORIGIN } from "./helpers.js";

const WALLET = "CDf6xGYwXewzHHypf9ptYW95UR3EFoz3VWR83nwaZN4f";
// Throwaway box key for the tests only (never written to disk).
const box = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const BOX_PUB = Buffer.from(await crypto.subtle.exportKey("raw", box.publicKey)).toString("hex");
const other = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);

function fakeKV() {
  const m = new Map();
  return {
    m,
    async put(k, v, o = {}) { m.set(k, { v: String(v), o }); },
    async get(k) { return m.has(k) ? m.get(k).v : null; },
    async delete(k) { m.delete(k); },
    async list({ prefix = "", limit = 1000 } = {}) {
      const keys = [...m.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, limit)
        .map((name) => ({ name, metadata: m.get(name).o.metadata }));
      return { keys, list_complete: true };
    },
  };
}
const ienv = (kv, over = {}) => env({ ORDERS_INTAKE: kv, INTAKE_PUBKEY: BOX_PUB, ...over });

async function signed(method, path, body = "", { ts = T0, key = box.privateKey, origin, sig } = {}) {
  const h = createHash("sha256").update(body).digest("hex");
  const s = sig || Buffer.from(await crypto.subtle.sign({ name: "Ed25519" }, key,
    new TextEncoder().encode(signedText(method, path, String(ts), h)))).toString("hex");
  const headers = { "x-swl-timestamp": String(ts), "x-swl-signature": s, "cf-connecting-ip": "198.51.100.9" };
  if (method === "POST") headers["content-type"] = "application/json";
  if (origin) headers.origin = origin;
  return new Request("https://api.solwhalelabs.com" + path, { method, headers, body: method === "POST" ? body : undefined });
}

beforeEach(() => { _resetMemoryLimiter(); _resetReplay(); });

test("order writes the exact signed block to KV (48h TTL) after the intake email", async () => {
  const kv = fakeKV();
  const { res, j, d } = await call(post("/order", { product: "wallet_report", currency: "USDC", target: WALLET, email: "b@example.com" }), ienv(kv));
  assert.equal(res.status, 200);
  assert.equal(d.sent.length, 1, "email fallback still sent");
  const e = kv.m.get("pending:" + j.order_id);
  assert.ok(e, "KV entry");
  assert.equal(e.o.expirationTtl, INTAKE_TTL_SECONDS);
  assert.equal(e.o.metadata.order_id, j.order_id);
  assert.match(e.v, /^-----BEGIN SWL ORDER v1-----\norder_id: SWP-[A-Z0-9]{8}\n[\s\S]*-----END SWL ORDER v1-----\nsig: [0-9a-f]{128}\n$/);
  const mail = Buffer.from(d.sent[0].raw.split("\r\n\r\n")[1].replace(/\s+/g, ""), "base64").toString("utf8").replace(/\r\n/g, "\n");
  assert.ok(mail.includes(e.v.trimEnd()), "KV block is byte-identical to the emailed block");
});

test("KV failure or missing binding never breaks an order", async () => {
  const bad = { ...fakeKV(), put: async () => { throw new Error("kv down"); } };
  assert.equal((await call(post("/order", { product: "wallet_report", currency: "USDC", target: WALLET, email: "b@example.com" }), ienv(bad))).res.status, 200);
  assert.equal((await call(post("/order", { product: "wallet_report", currency: "USDC", target: WALLET, email: "b@example.com" }), env())).res.status, 200);
});

test("failed intake email writes nothing to KV", async () => {
  const kv = fakeKV();
  const d = deps({ sendIntake: async () => { throw new Error("x"); } });
  const { res } = await call(post("/order", { product: "wallet_report", currency: "USDC", target: WALLET, email: "b@example.com" }), ienv(kv), d);
  assert.equal(res.status, 502); assert.equal(kv.m.size, 0);
});

test("Contract Check Quick stores CCREQ + ORDER blocks; Custom stores the CCREQ block", async () => {
  const kv = fakeKV();
  const base = { repo_or_address: "https://github.com/example/vault", contact_email: "dev@example.org", accept_disclaimer: true, currency: "USDC" };
  const q = await call(post("/contract-check", { ...base, tier: "quick" }), ienv(kv));
  const v = kv.m.get("pending:" + q.j.order_id).v;
  assert.ok(v.indexOf("BEGIN SWL CCREQ v1") < v.indexOf("BEGIN SWL ORDER v1") && v.includes("BEGIN SWL CCREQ"));
  const c = await call(post("/contract-check", { ...base, tier: "custom" }), ienv(kv));
  const cv = kv.m.get("pending:" + c.j.order_id).v;
  assert.ok(cv.includes("BEGIN SWL CCREQ v1") && !cv.includes("BEGIN SWL ORDER"));
});

test("GET /intake/pending with a valid box signature lists {order_id, key, block}", async () => {
  const kv = fakeKV();
  const o = await call(post("/order", { product: "wallet_report", currency: "USDC", target: WALLET, email: "b@example.com" }), ienv(kv));
  const { res, j } = await call(await signed("GET", "/intake/pending"), ienv(kv));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), null);
  assert.equal(j.entries.length, 1);
  assert.equal(j.entries[0].order_id, o.j.order_id);
  assert.equal(j.entries[0].key, "pending:" + o.j.order_id);
  assert.ok(j.entries[0].block.includes("BEGIN SWL ORDER v1"));
});

test("auth: missing, wrong key, tampered path, stale or future clock are refused", async () => {
  const kv = fakeKV();
  const E = ienv(kv);
  const bare = new Request("https://api.solwhalelabs.com/intake/pending", { method: "GET" });
  assert.equal((await call(bare, E)).res.status, 401);
  assert.equal((await call(await signed("GET", "/intake/pending", "", { key: other.privateKey }), E)).res.status, 401);
  const r = await signed("GET", "/intake/ack");   // signature for another path
  const moved = new Request("https://api.solwhalelabs.com/intake/pending", { method: "GET", headers: r.headers });
  assert.equal((await call(moved, E)).res.status, 401);
  for (const ts of [T0 - 121000, T0 + 121000]) {
    const r = await call(await signed("GET", "/intake/pending", "", { ts }), E);
    assert.equal(r.res.status, 401); assert.equal(r.j.error, "auth");   // clock errors look like any auth error
  }
  assert.equal((await call(await signed("GET", "/intake/pending", "", { ts: T0 - 119000 }), E)).res.status, 200);
});

test("auth: body is covered by the signature", async () => {
  const kv = fakeKV();
  const good = await signed("POST", "/intake/ack", JSON.stringify({ order_ids: ["SWP-AAAAAAAA"] }));
  const swapped = new Request(good.url, { method: "POST", headers: good.headers, body: JSON.stringify({ order_ids: ["SWP-BBBBBBBB"] }) });
  assert.equal((await call(swapped, ienv(kv))).res.status, 401);
});

test("replay of the same signed request is refused (memory and KV marker)", async () => {
  const kv = fakeKV();
  assert.equal((await call(await signed("GET", "/intake/pending"), ienv(kv))).res.status, 200);
  assert.equal((await call(await signed("GET", "/intake/pending"), ienv(kv))).res.status, 409);
  _resetReplay();   // another isolate: the KV marker still catches it
  assert.equal((await call(await signed("GET", "/intake/pending"), ienv(kv))).res.status, 409);
  assert.equal((await call(await signed("GET", "/intake/pending", "", { ts: T0 + 1 }), ienv(kv))).res.status, 200);
});

test("POST /intake/ack deletes only the named pending keys and is idempotent", async () => {
  const kv = fakeKV();
  await kv.put("pending:SWP-AAAAAAAA", "a"); await kv.put("pending:SWP-BBBBBBBB", "b"); await kv.put("pending:SWP-AAAAAAAA:accept", "c");
  const body = JSON.stringify({ order_ids: ["SWP-AAAAAAAA"] });
  const { res, j } = await call(await signed("POST", "/intake/ack", body), ienv(kv));
  assert.equal(res.status, 200); assert.deepEqual(j.deleted, ["pending:SWP-AAAAAAAA"]);
  assert.ok(kv.m.has("pending:SWP-BBBBBBBB") && kv.m.has("pending:SWP-AAAAAAAA:accept"));
  const again = await call(await signed("POST", "/intake/ack", body, { ts: T0 + 5 }), ienv(kv));
  assert.equal(again.res.status, 200);
  const k2 = JSON.stringify({ keys: ["pending:SWP-AAAAAAAA:accept"] });
  assert.equal((await call(await signed("POST", "/intake/ack", k2, { ts: T0 + 6 }), ienv(kv))).res.status, 200);
  assert.ok(!kv.m.has("pending:SWP-AAAAAAAA:accept"));
  for (const b of [{}, { order_ids: ["nope"] }, { keys: ["nonce:abc"] }, { order_ids: "SWP-AAAAAAAA" }]) {
    const r = await call(await signed("POST", "/intake/ack", JSON.stringify(b), { ts: T0 + 10 + Math.floor(Math.random() * 1000) }), ienv(kv));
    assert.equal(r.res.status, 400, JSON.stringify(b));
  }
});

test("browser origins are refused and get no CORS headers, preflight included", async () => {
  const kv = fakeKV();
  const r = await call(await signed("GET", "/intake/pending", "", { origin: ORIGIN }), ienv(kv));
  assert.equal(r.res.status, 403); assert.equal(r.res.headers.get("access-control-allow-origin"), null);
  const pre = new Request("https://api.solwhalelabs.com/intake/pending", { method: "OPTIONS", headers: { origin: ORIGIN, "access-control-request-method": "GET" } });
  const p = await call(pre, ienv(kv));
  assert.equal(p.res.status, 403); assert.equal(p.res.headers.get("access-control-allow-origin"), null);
});

test("wrong method, missing binding or pubkey", async () => {
  const kv = fakeKV();
  assert.equal((await call(await signed("POST", "/intake/pending", "{}"), ienv(kv))).res.status, 405);
  assert.equal((await call(await signed("GET", "/intake/pending"), env({ INTAKE_PUBKEY: BOX_PUB }))).res.status, 503);  // authenticated, no binding
  const noKey = await call(await signed("GET", "/intake/pending", "", { ts: T0 + 2 }), env({ ORDERS_INTAKE: kv }));
  assert.equal(noKey.res.status, 401); assert.equal(noKey.j.error, "auth");                                          // setup error = auth
});

test("intake routes are rate limited per IP", async () => {
  const kv = fakeKV();
  let last;
  for (let i = 0; i < 12; i++) last = await call(await signed("GET", "/intake/pending", "", { ts: T0 + 100 + i }), ienv(kv));
  assert.equal(last.res.status, 429);
});

test("concurrent copies of one signed request: exactly one 200, the rest 409", async () => {
  // A KV whose get/put yield, as the real one does, so the copies interleave.
  const kv = fakeKV(); const g = kv.get, p = kv.put;
  kv.get = async (k) => { await new Promise((r) => setTimeout(r, 5)); return g(k); };
  kv.put = async (k, v, o) => { await new Promise((r) => setTimeout(r, 5)); return p(k, v, o); };
  const reqs = await Promise.all([0, 1, 2, 3].map(() => signed("GET", "/intake/pending")));
  const out = await Promise.all(reqs.map((r) => call(r, ienv(kv))));
  assert.deepEqual(out.map((o) => o.res.status).sort(), [200, 409, 409, 409]);
  assert.ok([...kv.m.keys()].some((k) => /^nonce:[0-9a-f]{64}$/.test(k)), "KV marker keyed on sha256 nonce");
});

test("signature covers the exact body bytes (non-ASCII body)", async () => {
  const kv = fakeKV();
  await kv.put("pending:SWP-AAAAAAAA", "a");
  const body = JSON.stringify({ order_ids: ["SWP-AAAAAAAA"], note: "café ✓" });
  const r = await call(await signed("POST", "/intake/ack", body), ienv(kv));
  assert.equal(r.res.status, 200); assert.ok(!kv.m.has("pending:SWP-AAAAAAAA"));
});
