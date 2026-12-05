import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { handle } from "../src/handler.js";
import { _resetScanLimiter, SCAN_ORIGINS, TOKEN_PROGRAMS, HELIUS_MAINNET, validateScanCall, scanOriginAllowed } from "../src/scan-proxy.js";
import { T0 } from "./helpers.js";

// Test-only placeholder, not a real Helius key.
const KEY = "test-only-helius-key-6f1c9a";
const OWNER = "4FKmvkex9teGFX8Vz1Ki7K2CBtWnZHBySDSqxcxMcDfL";
const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const [TOKEN, TOKEN22] = TOKEN_PROGRAMS;
beforeEach(() => { _resetScanLimiter(); });

// A stand-in for the required SCAN_LIMITER binding that always allows (the per-isolate counter still applies).
const PASS_LIMITER = { limit: async () => ({ success: true }) };
const env = (over = {}) => ({ HELIUS_API_KEY: KEY, SCAN_LIMITER: PASS_LIMITER, ...over });
function upstream(answer) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    if (answer) return answer(url, init);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value: [] } }), { status: 200 });
  };
  f.calls = calls; return f;
}
const deps = (fetch = upstream()) => ({ now: () => T0, fetch, randomBytes: (n) => new Uint8Array(n), sendIntake: async () => { throw new Error("no mail"); } });
function req(body, { origin = "https://solwhalelabs.com", method = "POST", ip = "203.0.113.9", ct = "application/json", headers = {} } = {}) {
  const h = { "cf-connecting-ip": ip, ...headers };
  if (ct) h["content-type"] = ct;
  if (origin) h.origin = origin;
  const init = { method, headers: h };
  if (method !== "GET" && method !== "OPTIONS" && method !== "HEAD") init.body = typeof body === "string" ? body : JSON.stringify(body);
  return new Request("https://api.solwhalelabs.com/rpc/scan", init);
}
async function call(r, e = env(), d = deps()) {
  const logs = [], o = console.log, w = console.warn;
  console.log = (...a) => logs.push(a.join(" ")); console.warn = (...a) => logs.push(a.join(" "));
  try { const res = await handle(r, e, d); const text = await res.text(); let j = null; try { j = JSON.parse(text); } catch { /* */ }
    return { res, text, j, d, logs }; }
  finally { console.log = o; console.warn = w; }
}
const tao = (pid, extra) => ({ jsonrpc: "2.0", id: 1, method: "getTokenAccountsByOwner", params: [OWNER, { programId: pid }, { encoding: "jsonParsed", commitment: "confirmed", ...extra }] });
const gma = (keys, cfg = { encoding: "jsonParsed", commitment: "confirmed" }) => ({ jsonrpc: "2.0", id: 7, method: "getMultipleAccounts", params: [keys, cfg] });

test("allowed: getTokenAccountsByOwner for Token and Token-2022 goes to Helius mainnet with the server key, rebuilt body", async () => {
  for (const pid of [TOKEN, TOKEN22]) {
    const up = upstream();
    const r = await call(req(tao(pid)), env(), deps(up));
    assert.equal(r.res.status, 200);
    assert.deepEqual(r.j, { jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value: [] } });
    assert.equal(up.calls.length, 1);
    assert.equal(up.calls[0].url, HELIUS_MAINNET + "?api-key=" + KEY);
    assert.deepEqual(up.calls[0].body, { jsonrpc: "2.0", id: 1, method: "getTokenAccountsByOwner", params: [OWNER, { programId: pid }, { encoding: "jsonParsed", commitment: "confirmed" }] });
    assert.equal(r.res.headers.get("access-control-allow-origin"), "https://solwhalelabs.com");
    assert.equal(r.res.headers.get("cache-control"), "no-store");
  }
});

test("allowed: getMultipleAccounts with 1 and 100 keys, jsonParsed and base64", async () => {
  const keys = Array(100).fill(MINT);
  for (const [k, enc] of [[[MINT], "jsonParsed"], [keys, "base64"]]) {
    const up = upstream();
    const r = await call(req(gma(k, { encoding: enc })), env(), deps(up));
    assert.equal(r.res.status, 200, enc);
    assert.equal(up.calls[0].body.params[0].length, k.length);
    assert.equal(up.calls[0].body.params[1].encoding, enc);
    assert.equal(r.j.id, 7);
  }
});

