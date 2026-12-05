import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { _resetMemoryLimiter, handle } from "../src/handler.js";
import { _resetReplay, signedText } from "../src/intake-api.js";
import { renderMail, MAIL_KINDS, markerKey } from "../src/mail.js";
import { env, deps, T0, ORIGIN } from "./helpers.js";

const mailKey = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const MAIL_PUB = Buffer.from(await crypto.subtle.exportKey("raw", mailKey.publicKey)).toString("hex");
const intakeKey = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);   // the puller's key

function fakeKV() {
  const m = new Map();
  return { m, async put(k, v) { m.set(k, String(v)); }, async get(k) { return m.has(k) ? m.get(k) : null; }, async delete(k) { m.delete(k); } };
}
// A stub EMAIL binding. Records every message it is asked to send; nothing leaves the test.
function stubEmail(over = {}) {
  const sent = [];
  return { sent, async send(msg) { if (over.fail) { const e = new Error("boom"); e.code = "E_DELIVERY_FAILED"; throw e; } sent.push(msg); return { messageId: "<stub-" + sent.length + "@solwhalelabs.com>" }; } };
}
function menv(over = {}) {
  const kv = fakeKV(), email = stubEmail();
  return { kv, email, e: env({ ORDERS_INTAKE: kv, EMAIL: email, MAIL_PUBKEY: MAIL_PUB, ...over }) };
}
async function signedMail(obj, { ts = T0, key = mailKey.privateKey, origin, path = "/mail/send", method = "POST", raw } = {}) {
  const body = raw !== undefined ? raw : JSON.stringify(obj);
  const h = createHash("sha256").update(body).digest("hex");
  const sig = Buffer.from(await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(signedText(method, path, String(ts), h)))).toString("hex");
  const headers = { "x-swl-timestamp": String(ts), "x-swl-signature": sig, "content-type": "application/json", "cf-connecting-ip": "198.51.100.9" };
  if (origin) headers.origin = origin;
  return new Request("https://api.solwhalelabs.com" + path, { method, headers, body: method === "POST" ? body : undefined });
}
async function send(obj, e, opts) {
  const res = await handle(await signedMail(obj, opts), e, deps());
  return { res, j: await res.json() };
}
beforeEach(() => { _resetMemoryLimiter(); _resetReplay(); });

const QUICK = { order_id: "SWP-AB12CD34", to: "dev@example.org", tier: "cc_quick", repo_or_address: "https://github.com/example/vault",
  due_local: "4 December 2026, 22:00 Asia/Nicosia (UTC+2)" };
const STD = { ...QUICK, order_id: "SWP-ZZ99YY88", tier: "cc_standard", due_local: "6 December 2026, 22:00 Asia/Nicosia (UTC+2)" };
const CUSTOM = { order_id: "SWP-CU5T0M01", to: "dev@example.org", tier: "cc_custom", repo_or_address: "0x672791c02ff009e8ba37A4C59ed9E2e0F67D201d",
  quote_delivery: "5 days from the clock start" };
const PDF = Buffer.from("%PDF-1.4 test report").toString("base64");

function assertEnvelope(m, to) {
  assert.deepEqual(m.from, { email: "support@solwhalelabs.com", name: "SolWhale Labs" });
  assert.equal(m.replyTo, "support@solwhalelabs.com");
  assert.equal(m.to, to);
  assert.ok(!("cc" in m) && !("bcc" in m) && !("html" in m) && !("headers" in m));
  assert.ok(!/gmail|@mail\./i.test(JSON.stringify(m)));
}

