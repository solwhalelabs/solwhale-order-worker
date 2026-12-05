// Authenticated pull intake for the box (Part B). Every order block the Worker emails is also written
// to the ORDERS_INTAKE Workers KV namespace under pending:<order_id>. The box puller reads them with
// GET /intake/pending and removes them with POST /intake/ack once the poller has imported them.
//
// Auth: an Ed25519 signature by a key held only on the box. The Worker has only the PUBLIC key
// (INTAKE_PUBKEY, 64 hex chars). Signed text, UTF-8:
//     METHOD "|" PATH "|" TIMESTAMP_MS "|" hex(sha256(body))
// Headers: x-swl-timestamp (unix ms), x-swl-signature (128 hex). The timestamp must be within 120 s
// of the Worker clock. Ed25519 is deterministic, so a signature is unique per (method, path, ms,
// body); sha256 of the signed text is the replay nonce: a seen nonce is refused for 5 minutes (per-isolate
// memory, claimed before any await, plus a KV marker). These routes never send CORS headers and refuse any request with an
// Origin header, so a browser page cannot call them.

export const INTAKE_PREFIX = "pending:";
export const INTAKE_TTL_SECONDS = 48 * 3600;
export const AUTH_WINDOW_MS = 120 * 1000;
export const REPLAY_TTL_SECONDS = 300;
export const MAX_PENDING = 50;
const KEY_RE = /^pending:SWP-[A-Z0-9]{8}(:[a-z0-9]{1,24})?$/;
const ID_RE = /^SWP-[A-Z0-9]{8}$/;

const enc = new TextEncoder();
const hex = (u8) => [...new Uint8Array(u8)].map((b) => b.toString(16).padStart(2, "0")).join("");
const unhex = (s) => Uint8Array.from(s.match(/../g).map((h) => parseInt(h, 16)));

// Accepts raw bytes (the request body as received) or a string.
export async function sha256Hex(data) {
  const bytes = typeof data === "string" ? enc.encode(data) : data;
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}
export function signedText(method, path, ts, bodyHash) { return method + "|" + path + "|" + ts + "|" + bodyHash; }

// Store the exact signed text for the box. Never throws: the intake email is still the fallback.
export async function putPending(env, orderId, block, suffix) {
  if (!env.ORDERS_INTAKE || typeof env.ORDERS_INTAKE.put !== "function") return false;
  const key = INTAKE_PREFIX + orderId + (suffix ? ":" + suffix : "");
  try {
    await env.ORDERS_INTAKE.put(key, block, { expirationTtl: INTAKE_TTL_SECONDS, metadata: { order_id: orderId } });
    return true;
  } catch {
    console.warn("intake_kv_put_failed order=" + orderId);
    return false;
  }
}

const seen = new Map();   // signature -> expiry ms (per isolate)
export function _resetReplay() { seen.clear(); }

export class AuthError extends Error { constructor(status, code) { super(code); this.status = status; this.code = code; } }

// Every auth failure (setup, header shape, clock, signature) is the same 401 "auth"; only a replay is 409.
// `pubkeyHex` is required: intake routes pass env.INTAKE_PUBKEY, /mail/send passes env.MAIL_PUBKEY || "".
// There is no fallback to INTAKE_PUBKEY, so a missing MAIL_PUBKEY cannot be used to send mail with the intake key.
export async function verifyIntakeAuth(request, path, bodyBytes, env, nowMs, pubkeyHex) {
  if (!/^[0-9a-f]{64}$/.test(String(pubkeyHex || "").trim().toLowerCase())) throw new AuthError(401, "auth");
  const ts = request.headers.get("x-swl-timestamp") || "";
  const sig = (request.headers.get("x-swl-signature") || "").toLowerCase();
  if (!/^\d{13}$/.test(ts) || !/^[0-9a-f]{128}$/.test(sig)) throw new AuthError(401, "auth");
  if (Math.abs(nowMs - Number(ts)) > AUTH_WINDOW_MS) throw new AuthError(401, "auth");
  const key = await crypto.subtle.importKey("raw", unhex(String(pubkeyHex).trim().toLowerCase()), { name: "Ed25519" }, false, ["verify"]);
  const msg = signedText(request.method, path, ts, await sha256Hex(bodyBytes));
  const ok = await crypto.subtle.verify({ name: "Ed25519" }, key, unhex(sig), enc.encode(msg));
  if (!ok) throw new AuthError(401, "auth");
  // Replay: one nonce per signed message. It is claimed in memory synchronously, before any await,
  // so concurrent copies in this isolate see it at once; the KV marker covers other isolates.
  const nonce = await sha256Hex(msg);
  for (const [k, exp] of seen) if (exp < nowMs) seen.delete(k);
  if (seen.has(nonce)) throw new AuthError(409, "replay");
  if (seen.size > 5000) seen.clear();
  seen.set(nonce, nowMs + REPLAY_TTL_SECONDS * 1000);
  if (env.ORDERS_INTAKE) {
    const marker = "nonce:" + nonce;
    let hit = null;
    try { hit = await env.ORDERS_INTAKE.get(marker); } catch { hit = null; }
    if (hit) throw new AuthError(409, "replay");
    try { await env.ORDERS_INTAKE.put(marker, "1", { expirationTtl: REPLAY_TTL_SECONDS }); } catch { /* memory still applies */ }
  }
}

export async function listPending(env) {
  const out = [];
  const l = await env.ORDERS_INTAKE.list({ prefix: INTAKE_PREFIX, limit: MAX_PENDING });
  for (const k of l.keys) {
    if (!KEY_RE.test(k.name)) continue;
    const block = await env.ORDERS_INTAKE.get(k.name);
    if (block === null) continue;
    const id = (k.metadata && k.metadata.order_id) || k.name.slice(INTAKE_PREFIX.length, INTAKE_PREFIX.length + 12);
    out.push({ order_id: id, key: k.name, block });
  }
  return { entries: out, more: l.list_complete === false };
}

// body: {order_ids: ["SWP-..."]} deletes pending:<id>; optional {keys: ["pending:SWP-...:x"]} for
// a second block of the same order (Custom acceptance). Unknown keys are ignored (idempotent).
export async function ack(env, body) {
  const ids = body.order_ids === undefined ? [] : body.order_ids;
  const keys = body.keys === undefined ? [] : body.keys;
  if (!Array.isArray(ids) || !Array.isArray(keys) || ids.length + keys.length === 0 || ids.length + keys.length > MAX_PENDING) return null;
  const names = [];
  for (const id of ids) { if (typeof id !== "string" || !ID_RE.test(id)) return null; names.push(INTAKE_PREFIX + id); }
  for (const k of keys) { if (typeof k !== "string" || !KEY_RE.test(k)) return null; names.push(k); }
  for (const n of new Set(names)) await env.ORDERS_INTAKE.delete(n);
  return [...new Set(names)];
}