test("blocked: every other method, including sends and indexed reads, never reaches upstream", async () => {
  for (const m of ["sendTransaction", "simulateTransaction", "getProgramAccounts", "getBalance", "getSignaturesForAddress", "getTransaction",
    "getTokenAccountsByDelegate", "requestAirdrop", "getAsset", "getAssetsByOwner", "getTokenSupply", "getAccountInfo", "getLargestAccounts", "gettokenlargestaccounts"]) {
    const up = upstream();
    const r = await call(req({ jsonrpc: "2.0", id: 1, method: m, params: [OWNER] }), env(), deps(up));
    assert.equal(r.res.status, 400, m); assert.equal(r.j.error, "not_allowed"); assert.equal(up.calls.length, 0, m);
  }
});

test("blocked: other program ids, a mint filter, extra filter keys, extra config keys, bad encodings", async () => {
  const bad = [
    { ...tao(TOKEN), params: [OWNER, { mint: MINT }, { encoding: "jsonParsed" }] },
    { ...tao(TOKEN), params: [OWNER, { programId: "11111111111111111111111111111111" }] },
    { ...tao(TOKEN), params: [OWNER, { programId: "BPFLoaderUpgradeab1e11111111111111111111111" }] },
    { ...tao(TOKEN), params: [OWNER, { programId: TOKEN, mint: MINT }] },
    tao(TOKEN, { dataSlice: { offset: 0, length: 0 } }),
    tao(TOKEN, { filters: [{ dataSize: 165 }] }),
    tao(TOKEN, { encoding: "base58" }),
    tao(TOKEN, { minContextSlot: 1 }),
    { ...tao(TOKEN), params: [OWNER, { programId: TOKEN }, {}, "extra"] },
    { ...tao(TOKEN), params: ["not-an-address", { programId: TOKEN }] },
    { ...tao(TOKEN), params: { owner: OWNER } },
    gma([MINT], { encoding: "base58" }),
    gma([MINT], { encoding: "base64+zstd" }),
    gma([MINT], { encoding: "jsonParsed", dataSlice: { offset: 0, length: 8 } }),
    gma(Array(101).fill(MINT)),
    gma([]),
    gma([MINT, "0xabc"]),
    { ...gma([MINT]), jsonrpc: "1.0" },
    { ...gma([MINT]), extra: 1 },
    { ...gma([MINT]), id: { a: 1 } },
  ];
  for (const b of bad) {
    const up = upstream();
    const r = await call(req(b), env(), deps(up));
    assert.equal(r.res.status, 400, JSON.stringify(b).slice(0, 120)); assert.equal(up.calls.length, 0);
  }
});

test("blocked: JSON-RPC batches", async () => {
  const up = upstream();
  const r = await call(req([tao(TOKEN), tao(TOKEN22)]), env(), deps(up));
  assert.equal(r.res.status, 400); assert.equal(r.j.error, "batch"); assert.equal(up.calls.length, 0);
});

test("origins: the three site origins pass; other, missing and look-alike origins get 403 without CORS", async () => {
  for (const o of SCAN_ORIGINS) assert.equal((await call(req(tao(TOKEN), { origin: o }))).res.status, 200, o);
  assert.deepEqual([...SCAN_ORIGINS].sort(), ["https://solwhalelabs.com", "https://swl-preview.pages.dev", "https://www.solwhalelabs.com"]);
  for (const o of [null, "https://evil.example", "http://solwhalelabs.com", "https://solwhalelabs.com.evil.example", "https://a.b.swl-preview.pages.dev",
    "https://solwhalelabs.com:8443", "null", "http://127.0.0.1:8793", "http://audit.swl-preview.pages.dev", "https://-x.swl-preview.pages.dev",
    "https://x-.swl-preview.pages.dev", "https://AUDIT.swl-preview.pages.dev", "https://audit.swl-preview.pages.dev.evil.example", "https://auditswl-preview.pages.dev",
    "https://audit.swl-preview.pages.dev:443", "https://audit.swl-preview.pages.dev/", "https://evil.pages.dev", "https://x_y.swl-preview.pages.dev",
    "https://" + "a".repeat(64) + ".swl-preview.pages.dev", "https://.swl-preview.pages.dev"]) {
    const up = upstream();
    const r = await call(req(tao(TOKEN), { origin: o }), env(), deps(up));
    assert.equal(r.res.status, 403, String(o)); assert.equal(r.res.headers.get("access-control-allow-origin"), null); assert.equal(up.calls.length, 0);
  }
});