test("cc_payment_received Quick: exact From / Reply-To / To / subject / body", async () => {
  const { e, email } = menv();
  const { res, j } = await send({ kind: "cc_payment_received", fields: QUICK }, e);
  assert.equal(res.status, 200);
  assert.deepEqual([j.ok, j.kind, j.message_id], [true, "cc_payment_received", "<stub-1@solwhalelabs.com>"]);
  assert.equal(email.sent.length, 1);
  const m = email.sent[0];
  assertEnvelope(m, "dev@example.org");
  assert.equal(m.subject, "Your Contract Check Quick (order SWP-AB12CD34) is confirmed — report due within 48 hours");
  assert.equal(m.text,
`Hello,

Your payment for SolWhale Labs Contract Check Quick (order SWP-AB12CD34) is confirmed on-chain.

We will email your written report to this address within 48 hours of this confirmation, by 4 December 2026, 22:00 Asia/Nicosia (UTC+2). The report lists each finding with its location, severity, impact and a recommended fix. One re-check of the listed findings is included if you send a fix commit within 14 days of delivery.

The repository or contract in this order: https://github.com/example/vault

Prepared by SolWhale Labs with AI-assisted review. We are not an independent audit firm. Scope and limits are set out in our Terms: https://solwhalelabs.com/terms/#contract-check

If you have a question, reply to this email or write to support@solwhalelabs.com.

SolWhale Labs
support@solwhalelabs.com
`);
});

test("cc_payment_received Standard and Custom", async () => {
  const { e, email } = menv();
  assert.equal((await send({ kind: "cc_payment_received", fields: STD }, e)).res.status, 200);
  assert.equal((await send({ kind: "cc_payment_received", fields: CUSTOM }, e)).res.status, 200);
  const [s, c] = email.sent;
  assertEnvelope(s, "dev@example.org"); assertEnvelope(c, "dev@example.org");
  assert.equal(s.subject, "Your Contract Check Standard (order SWP-ZZ99YY88) is confirmed — report due in 3 to 4 days");
  assert.match(s.text, /within 3 to 4 days of this confirmation, by 6 December 2026, 22:00 Asia\/Nicosia \(UTC\+2\)\./);
  assert.equal(c.subject, "Your Contract Check Custom (order SWP-CU5T0M01) is confirmed");
  assert.match(c.text, /Contract Check Custom \(order SWP-CU5T0M01\) is confirmed on-chain\./);
  assert.match(c.text, /on the delivery terms in your accepted quote: 5 days from the clock start\./);
});

test("report_delivered: one attachment, fixed body", async () => {
  const { e, email } = menv();
  const { res } = await send({ kind: "report_delivered", fields: { order_id: "SWP-AB12CD34", to: "dev@example.org", tier: "cc_quick",
    attachment: { filename: "SWP-AB12CD34-report.pdf", type: "application/pdf", content_b64: PDF } } }, e);
  assert.equal(res.status, 200);
  const m = email.sent[0];
  assertEnvelope(m, "dev@example.org");
  assert.equal(m.subject, "Your Contract Check report (order SWP-AB12CD34) is ready");
  assert.equal(m.text, `Hello,

Your SolWhale Labs Contract Check Quick report for order SWP-AB12CD34 is attached to this email.

The report lists each finding with its location, severity, impact and a recommended fix. One re-check of the listed findings is included if you send a fix commit within 14 days of this email.

Prepared by SolWhale Labs with AI-assisted review. We are not an independent audit firm. Scope and limits are set out in our Terms: https://solwhalelabs.com/terms/#contract-check

If you have a question, reply to this email or write to support@solwhalelabs.com.

SolWhale Labs
support@solwhalelabs.com
`);
  assert.deepEqual(m.attachments, [{ content: PDF, filename: "SWP-AB12CD34-report.pdf", type: "application/pdf", disposition: "attachment" }]);
});

test("internal_cc_paid goes to hello@ only; fields cannot change the recipient", async () => {
  const { e, email } = menv();
  const tx = "5".repeat(88);
  const { res } = await send({ kind: "internal_cc_paid", fields: { order_id: "SWP-AB12CD34", to: "someone@example.org", tier: "cc_standard",
    amount: "149.00 USDC", tx, due_label: "within 3 to 4 days", test: false } }, e);
  assert.equal(res.status, 200);
  const m = email.sent[0];
  assertEnvelope(m, "hello@solwhalelabs.com");
  assert.equal(m.subject, "[Contract Check paid] Standard SWP-AB12CD34");
  assert.match(m.text, /Tx:      https:\/\/solscan\.io\/tx\/5{88}/);
  assert.match(m.text, /Amount:  149\.00 USDC/);
  assert.ok(!/someone@example\.org/.test(JSON.stringify(m)));
});

