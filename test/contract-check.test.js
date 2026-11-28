import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { _resetMemoryLimiter, validateCcRequest, validRepoOrAddress, HttpError } from "../src/handler.js";
import { CC_TIERS, CC_REFUND_TERMS, CC_DISCLAIMER, SALES_SOL } from "../src/config.js";
import { decodeMime, b64url } from "../src/intake.js";
import { env, deps, post, call, priceFetch, verifySig, T0 } from "./helpers.js";

beforeEach(() => _resetMemoryLimiter());
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const base = () => ({ repo_or_address: "https://github.com/example/vault", tier: "quick", contact_email: "dev@example.org",
  accept_disclaimer: true, currency: "USDC" });
const textOf = (raw) => decodeMime(raw).text;
function ccBlock(text) {
  const m = /-----BEGIN SWL CCREQ v1-----\r\n([A-Za-z0-9_-]+)\r\n-----END SWL CCREQ v1-----\r\nsig: ([0-9a-f]{128})/.exec(text);
  assert.ok(m, "CCREQ block");
  return { line: m[1], sig: m[2], obj: JSON.parse(Buffer.from(m[1], "base64url").toString("utf8")) };
}

test("policy: Contract Check terms, never the Watch refund text", () => {
  assert.equal(CC_DISCLAIMER, "Quick security review; not a full audit; no guarantee that the code is safe.");
  const all = CC_REFUND_TERMS.join(" ");
  for (const line of ["Full refund if we decline, or if you cancel before we start.",
    "Full refund if delivery is more than 2 days late, including after a late delivery.",
    "No refund once the report is delivered on time.",
    "Overpayments: the excess is refunded on request, otherwise credited toward a later review.",
    "One free re-check of the listed findings if a fix commit arrives within 14 days of delivery.",
    "Questions or refunds: support@solwhalelabs.com."]) assert.ok(CC_REFUND_TERMS.includes(line), line);
  assert.ok(!/no cash refunds/i.test(all)); assert.ok(!/overpayments are credited/i.test(all));
  assert.deepEqual(Object.fromEntries(Object.entries(CC_TIERS).map(([k, v]) => [k, v.usdc])), { quick: "49.00", standard: "149.00", custom: "299.00" });
});

test("repo_or_address accepts https URL, EVM and Solana addresses only", () => {
  for (const ok of ["https://github.com/a/b", "https://gitlab.com/a/b/-/tree/" + COMMIT, "0x" + "a".repeat(40), SALES_SOL])
    assert.ok(validRepoOrAddress(ok), ok);
  for (const bad of ["http://github.com/a/b", "github.com/a/b", "0x" + "a".repeat(39), "https://", "https://user:pw@github.com/x",
    "https://github.com/a b", "javascript:alert(1)", "https://x." + "a".repeat(2050) + ".com", ""])
    assert.ok(!validRepoOrAddress(bad), bad);
});

test("field validation, server-side", () => {
  const bad = [
    [{ tier: "premium" }, "tier"], [{ contact_email: "nope" }, "contact_email"],
    [{ contact_email: "a@" + "b".repeat(250) + ".com" }, "contact_email"],
    [{ telegram_handle: "bad handle!" }, "telegram_handle"], [{ telegram_handle: "@" + "a".repeat(64) }, "telegram_handle"],
    [{ notes: "x".repeat(4001) }, "notes"], [{ accept_disclaimer: false }, "accept_disclaimer"],
    [{ accept_disclaimer: "true" }, "accept_disclaimer"], [{ registry_opt_in: "yes" }, "registry_opt_in"],
    [{ repo_or_address: "ftp://x.org/a" }, "repo_or_address"],
  ];
  for (const [over, field] of bad) {
    assert.throws(() => validateCcRequest({ ...base(), ...over }), (e) => e instanceof HttpError && e.code === field, field);
  }
  const ok = validateCcRequest({ ...base(), telegram_handle: "@good_handle", notes: "Commit " + COMMIT + ", Solidity, deadline Friday ✓" });
  assert.equal(ok.telegram_handle, "@good_handle"); assert.equal(ok.registry_opt_in, false);
  assert.equal(validateCcRequest({ ...base(), telegram_handle: "nohat" }).telegram_handle, "nohat");
});

