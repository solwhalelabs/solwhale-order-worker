// Signed order block for the private intake email, and the raw MIME message around it.
// The poller (solwhale_pay intake) re-computes the HMAC over the same canonical text.

export const BLOCK_BEGIN = "-----BEGIN SWL ORDER v1-----";
export const BLOCK_END = "-----END SWL ORDER v1-----";
export const FIELDS = ["order_id", "chain", "product", "currency", "amount", "amount_atomic", "token", "recipient",
  "reference", "memo", "target", "email", "payer", "created_at", "expires_at", "quote_usd", "quote_expires_at"];

const enc = new TextEncoder();
const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, "0")).join("");

// Ed25519 signing key, held only as a Worker secret (ORDER_SIGNING_JWK, a private JWK made by
// scripts/make-signing-key.mjs). The poller verifies with the PUBLIC key, so no shared secret
// ever has to be copied to the box.
const keyCache = new Map();
export async function importSigningKey(jwkText) {
  if (typeof jwkText !== "string" || jwkText.length < 40) throw new Error("signing key missing");
  if (keyCache.has(jwkText)) return keyCache.get(jwkText);
  const jwk = JSON.parse(jwkText);
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.d !== "string") throw new Error("signing key is not an Ed25519 private JWK");
  const key = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", d: jwk.d, x: jwk.x }, { name: "Ed25519" }, false, ["sign"]);
  keyCache.set(jwkText, key);
  return key;
}

export async function signHex(jwkText, text) {
  const key = await importSigningKey(jwkText);
  return hex(new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, enc.encode(text))));
}

export function canonical(fields) {
  return FIELDS.map((k) => {
    const v = fields[k] === null || fields[k] === undefined || fields[k] === "" ? "-" : String(fields[k]);
    if (/[\r\n]/.test(v)) throw new Error("field contains a newline");
    return k + ": " + v;
  }).join("\n");
}

export async function signedBlock(fields, jwkText) {
  const body = canonical(fields);
  const sig = await signHex(jwkText, "swl-order-v1\n" + body);
  return BLOCK_BEGIN + "\n" + body + "\n" + BLOCK_END + "\nsig: " + sig;
}

export async function txHintBlock(orderId, chain, tx, jwkText) {
  const body = "order_id: " + orderId + "\nchain: " + chain + "\ntx: " + tx;
  const sig = await signHex(jwkText, "swl-txhint-v1\n" + body);
  return "-----BEGIN SWL TXHINT v1-----\n" + body + "\n-----END SWL TXHINT v1-----\nsig: " + sig;
}

// Stateless token that lets the buyer's browser attach its own tx ID to its own order.
// Ed25519 signatures are deterministic, so the same order ID always gives the same token.
export async function txToken(orderId, jwkText) {
  return (await signHex(jwkText, "swl-txtoken-v1\n" + orderId)).slice(0, 32);
}

// Short non-secret tag for Message-ID uniqueness.
export async function tag(jwkText, text) {
  return (await signHex(jwkText, "swl-mid-v1\n" + text)).slice(0, 16);
}

function rfc2822(d) {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const mons = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const p = (n) => String(n).padStart(2, "0");
  return days[d.getUTCDay()] + ", " + p(d.getUTCDate()) + " " + mons[d.getUTCMonth()] + " " + d.getUTCFullYear() +
    " " + p(d.getUTCHours()) + ":" + p(d.getUTCMinutes()) + ":" + p(d.getUTCSeconds()) + " +0000";
}

// text/plain UTF-8 message, body base64-encoded (form notes may hold any characters).
// Every header value is validated printable ASCII without CR/LF.
export function mime({ from, to, subject, text, messageId, date }) {
  for (const v of [from, to, subject, messageId]) {
    if (typeof v !== "string" || /[\r\n]/.test(v) || /[^\x20-\x7e]/.test(v)) throw new Error("bad header value");
  }
  const headers = [
    "From: SolWhale orders <" + from + ">",
    "To: <" + to + ">",
    "Subject: " + subject,
    "Message-ID: " + messageId,
    "Date: " + rfc2822(date),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
  ];
  const bytes = enc.encode(text.replace(/\r?\n/g, "\r\n"));
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const b64 = btoa(bin).replace(/.{1,76}/g, (m) => m + "\r\n");
  return headers.join("\r\n") + "\r\n\r\n" + b64;
}

// Decodes a message made by mime() (tests and local tooling).
export function decodeMime(raw) {
  const i = raw.indexOf("\r\n\r\n");
  const bin = atob(raw.slice(i + 4).replace(/\s+/g, ""));
  return { headers: raw.slice(0, i), text: new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))) };
}

// Contract Check request details: one base64url JSON line, signed like the order block.
export async function ccRequestBlock(obj, jwkText) {
  const line = b64url(enc.encode(JSON.stringify(obj)));
  const sig = await signHex(jwkText, "swl-ccreq-v1\n" + line);
  return "-----BEGIN SWL CCREQ v1-----\n" + line + "\n-----END SWL CCREQ v1-----\nsig: " + sig;
}

export function b64url(u8) {
  let bin = "";
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function unb64url(s) {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - s.length % 4) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
