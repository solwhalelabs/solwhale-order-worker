// Writes the signed intake emails the poller's tests import (solwhale-watch-pay tests/fixtures/intake/).
// Uses a THROWAWAY Ed25519 key made for this run plus a fixed TEST-ONLY quote key (seed below);
// neither is ever used in production. Usage: node test/make-poller-fixtures.mjs <out-dir>
import { writeFileSync, mkdirSync } from "node:fs";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { handle, _resetMemoryLimiter } from "../src/handler.js";
import { b64url } from "../src/intake.js";
import { KEY, PUB_HEX, env, deps, post, priceFetch, T0 } from "./helpers.js";

const out = process.argv[2];
if (!out) throw new Error("usage: make-poller-fixtures.mjs <out-dir>");
mkdirSync(out, { recursive: true });
// TEST-ONLY quote seed (fixed so the poller test can re-create the same quote code).
const QUOTE_SEED = Buffer.from("11".repeat(32), "hex");
const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), QUOTE_SEED]);
const qPriv = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
const qPubHex = createPublicKey(qPriv).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
const qJwk = qPriv.export({ format: "jwk" });
const qKey = await crypto.subtle.importKey("jwk", qJwk, { name: "Ed25519" }, false, ["sign"]);

const WALLET = "DWo8SNtdBDuebAEeVDf7cWBQ6DUvoDbS7K4QTrQvYS1S";
const e = env({ QUOTE_PUBKEY: qPubHex });
async function run(name, path, body, sol = 200, later = 0) {
  _resetMemoryLimiter();
  const d = deps({ fetch: priceFetch(sol), now: () => T0 + later * 1000 });
  const res = await handle(post(path, body), e, d);
  const j = await res.json();
  if (res.status !== 200) throw new Error(name + ": " + JSON.stringify(j));
  if (name) writeFileSync(out + "/" + name + ".eml", d.sent[0].raw);
  return j;
}
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const cc = { repo_or_address: "https://github.com/example/vault", contact_email: "dev@example.org", accept_disclaimer: true,
  notes: "Commit " + COMMIT + ", Solidity, deadline Friday" };

const w = await run("order_usdc", "/order", { product: "wallet_report", currency: "USDC", target: WALLET, email: "buyer@example.org" });
const s = await run("order_sol", "/order", { product: "token_report", currency: "SOL", target: WALLET, email: "buyer@example.org" });
await run("txhint_sol", "/order/tx", { order_id: s.order_id, chain: "solana", tx_token: s.tx_token,
  tx: "5".repeat(87) + "1" });
await run("requote_sol", "/order/requote", { order_id: s.order_id, product: "token_report", usdc: "3.00", requote_token: s.requote_token }, 180, 1200);
await run("cc_quick_usdc", "/contract-check", { ...cc, tier: "quick", currency: "USDC" });
await run("cc_standard_sol", "/contract-check", { ...cc, tier: "standard", currency: "SOL", registry_opt_in: true,
  registry_opt_in_confirmation: "Project Example Vault, commit " + COMMIT + ": I agree to a public registry entry for this review." });
const c = await run("cc_custom_request", "/contract-check", { ...cc, tier: "custom", currency: "USDC" });
const nowS = Math.floor(T0 / 1000);
const payload = { o: c.order_id, u: "450.00", d: "5 days from the clock start", s: "Vault and router contracts, about 1,800 lines", i: nowS, x: nowS + 7 * 86400 };
const line = b64url(new TextEncoder().encode(JSON.stringify(payload)));
const sig = Buffer.from(await crypto.subtle.sign({ name: "Ed25519" }, qKey, new TextEncoder().encode("swl-quote-v1\n" + line))).toString("hex");
const code = "q1." + line + "." + sig;
await run("cc_custom_accept_usdc", "/contract-check/accept", { quote: code, accept_disclaimer: true, currency: "USDC" });
writeFileSync(out + "/pubkey.hex", PUB_HEX + "\n");
writeFileSync(out + "/meta.json", JSON.stringify({ t0: nowS, quote_seed_hex: QUOTE_SEED.toString("hex"), quote_pubkey_hex: qPubHex,
  quote_code: code, quote_payload: payload, order_sol: s.order_id, cc_custom: c.order_id }, null, 2) + "\n");
console.log("wrote fixtures to", out);