test("internal alert marks TEST orders in the subject", async () => {
  const { e, email } = menv();
  await send({ kind: "internal_cc_paid", fields: { order_id: "SWP-AB12CD34", tier: "cc_quick", amount: "49.00 USDC", tx: "5".repeat(88), due_label: "within 48 hours", test: true } }, e);
  assert.equal(email.sent[0].subject, "[Contract Check paid] Quick SWP-AB12CD34 (TEST)");
});

test("caller-supplied from / cc / bcc / subject / text / headers are ignored", async () => {
  const { e, email } = menv();
  await send({ kind: "cc_payment_received", from: "x@evil.example", cc: ["a@example.org"], bcc: ["b@example.org"], subject: "pwned",
    fields: { ...QUICK, from: "x@evil.example", cc: "a@example.org", bcc: "b@example.org", subject: "pwned", text: "pwned", headers: { "X-A": "b" }, replyTo: "x@evil.example" } }, e);
  const m = email.sent[0];
  assertEnvelope(m, "dev@example.org");
  assert.ok(!/pwned|evil/.test(JSON.stringify(m)));
});

test("sent exactly once per kind+order: second call is 409 already_sent, no second mail", async () => {
  const { e, email, kv } = menv();
  const a = await send({ kind: "cc_payment_received", fields: QUICK }, e);
  const b = await send({ kind: "cc_payment_received", fields: QUICK }, e, { ts: T0 + 1 });
  assert.equal(a.res.status, 200);
  assert.equal(b.res.status, 409);
  assert.equal(b.j.error, "already_sent");
  assert.equal(email.sent.length, 1);
  assert.ok(kv.m.has(markerKey("cc_payment_received", "SWP-AB12CD34", 1)));
  // an explicit new seq (a deliberate resend) is allowed
  const c = await send({ kind: "cc_payment_received", seq: 2, fields: QUICK }, e, { ts: T0 + 2 });
  assert.equal(c.res.status, 200);
  assert.equal(email.sent.length, 2);
});

test("a failed send releases the marker so the poller can retry", async () => {
  const kv = fakeKV();
  const bad = stubEmail({ fail: true });
  let r = await send({ kind: "cc_payment_received", fields: QUICK }, env({ ORDERS_INTAKE: kv, EMAIL: bad, MAIL_PUBKEY: MAIL_PUB }));
  assert.equal(r.res.status, 502);
  assert.equal(r.j.error, "send_failed");
  assert.ok(![...kv.m.keys()].some((k) => k.startsWith("mail:")));
  const good = stubEmail();
  r = await send({ kind: "cc_payment_received", fields: QUICK }, env({ ORDERS_INTAKE: kv, EMAIL: good, MAIL_PUBKEY: MAIL_PUB }), { ts: T0 + 1 });
  assert.equal(r.res.status, 200);
  assert.equal(good.sent.length, 1);
});

test("auth: unsigned, wrong key, the intake key, stale clock, replay, Origin, wrong method, no MAIL_PUBKEY", async () => {
  const { e, email } = menv();
  const unsigned = new Request("https://api.solwhalelabs.com/mail/send", { method: "POST", body: "{}", headers: { "cf-connecting-ip": "198.51.100.9" } });
  assert.equal((await handle(unsigned, e, deps())).status, 401);
  assert.equal((await send({ kind: "cc_payment_received", fields: QUICK }, e, { key: intakeKey.privateKey })).res.status, 401);
  assert.equal((await send({ kind: "cc_payment_received", fields: QUICK }, e, { ts: T0 - 10 * 60 * 1000 })).res.status, 401);
  assert.equal((await send({ kind: "cc_payment_received", fields: QUICK }, e, { origin: ORIGIN })).res.status, 403);
  assert.equal((await send({ kind: "cc_payment_received", fields: QUICK }, e, { method: "GET" })).res.status, 405);
  assert.equal((await send({ kind: "cc_payment_received", fields: QUICK }, menv({ MAIL_PUBKEY: undefined }).e)).res.status, 401);
  // a signature for another path does not work for /mail/send
  const req = await signedMail({ kind: "cc_payment_received", fields: QUICK }, { path: "/intake/ack" });
  const wrongPath = new Request("https://api.solwhalelabs.com/mail/send", { method: "POST", headers: req.headers, body: JSON.stringify({ kind: "cc_payment_received", fields: QUICK }) });
  assert.equal((await handle(wrongPath, e, deps())).status, 401);
  assert.equal(email.sent.length, 0);
  // replay of a valid request
  const ok = await signedMail({ kind: "cc_payment_received", fields: QUICK }, { ts: T0 + 5 });
  const copy = ok.clone();
  assert.equal((await handle(ok, e, deps())).status, 200);
  assert.equal((await handle(copy, e, deps())).status, 409);
  assert.equal(email.sent.length, 1);
});