test("origins: single-label Pages branch and deployment previews of swl-preview pass, with CORS for that exact origin", async () => {
  for (const o of ["https://audit.swl-preview.pages.dev", "https://e5194507.swl-preview.pages.dev", "https://relaunch-r2.swl-preview.pages.dev",
    "https://a.swl-preview.pages.dev", "https://" + "a".repeat(63) + ".swl-preview.pages.dev"]) {
    assert.ok(scanOriginAllowed(o), o);
    const r = await call(req(tao(TOKEN), { origin: o }));
    assert.equal(r.res.status, 200, o); assert.equal(r.res.headers.get("access-control-allow-origin"), o);
    const pf = await call(req(null, { method: "OPTIONS", origin: o, ct: null, headers: { "access-control-request-method": "POST" } }));
    assert.equal(pf.res.status, 204, o); assert.equal(pf.res.headers.get("access-control-allow-origin"), o);
  }
  for (const o of [undefined, null, 1, "", "https://swl-preview.pages.dev.evil.example", "https://audit.swl-preview.pages.dev\n", " https://audit.swl-preview.pages.dev"]) assert.equal(scanOriginAllowed(o), false, String(o));
});

test("allowed: getTokenLargestAccounts(mint) and (mint, { commitment }) only; rebuilt body goes to Helius", async () => {
  for (const [params, want] of [[[MINT], [MINT]], [[MINT, { commitment: "confirmed" }], [MINT, { commitment: "confirmed" }]],
    [[MINT, { commitment: "finalized" }], [MINT, { commitment: "finalized" }]], [[MINT, {}], [MINT]]]) {
    const up = upstream(async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { context: { slot: 9 }, value: [{ address: OWNER, amount: "5", decimals: 6, uiAmount: 0.000005, uiAmountString: "0.000005" }] } }), { status: 200 }));
    const r = await call(req({ jsonrpc: "2.0", id: 3, method: "getTokenLargestAccounts", params }, { origin: "https://audit.swl-preview.pages.dev" }), env(), deps(up));
    assert.equal(r.res.status, 200, JSON.stringify(params));
    assert.equal(up.calls.length, 1); assert.equal(up.calls[0].url, HELIUS_MAINNET + "?api-key=" + KEY);
    assert.deepEqual(up.calls[0].body, { jsonrpc: "2.0", id: 3, method: "getTokenLargestAccounts", params: want });
    assert.equal(r.j.result.value[0].address, OWNER); assert.ok(!r.text.includes(KEY));
  }
});

test("blocked: getTokenLargestAccounts with a bad mint, extra params or config keys", async () => {
  const bad = [[], ["not-an-address"], ["0xabc"], [MINT, { commitment: "recent" }], [MINT, { encoding: "jsonParsed" }], [MINT, { commitment: "confirmed", minContextSlot: 1 }],
    [MINT, { commitment: "confirmed" }, "extra"], [MINT, null], [MINT, []], [MINT, "confirmed"], [[MINT]], [{ mint: MINT }], [MINT + "1"]];
  for (const params of bad) {
    const up = upstream();
    const r = await call(req({ jsonrpc: "2.0", id: 1, method: "getTokenLargestAccounts", params }), env(), deps(up));
    assert.equal(r.res.status, 400, JSON.stringify(params)); assert.equal(r.j.error, "not_allowed"); assert.equal(up.calls.length, 0);
  }
  const up = upstream();
  const r = await call(req({ jsonrpc: "2.0", id: 1, method: "getTokenLargestAccounts", params: { mint: MINT } }), env(), deps(up));
  assert.equal(r.res.status, 400); assert.equal(up.calls.length, 0);
  assert.equal(validateScanCall({ jsonrpc: "2.0", id: 1, method: "getTokenLargestAccounts", params: [MINT], extra: true }), null);
});