test("registry confirmation: required and checked when ticked; ignored when unticked", () => {
  const ticked = { ...base(), registry_opt_in: true };
  for (const conf of [undefined, "", "   ", "yes", "I agree to a public registry entry.", "Project Vault at " + COMMIT + " is fine.",
    "x".repeat(2001)])
    assert.throws(() => validateCcRequest({ ...ticked, registry_opt_in_confirmation: conf }),
      (e) => e.code === "registry_opt_in_confirmation", String(conf).slice(0, 20));
  const good = "Project Example Vault, commit " + COMMIT + ": I agree to a public registry entry for this review.";
  const r = validateCcRequest({ ...ticked, registry_opt_in_confirmation: good });
  assert.equal(r.registry_opt_in, true); assert.equal(r.registry_opt_in_confirmation, good);
  const byRepo = validateCcRequest({ ...ticked, registry_opt_in_confirmation: "Example Vault https://github.com/example/vault — agree to a public registry listing." });
  assert.ok(byRepo.registry_opt_in);
  const un = validateCcRequest({ ...base(), registry_opt_in: false, registry_opt_in_confirmation: "stray text" });
  assert.equal(un.registry_opt_in, false); assert.equal(un.registry_opt_in_confirmation, null);
});

test("Quick: locked 49 USDC order, 24h session, private details only in the intake mail", async () => {
  const { res, j, d } = await call(post("/contract-check", { ...base(), amount: "0.01", registry_opt_in: false }));
  assert.equal(res.status, 200, JSON.stringify(j));
  assert.equal(j.amount, "49"); assert.equal(j.product.id, "cc_quick"); assert.equal(j.recipient, SALES_SOL);
  assert.equal(j.expires_at - j.created_at, 86400); assert.equal(j.memo, j.order_id);
  assert.deepEqual(j.refund_terms, [...CC_REFUND_TERMS]);
  assert.ok(!JSON.stringify(j).includes("dev@example.org"));
  const text = textOf(d.sent[0].raw);
  assert.ok(text.includes("product: cc_quick")); assert.ok(text.includes("email: dev@example.org"));
  const b = ccBlock(text);
  assert.ok(await verifySig("swl-ccreq-v1\n" + b.line, b.sig));
  assert.equal(b.obj.state, "payment_pending"); assert.equal(b.obj.order_id, j.order_id);
  assert.equal(b.obj.repo_or_address, "https://github.com/example/vault");
});

test("Standard in SOL: 15-minute quote inside a 24h session", async () => {
  const d = deps({ fetch: priceFetch(200) });
  const { res, j } = await call(post("/contract-check", { ...base(), tier: "standard", currency: "SOL" }), env(), d);
  assert.equal(res.status, 200);
  assert.equal(j.amount, "0.745"); assert.equal(j.quote.expires_at - j.created_at, 900); assert.equal(j.expires_at - j.created_at, 86400);
});

test("Custom: request only (state submitted), no payment details", async () => {
  const { res, j, d } = await call(post("/contract-check", { ...base(), tier: "custom", notes: "Big protocol — 4 modules" }));
  assert.equal(res.status, 200); assert.equal(j.state, "submitted");
  assert.equal(j.recipient, undefined); assert.equal(j.amount, undefined);
  const text = textOf(d.sent[0].raw);
  assert.ok(!text.includes("-----BEGIN SWL ORDER"));
  assert.equal(ccBlock(text).obj.notes, "Big protocol — 4 modules");
});

