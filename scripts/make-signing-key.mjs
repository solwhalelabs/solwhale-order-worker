#!/usr/bin/env node
// Makes the Ed25519 key pair for signing order intake emails. Run this on the machine you deploy
// from (Node 20+). It writes the PRIVATE key to signing-key.private.jwk (mode 600, gitignored) and
// prints the PUBLIC key in hex. Then:
//   npx wrangler secret put ORDER_SIGNING_JWK < signing-key.private.jwk
//   rm signing-key.private.jwk
// Give only the printed public key to the poller operator (it is not secret).
import { writeFileSync, existsSync } from "node:fs";

const out = "signing-key.private.jwk";
if (existsSync(out)) { console.error(out + " already exists; move it away first."); process.exit(1); }
const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
writeFileSync(out, JSON.stringify(jwk), { mode: 0o600 });
const pub = Buffer.from(await crypto.subtle.exportKey("raw", kp.publicKey)).toString("hex");
console.log("Private key written to " + out + " (do not share or commit it).");
console.log("Public key (give this to the poller operator as SWP_ORDER_PUBKEY):");
console.log(pub);