test("preflight: allowed origin gets 204 with POST and content-type; other origin 403", async () => {
  const ok = await call(req(null, { method: "OPTIONS", origin: "https://swl-preview.pages.dev", ct: null, headers: { "access-control-request-method": "POST" } }));
  assert.equal(ok.res.status, 204);
  assert.equal(ok.res.headers.get("access-control-allow-origin"), "https://swl-preview.pages.dev");
  assert.equal(ok.res.headers.get("access-control-allow-methods"), "POST, OPTIONS");
  assert.equal(ok.res.headers.get("access-control-allow-headers"), "content-type");
  assert.match(ok.res.headers.get("vary"), /Origin/);
  const bad = await call(req(null, { method: "OPTIONS", origin: "https://evil.example", ct: null }));
  assert.equal(bad.res.status, 403); assert.equal(bad.res.headers.get("access-control-allow-origin"), null);
});

test("non-POST methods: 405; non-JSON: 415", async () => {
  for (const m of ["GET", "PUT", "DELETE", "PATCH"]) {
    const r = await call(req(m === "GET" ? null : tao(TOKEN), { method: m }));
    assert.equal(r.res.status, 405, m);
  }
  assert.equal((await call(req(JSON.stringify(tao(TOKEN)), { ct: "text/plain" }))).res.status, 415);
});

test("oversize payloads: over 8 KB is 413 (declared or actual) and never forwarded", async () => {
  const up = upstream();
  const big = JSON.stringify({ ...gma([MINT]), id: "x".repeat(10) }) + " ".repeat(9000);
  let r = await call(req(big), env(), deps(up));
  assert.equal(r.res.status, 413);
  r = await call(req(JSON.stringify(tao(TOKEN)), { headers: { "content-length": "9000" } }), env(), deps(up));
  assert.equal(r.res.status, 413);
  assert.equal(up.calls.length, 0);
  // 100 keys is about 4.5 KB, inside the limit
  assert.ok(JSON.stringify(gma(Array(100).fill(MINT))).length < 8192);
});

test("rate limit: 30 per minute per IP, then 429 with retry-after; other IPs unaffected; IPv6 counted per /64; binding also enforced", async () => {
  let r;
  for (let i = 0; i < 30; i++) { r = await call(req(tao(TOKEN))); assert.equal(r.res.status, 200, "request " + (i + 1)); }
  r = await call(req(tao(TOKEN)));
  assert.equal(r.res.status, 429); assert.equal(r.j.error, "rate"); assert.equal(r.res.headers.get("retry-after"), "60");
  assert.equal(r.res.headers.get("access-control-allow-origin"), "https://solwhalelabs.com", "the page can read the 429 and fall back");
  assert.equal((await call(req(tao(TOKEN), { ip: "198.51.100.4" }))).res.status, 200);
  _resetScanLimiter();
  for (let i = 0; i < 30; i++) await call(req(tao(TOKEN), { ip: "2001:db8:1:2::" + (i + 1).toString(16) }));
  assert.equal((await call(req(tao(TOKEN), { ip: "2001:db8:1:2:ffff::1" }))).res.status, 429);
  _resetScanLimiter();
  const seen = [];
  const binding = { limit: async ({ key }) => { seen.push(key); return { success: false }; } };
  r = await call(req(tao(TOKEN)), env({ SCAN_LIMITER: binding }));
  assert.equal(r.res.status, 429); assert.deepEqual(seen, ["scan:203.0.113.9"]);
  _resetScanLimiter();
  r = await call(req(tao(TOKEN)), env({ SCAN_LIMITER: { limit: async () => { throw new Error("binding down"); } } }));
  assert.equal(r.res.status, 503, "a binding error fails closed"); assert.equal(r.j.error, "not_configured");
  _resetScanLimiter();
  for (let i = 0; i < 5; i++) await call(req(tao(TOKEN)), env({ SCAN_RATE_MAX: "5" }));
  assert.equal((await call(req(tao(TOKEN)), env({ SCAN_RATE_MAX: "5" }))).res.status, 429, "SCAN_RATE_MAX overrides the default");
});