test("Ticked registry box without confirmation is refused by the Worker", async () => {
  const { res, j, d } = await call(post("/contract-check", { ...base(), registry_opt_in: true }));
  assert.equal(res.status, 400); assert.equal(j.error, "registry_opt_in_confirmation"); assert.equal(d.sent.length, 0);
});

async function quoteKey() {
  const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const pub = Buffer.from(await crypto.subtle.exportKey("raw", kp.publicKey)).toString("hex");
  const make = async (q) => {
    const line = b64url(new TextEncoder().encode(JSON.stringify(q)));
    const sig = Buffer.from(await crypto.subtle.sign({ name: "Ed25519" }, kp.privateKey, new TextEncoder().encode("swl-quote-v1\n" + line))).toString("hex");
    return "q1." + line + "." + sig;
  };
  return { pub, make };
}

test("Custom quote acceptance: signed code maps to a fixed amount", async () => {
  const { pub, make } = await quoteKey();
  const nowS = T0 / 1000;
  const q = { o: "SWP-ABCDEFGH", u: "450.00", d: "5 days", s: "Vault and router", i: nowS - 60, x: nowS - 60 + 7 * 86400 };
  const e = env({ QUOTE_PUBKEY: pub });
  const { res, j, d } = await call(post("/contract-check/accept", { quote: await make(q), currency: "USDC", accept_disclaimer: true, amount: "1" }), e);
  assert.equal(res.status, 200, JSON.stringify(j));
  assert.equal(j.order_id, "SWP-ABCDEFGH"); assert.equal(j.amount, "450"); assert.equal(j.product.id, "cc_custom");
  assert.ok(textOf(d.sent[0].raw).includes("product: cc_custom"));
  // tampered amount, expired, over the ceiling, other key, no disclaimer
  const good = await make(q);
  const tampered = "q1." + b64url(new TextEncoder().encode(JSON.stringify({ ...q, u: "1.00" }))) + "." + good.split(".")[2];
  for (const [code, status] of [[tampered, 400], [await make({ ...q, x: nowS - 1, i: nowS - 100 }), 410],
    [await make({ ...q, u: "9000.00" }), 400], [await make({ ...q, u: "100.00" }), 400], [await make({ ...q, x: q.i + 30 * 86400 }), 400]]) {
    _resetMemoryLimiter();
    const r = await call(post("/contract-check/accept", { quote: code, currency: "USDC", accept_disclaimer: true }), e);
    assert.equal(r.res.status, status); assert.equal(r.d.sent.length, 0);
  }
  const other = await quoteKey();
  let r = await call(post("/contract-check/accept", { quote: await other.make(q), currency: "USDC", accept_disclaimer: true }), e);
  assert.equal(r.res.status, 400);
  r = await call(post("/contract-check/accept", { quote: good, currency: "USDC" }), e);
  assert.equal(r.res.status, 400); assert.equal(r.j.error, "accept_disclaimer");
});

test("SOL re-quote keeps the order ID and needs the requote token", async () => {
  const first = await call(post("/contract-check", { ...base(), currency: "SOL" }), env(), deps({ fetch: priceFetch(200) }));
  const body = { order_id: first.j.order_id, product: "cc_quick", usdc: "49.00", requote_token: first.j.requote_token };
  const r = await call(post("/order/requote", body), env(), deps({ fetch: priceFetch(250) }));
  assert.equal(r.res.status, 200); assert.equal(r.j.order_id, first.j.order_id); assert.notEqual(r.j.reference, first.j.reference);
  assert.equal(r.j.amount, "0.196");
  for (const bad of [{ ...body, usdc: "1.00" }, { ...body, requote_token: "0".repeat(32) }, { ...body, product: "cc_standard" }]) {
    const x = await call(post("/order/requote", bad), env(), deps({ fetch: priceFetch(250) }));
    assert.ok(x.res.status === 400 || x.res.status === 403, JSON.stringify(bad));
  }
});