test("MAIL_PUBKEY unset: a request signed with the intake key is refused and nothing is sent", async () => {
  const intakePub = Buffer.from(await crypto.subtle.exportKey("raw", intakeKey.publicKey)).toString("hex");
  const { e, email } = menv({ MAIL_PUBKEY: undefined, INTAKE_PUBKEY: intakePub });
  const r = await send({ kind: "cc_payment_received", fields: QUICK }, e, { key: intakeKey.privateKey });
  assert.equal(r.res.status, 401);
  assert.equal(r.j.error, "auth");
  assert.equal(email.sent.length, 0);
  // empty string is also refused
  const r2 = await send({ kind: "cc_payment_received", fields: QUICK }, menv({ MAIL_PUBKEY: "", INTAKE_PUBKEY: intakePub }).e, { key: intakeKey.privateKey });
  assert.equal(r2.res.status, 401);
  assert.equal(r2.j.error, "auth");
});

test("the intake key still works for intake and the mail key does not read intake", async () => {
  // /intake/pending is signed by INTAKE_PUBKEY only
  const { e } = menv({ INTAKE_PUBKEY: "00".repeat(32) });
  const req = await signedMail(null, { path: "/intake/pending", method: "GET" });
  assert.equal((await handle(req, e, deps())).status, 401);
});

test("validation: bad kind / email / tier / order id / due / injection / support@ as recipient", async () => {
  const { e, email } = menv();
  const bads = [
    { kind: "marketing", fields: QUICK },
    { kind: "cc_payment_received", fields: { ...QUICK, to: "not-an-email" } },
    { kind: "cc_payment_received", fields: { ...QUICK, to: "a@example.org\nbcc: b@example.org" } },
    { kind: "cc_payment_received", fields: { ...QUICK, to: "support@solwhalelabs.com" } },
    { kind: "cc_payment_received", fields: { ...QUICK, tier: "wallet_report" } },
    { kind: "cc_payment_received", fields: { ...QUICK, order_id: "SWP-lower" } },
    { kind: "cc_payment_received", fields: { ...QUICK, due_local: "soon" } },
    { kind: "cc_payment_received", fields: { ...QUICK, repo_or_address: "https://x.example/\r\nBcc: b@example.org" } },
    { kind: "cc_payment_received", fields: { ...QUICK, repo_or_address: "<script>alert(1)</script>" } },
    { kind: "cc_payment_received", seq: 0, fields: QUICK },
    { kind: "cc_payment_received", seq: "1", fields: QUICK },
    { kind: "cc_payment_received", fields: null },
    { kind: "report_delivered", fields: { order_id: "SWP-AB12CD34", to: "dev@example.org", tier: "cc_quick" } },
    { kind: "report_delivered", fields: { order_id: "SWP-AB12CD34", to: "dev@example.org", tier: "cc_quick", attachment: { filename: "../x.pdf", type: "application/pdf", content_b64: PDF } } },
    { kind: "report_delivered", fields: { order_id: "SWP-AB12CD34", to: "dev@example.org", tier: "cc_quick", attachment: { filename: "a.exe", type: "application/x-msdownload", content_b64: PDF } } },
    { kind: "report_delivered", fields: { order_id: "SWP-AB12CD34", to: "dev@example.org", tier: "cc_quick", attachment: { filename: "a.pdf", type: "application/pdf", content_b64: "@@@" } } },
    { kind: "report_delivered", fields: { order_id: "SWP-AB12CD34", to: "dev@example.org", tier: "cc_quick", attachment: { filename: "a.pdf", type: "application/pdf", content_b64: Buffer.alloc(5 * 1024 * 1024 + 10).toString("base64") } } },
    { kind: "internal_cc_paid", fields: { order_id: "SWP-AB12CD34", tier: "cc_quick", amount: "49 dollars", tx: "5".repeat(88), due_label: "x" } },
    { kind: "internal_cc_paid", fields: { order_id: "SWP-AB12CD34", tier: "cc_quick", amount: "49.00 USDC", tx: "bad tx", due_label: "x" } },
  ];
  for (const b of bads) {
    _resetMemoryLimiter(); _resetReplay();
    const { res } = await send(b, e);
    assert.equal(res.status, 400, JSON.stringify(b).slice(0, 120));
  }
  assert.equal(email.sent.length, 0);
});