test("SCAN_LIMITER is required: missing or not a binding -> 503 not_configured, nothing forwarded (fail closed)", async () => {
  for (const lim of [undefined, null, {}, { limit: "nope" }]) {
    const up = upstream();
    const e = env(); if (lim === undefined) delete e.SCAN_LIMITER; else e.SCAN_LIMITER = lim;
    const r = await call(req(tao(TOKEN)), e, deps(up));
    assert.equal(r.res.status, 503, String(JSON.stringify(lim))); assert.equal(r.j.error, "not_configured"); assert.equal(up.calls.length, 0);
    assert.equal(r.res.headers.get("access-control-allow-origin"), "https://solwhalelabs.com", "the page can read it and fall back");
    assert.ok(!r.text.includes(KEY));
  }
  const ans = { limit: async () => ({}) };   // an answer without success:true counts as limited
  assert.equal((await call(req(tao(TOKEN)), env({ SCAN_LIMITER: ans }))).res.status, 429);
});

test("rate limiting runs before the body is parsed and the upstream is called", async () => {
  const up = upstream();
  for (let i = 0; i < 30; i++) await call(req({ junk: true }), env(), deps(up));
  const r = await call(req(tao(TOKEN)), env(), deps(up));
  assert.equal(r.res.status, 429); assert.equal(up.calls.length, 0);
});

test("key leakage: never in responses, errors or logs, whatever the upstream does", async () => {
  const answers = [
    () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32401, message: "invalid api key " + KEY + " for " + HELIUS_MAINNET + "?api-key=" + KEY } }), { status: 401 }),
    () => new Response("<html>Bad gateway at " + HELIUS_MAINNET + "?api-key=" + KEY + "</html>", { status: 502 }),
    () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { note: "echo " + KEY } }), { status: 200 }),
    () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "bad", data: HELIUS_MAINNET } }), { status: 200 }),
    () => { throw new TypeError("fetch failed: " + HELIUS_MAINNET + "?api-key=" + KEY); },
    () => new Response("rate limited " + KEY, { status: 429 }),
  ];
  for (const a of answers) {
    _resetScanLimiter();
    const r = await call(req(tao(TOKEN)), env(), deps(upstream(a)));
    assert.ok(r.res.status >= 500, "upstream trouble is a 5xx: " + r.res.status);
    const everything = r.text + JSON.stringify([...r.res.headers]) + r.logs.join("\n");
    assert.ok(!everything.includes(KEY), "key leaked: " + everything);
    assert.ok(!everything.includes("helius-rpc.com"), "upstream URL leaked: " + everything);
    assert.ok(!everything.includes(OWNER), "address logged or echoed");
    assert.deepEqual(Object.keys(r.j).sort(), ["error", "ok"]);
  }
});

test("timeout: an upstream that never answers is a 504 after the timeout (aborted)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hang = (url, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => { const e = new Error("aborted"); e.name = "AbortError"; rej(e); }));
  const p = call(req(tao(TOKEN)), env(), deps(upstream(hang)));
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(10000);
  const r = await p;
  assert.equal(r.res.status, 504); assert.equal(r.j.error, "upstream");
});

test("no key configured: 503 not_configured, nothing forwarded; the address is not logged on success either", async () => {
  const up = upstream();
  let r = await call(req(tao(TOKEN)), {}, deps(up));
  assert.equal(r.res.status, 503); assert.equal(r.j.error, "not_configured"); assert.equal(up.calls.length, 0);
  r = await call(req(tao(TOKEN)));
  assert.equal(r.res.status, 200); assert.equal(r.logs.length, 0, "success path logs nothing");
});

test("dev upstream override accepts only a local http stub; anything else still goes to Helius", async () => {
  for (const [v, want] of [["http://127.0.0.1:8798", "http://127.0.0.1:8798/"], ["http://localhost:9000/", "http://localhost:9000/"],
    ["https://evil.example/", HELIUS_MAINNET], ["http://127.0.0.1.evil.example:80/", HELIUS_MAINNET], ["http://10.0.0.1:8080/", HELIUS_MAINNET]]) {
    const up = upstream();
    await call(req(tao(TOKEN)), env({ SCAN_UPSTREAM_DEV: v }), deps(up));
    assert.equal(up.calls[0].url, want + "?api-key=" + KEY, v);
  }
});

test("order routes are unchanged by the scan route (still single-origin, still need their key)", async () => {
  const r = await call(new Request("https://api.solwhalelabs.com/order", { method: "POST", headers: { origin: "https://swl-preview.pages.dev", "content-type": "application/json" }, body: "{}" }), env());
  assert.equal(r.res.status, 403);
  assert.equal(validateScanCall(tao(TOKEN)).params[2].encoding, "jsonParsed");
});
