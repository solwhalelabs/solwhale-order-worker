# solwhale-order-worker

Cloudflare Worker behind the SolWhale online checkout (`https://api.solwhalelabs.com`).

* `POST /order` - Watch products. Checks the product against the locked price list
  (`src/config.js`: wallet_report 5, token_report 3, bundle_5 12, alerts_30d 9 USDC) and the
  target address, makes the order ID and Solana Pay reference, and returns amount, recipient
  (the Sales account), reference and memo (= order ID). The browser never sets an amount.
* `POST /contract-check` - Request a Contract Check (Quick 49, Standard 149 USDC; Custom by quote).
  All form fields are validated here; the registry confirmation is required only when the
  opt-in is ticked.
* `POST /contract-check/accept` - accept a signed Custom quote code; the price comes from the code.
* `POST /order/requote` - fresh 15-minute SOL quote for the same order.
* `POST /order/tx` - the buyer's browser reports its transaction (a pointer only).
* `POST /rpc/scan` - Dust Sweeper full scan and Token Check's Top holders (`src/scan-proxy.js`). A read-only Solana
  RPC proxy that forwards only `getTokenAccountsByOwner` (programId Token or Token-2022, no other filter),
  `getMultipleAccounts` (1 to 100 addresses, `jsonParsed` or `base64`) and `getTokenLargestAccounts` (one mint,
  optional `commitment`) to Helius mainnet with the server-side `HELIUS_API_KEY` secret. Origins:
  solwhalelabs.com, www.solwhalelabs.com, swl-preview.pages.dev and its single-label branch/deployment previews
  (`https://<label>.swl-preview.pages.dev`); 403 otherwise, preflight included. 30 requests
  per minute per IP (the `SCAN_LIMITER` binding is required: without it, or if it errors, the route answers 503 and
  forwards nothing; plus a per-isolate counter, `SCAN_RATE_MAX` overrides), body
  at most 8 KB, no batches, 10 s upstream timeout. The key, the upstream URL and the wallet address never appear in a
  response or a log line, and nothing is stored. Without the secret the route answers 503 and the sweeper uses its
  quick scan.
* `POST /mail/send` - box-only. Sends one fixed-template mail (Contract Check payment confirmation,
  report delivery, or an internal paid alert) From and Reply-To `support@solwhalelabs.com` through
  the `EMAIL` binding. Ed25519-signed with `MAIL_PUBKEY` (a separate key from intake); no CORS;
  refused when an `Origin` header is present; refused with 401 when `MAIL_PUBKEY` is unset (no
  fallback to `INTAKE_PUBKEY`). There is no free-text mail API.

Every order is emailed (Ed25519-signed, base64 UTF-8) to one verified inbox before the response
is returned; if that email fails the customer gets an error and no payment request. The delivery
email never goes on-chain. CORS allows `https://solwhalelabs.com` only. A rate limit and a Turnstile check (enforced when `TURNSTILE_SECRET` is set; see SETUP.md) are built in, and Base USDC orders are available behind `EVM_ENABLED` (see SETUP.md). The poller (`solwhale-watch-pay`, `import-order`) verifies the
signature with the public key and re-checks every field against its own config.

    npm test                 # node --test test/*.test.js
    npx wrangler dev         # local; put a throwaway ORDER_SIGNING_JWK in .dev.vars (git-ignored)

Setup: see SETUP.md. No secrets live in this repo.