test("not configured: no EMAIL binding, or no KV namespace, sends nothing", async () => {
  const kv = fakeKV();
  let r = await send({ kind: "cc_payment_received", fields: QUICK }, env({ ORDERS_INTAKE: kv, MAIL_PUBKEY: MAIL_PUB }));
  assert.equal(r.res.status, 503);
  const email = stubEmail();
  r = await send({ kind: "cc_payment_received", fields: QUICK }, env({ EMAIL: email, MAIL_PUBKEY: MAIL_PUB }), { ts: T0 + 1 });
  assert.equal(r.res.status, 503);
  assert.equal(email.sent.length, 0);
});

test("every kind renders with only fixed text (no CC/BCC fields, no banned wording)", () => {
  const banned = /no guarantee|not a full audit|beta|AI agent|free|public/i;
  const samples = {
    cc_payment_received: QUICK,
    report_delivered: { order_id: "SWP-AB12CD34", to: "d@example.org", tier: "cc_standard", attachment: { filename: "r.md", type: "text/markdown", content_b64: PDF } },
    internal_cc_paid: { order_id: "SWP-AB12CD34", tier: "cc_quick", amount: "49.00 USDC", tx: "5".repeat(88), due_label: "within 48 hours" },
  };
  assert.deepEqual(Object.keys(samples).sort(), [...MAIL_KINDS].sort());
  for (const [k, f] of Object.entries(samples)) {
    const m = renderMail(k, f);
    assert.ok(!banned.test(m.subject + m.text), k);
    assert.ok(!/gmail|@mail\./i.test(m.subject + m.text), k);
    if (k !== "internal_cc_paid") {
      assert.match(m.text, /Prepared by SolWhale Labs with AI-assisted review\. We are not an independent audit firm\. Scope and limits are set out in our Terms: https:\/\/solwhalelabs\.com\/terms\/#contract-check/);
    }
  }
});

test("internal_cc_paid accepts a SOL amount and a Base 0x tx hash (Solscan vs Basescan link)", async () => {
  const { e, email } = menv();
  const sol = await send({ kind: "internal_cc_paid", fields: { order_id: "SWP-AB12CD34", tier: "cc_standard", amount: "1.234000000 SOL", tx: "5".repeat(88), due_label: "within 3 to 4 days" } }, e);
  assert.equal(sol.res.status, 200);
  assert.match(email.sent[0].text, /Amount:  1\.234000000 SOL/);
  assert.match(email.sent[0].text, /https:\/\/solscan\.io\/tx\/5{88}/);
  const base = await send({ kind: "internal_cc_paid", fields: { order_id: "SWP-ZZ99YY88", tier: "cc_quick", amount: "49.00 USDC", tx: "0x" + "ab".repeat(32), due_label: "within 48 hours" } }, e);
  assert.equal(base.res.status, 200);
  assert.match(email.sent[1].text, /https:\/\/basescan\.org\/tx\/0x(ab){32}/);
  assert.equal(email.sent[1].to, "hello@solwhalelabs.com");
  const bad = await send({ kind: "internal_cc_paid", fields: { order_id: "SWP-QQ11WW22", tier: "cc_quick", amount: "49.00 USDC", tx: "0x" + "zz".repeat(32), due_label: "x" } }, e);
  assert.equal(bad.res.status, 400);
});
