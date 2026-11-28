// base58 and ed25519 on-curve helpers. Hand-written, no dependencies.
const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const AMAP = Object.fromEntries([...ALPHA].map((c, i) => [c, i]));

export function b58encode(bytes) {
  const digits = [];
  for (const byte of bytes) {
    let carry = byte;
    for (let j = 0; j < digits.length; j++) { carry += digits[j] << 8; digits[j] = carry % 58; carry = (carry / 58) | 0; }
    while (carry) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  let out = "";
  for (let k = 0; k < bytes.length && bytes[k] === 0; k++) out += "1";
  for (let q = digits.length - 1; q >= 0; q--) out += ALPHA[digits[q]];
  return out;
}

export function b58decode(str) {
  if (typeof str !== "string" || !str.length) throw new Error("empty base58 string");
  const bytes = [];
  for (const ch of str) {
    let carry = AMAP[ch];
    if (carry === undefined) throw new Error("invalid base58 character");
    for (let j = 0; j < bytes.length; j++) { carry += bytes[j] * 58; bytes[j] = carry & 0xff; carry >>= 8; }
    while (carry) { bytes.push(carry & 0xff); carry >>= 8; }
  }
  for (let k = 0; k < str.length && str[k] === "1"; k++) bytes.push(0);
  return Uint8Array.from(bytes.reverse());
}

// A Solana address: base58 that decodes to exactly 32 bytes.
export function isSolanaAddress(s) {
  if (typeof s !== "string" || s.length < 32 || s.length > 44) return false;
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(s)) return false;
  try { return b58decode(s).length === 32; } catch { return false; }
}

const P = (1n << 255n) - 19n;
const mod = (a) => { const r = a % P; return r >= 0n ? r : r + P; };
function pow(b, e) { let r = 1n; b = mod(b); while (e > 0n) { if (e & 1n) r = mod(r * b); b = mod(b * b); e >>= 1n; } return r; }
const D = mod(-121665n * pow(121666n, P - 2n));
const SQRT_M1 = pow(2n, (P - 1n) / 4n);

export function isOnCurve(bytes) {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
  const sign = (bytes[31] & 0x80) !== 0;
  if (y >= P) return false;
  const y2 = mod(y * y), u = mod(y2 - 1n), v = mod(D * y2 + 1n);
  const v3 = mod(v * v * v), v7 = mod(v3 * v3 * v);
  let x = mod(u * v3 * pow(mod(u * v7), (P - 5n) / 8n));
  const vx2 = mod(v * x * x);
  if (vx2 === u) { /* ok */ } else if (vx2 === mod(-u)) { x = mod(x * SQRT_M1); } else return false;
  if (x === 0n && sign) return false;
  return true;
}

// A random on-curve public key used only as a Solana Pay reference. No private key exists.
export function randomReference(randomBytes) {
  for (let i = 0; i < 256; i++) {
    const raw = randomBytes(32);
    if (isOnCurve(raw)) return b58encode(raw);
  }
  throw new Error("could not make a reference");
}
