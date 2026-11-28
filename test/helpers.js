import { handle } from "../src/handler.js";

// A throwaway Ed25519 key made fresh for each test run (never written to disk).
const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
export const KEY = JSON.stringify(await crypto.subtle.exportKey("jwk", kp.privateKey));
export const PUB_HEX = Buffer.from(await crypto.subtle.exportKey("raw", kp.publicKey)).toString("hex");
export async function verifySig(text, sigHex) {
  return crypto.subtle.verify({ name: "Ed25519" }, kp.publicKey, Buffer.from(sigHex, "hex"), new TextEncoder().encode(text));
}
export const ORIGIN = "https://solwhalelabs.com";
export const T0 = 1800000000000;

let seed = 1;
export function prng(n) {   // deterministic bytes for tests
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) { seed = (seed * 1103515245 + 12345) >>> 0; out[i] = seed >>> 16 & 0xff; }
  return out;
}

export function env(over = {}) {
  return { ORDER_SIGNING_JWK: KEY, INTAKE_FROM: "orders@solwhalelabs.com", INTAKE_TO: "intake@example.invalid", ...over };
}

export function priceFetch(solUsd = 200, extra) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init });
    if (extra) { const r = await extra(url, init); if (r) return r; }
    const sol = 1000, usdc = sol * solUsd;
    const acct = (ui) => ({ data: { parsed: { info: { tokenAmount: { uiAmountString: String(ui), amount: "0" } } } } });
    return new Response(JSON.stringify({ result: { value: [acct(sol), acct(usdc)] } }), { status: 200 });
  };
  f.calls = calls;
  return f;
}

export function deps(over = {}) {
  const sent = [];
  return {
    sent,
    now: () => T0,
    randomBytes: prng,
    fetch: priceFetch(),
    sendIntake: async (m) => { sent.push(m); },
    ...over,
  };
}

export function post(path, body, { origin = ORIGIN, ip = "203.0.113.7", ct = "application/json" } = {}) {
  const h = { "content-type": ct, "cf-connecting-ip": ip };
  if (origin) h.origin = origin;
  return new Request("https://api.solwhalelabs.com" + path, { method: "POST", headers: h,
    body: typeof body === "string" ? body : JSON.stringify(body) });
}

export async function call(req, e = env(), d = deps()) {
  const res = await handle(req, e, d);
  const text = await res.text();
  let j = null; try { j = JSON.parse(text); } catch { /* empty */ }
  return { res, j, d };
}
