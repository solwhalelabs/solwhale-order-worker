# Launch deploy: scan proxy + request route + product names (one deploy)

For the CEO. Nobody else deploys. Gate: Safety PASS on these exact commits, then the CEO's go.
No secret values appear in this file. Every address below is a placeholder. `wrangler.toml` is local and untracked
(see `.gitignore`); edit your own copy only.

## What goes live

Branch `request-route`. It is linear on the last deployed commit `7637f73` (branch `intake-kv`):

| Commit | What |
|---|---|
| fdd88c7, 25b8420, 9b6ce35 | `POST /rpc/scan`: read-only Helius proxy. SCAN_LIMITER is required and fails closed. Adds getTokenLargestAccounts. |
| 357d1fc | `POST /request`: tool requests are emailed to `REQUEST_TO` only. It answers 503 until `REQUEST_TO` is set. |
| 23a351d | Contract Check refund terms, copy only |
| b0aecc5 | Product display names "Wallet report" / "Token report", including the Solana Pay wallet message. Copy only. |
| (this file) | Launch steps |

Deploy the head of `request-route`, so the proxy and the request route go out together.
No order route changes behaviour. Prices, addresses, limits, the signing key and the poller are untouched.

## 0. Before you start

    git checkout request-route && git log --oneline -1    # must be the commit Safety passed
    npm install
    npm test                                              # all tests pass, 0 fail
    npx wrangler whoami                                   # the SolWhale Cloudflare account
    npx wrangler deployments list                         # note the current version ID (the 7637f73 deploy) for rollback

Keep every existing `wrangler.toml` entry as it is. That covers `[vars]` (INTAKE_FROM, INTAKE_TO, ALLOWED_ORIGIN,
SOLANA_RPC_URL, QUOTE_PUBKEY), the `ORDERS_INTAKE` KV binding, the `ORDER_EMAIL` send_email binding and the
`ORDER_LIMITER` rate limit. Leave the secrets ORDER_SIGNING_JWK and TURNSTILE_SECRET untouched.

## D1: logging (check before every deploy)

Nothing a customer sends may be stored in logs. The code logs only status or reason codes, never a body, an
address, an email, a key or an upstream URL. Keep it that way in Cloudflare too:

* **No Logpush.** `wrangler.toml` has no `logpush = true`, and Dashboard -> **Analytics & Logs** -> **Logpush** has no
  job for Workers Trace Events covering `solwhale-order-worker`.
* **No tail Worker.** `wrangler.toml` has no `tail_consumers` entry, and no other Worker is attached as a tail.
  Don't leave a `wrangler tail` session running after the smoke tests.
* **No request or response body logging.** Don't add `console.log` of a request, body, headers or response, and
  don't turn on Workers Logs or persistent `[observability]` logs for this Worker. Dashboard -> Workers ->
  solwhale-order-worker -> Settings -> **Observability**: Workers Logs off.
* Quick check: `grep -nE "logpush|tail_consumers|observability" wrangler.toml` prints nothing, or only
  `enabled = false`.

## Phase A: proxy + request route, with REQUEST_TO NOT set

Do these in this order. It is the same order as the proxy note in dust-sweeper-notes/worker-proxy/DEPLOY.md.

1. **Helius spend cap first.** In the Helius dashboard, open Billing / Usage for the plan the key belongs to.
   Set a spend cap, or at least a usage alert. Do this before the key goes into the Worker.
2. **SCAN_LIMITER binding (required).** Add it to `wrangler.toml`:

       [[ratelimits]]
       name = "SCAN_LIMITER"
       namespace_id = "<a new unused integer, different from ORDER_LIMITER's>"
       simple = { limit = 30, period = 60 }

   Without it, `/rpc/scan` answers `503 not_configured` and forwards nothing.
3. **Helius key** (you type it at the prompt; it is never written to a file):

       npx wrangler secret put HELIUS_API_KEY

4. **Do NOT add `REQUEST_TO` yet,** and do not change the `ORDER_EMAIL` binding yet.
5. Deploy:

       npx wrangler deploy

6. Smoke tests:

       curl -s https://api.solwhalelabs.com/health                                      # {"ok":true}
       curl -si -X OPTIONS https://api.solwhalelabs.com/rpc/scan -H 'origin: https://solwhalelabs.com' -H 'access-control-request-method: POST'   # 204
       curl -s  -X POST https://api.solwhalelabs.com/rpc/scan -H 'origin: https://solwhalelabs.com' -H 'content-type: application/json' \
         -d '{"jsonrpc":"2.0","id":1,"method":"getTokenLargestAccounts","params":["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"]}' | head -c 200   # result.value[...]
       # Full scan (Dust Sweeper). OWNER = any ordinary wallet that holds tokens, never a team wallet. Read-only.
       curl -s  -X POST https://api.solwhalelabs.com/rpc/scan -H 'origin: https://solwhalelabs.com' -H 'content-type: application/json' \
         -d '{"jsonrpc":"2.0","id":1,"method":"getTokenAccountsByOwner","params":["OWNER",{"programId":"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"},{"encoding":"jsonParsed"}]}' | head -c 200   # result.value[...]
       curl -s  -X POST https://api.solwhalelabs.com/rpc/scan -H 'origin: https://solwhalelabs.com' -H 'content-type: application/json' \
         -d '{"jsonrpc":"2.0","id":1,"method":"getTokenAccountsByOwner","params":["OWNER",{"programId":"TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"},{"encoding":"jsonParsed"}]}' | head -c 200   # result (Token-2022)
       curl -s  -X POST https://api.solwhalelabs.com/rpc/scan -H 'origin: https://solwhalelabs.com' -H 'content-type: application/json' \
         -d '{"jsonrpc":"2.0","id":1,"method":"getMultipleAccounts","params":[["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"],{"encoding":"jsonParsed"}]}' | head -c 200   # result.value[0]
       curl -s  -X POST https://api.solwhalelabs.com/rpc/scan -H 'origin: https://solwhalelabs.com' -H 'content-type: application/json' \
         -d '{"jsonrpc":"2.0","id":1,"method":"getBalance","params":["OWNER"]}'          # 400 not_allowed (only the three read methods pass)
       # The request route must be CLOSED at this point:
       curl -s  -X POST https://api.solwhalelabs.com/request -H 'origin: https://solwhalelabs.com' -H 'content-type: application/json' -d '{}'
       #   -> 503 {"ok":false,"error":"not_configured",...}   nothing is sent

   On the site, open /dust-sweeper/ and scan the same ordinary wallet (read-only, nothing to sign). The result must say
   "Full scan of every token account in this wallet." Open /sol-token-check/ on any token: the Top holders table shows.

   Then start one order from the checkout page and **stop before paying**. The order must be created (order ID and
   payment request shown, order email in the intake inbox), and the wallet prompt, if you open it (only with a new throwaway wallet), must show
   "Wallet report" or "Token report". Reject it in the wallet. **No real payment without the CEO's separate approval,
   and never from the Main, Claims or Sales wallets.**

   **Stop here if `/request` does not answer 503.** Roll back (see Rollback) and report.

## Phase B: open the request route (REQUEST_TO + email allow-list)

`REQUEST_TO` is an address, not a secret, so it lives in `[vars]`. It must be a **different** inbox from `INTAKE_TO`.
Tool requests must never land in the order inbox that the poller and orders.db read.

1. **Verify the address** in the dashboard: **solwhalelabs.com** -> **Email** -> **Email Routing** ->
   **Destination addresses** -> **Add destination address**. Enter the request inbox, open the verification link
   sent to it, and wait until it shows **Verified**. On the Free plan, Workers can only send to verified destinations.
2. **Allow-list it on the binding.** A `send_email` binding takes either `destination_address` (one address) or
   `allowed_destination_addresses` (a list), never both; wrangler rejects both together. In `wrangler.toml`,
   replace the single-address form:

       [[send_email]]
       name = "ORDER_EMAIL"
       destination_address = "<INTAKE_TO address>"

   with the list form, keeping the order inbox first:

       [[send_email]]
       name = "ORDER_EMAIL"
       allowed_destination_addresses = [ "<INTAKE_TO address>", "<REQUEST_TO address>" ]

   Orders still go only to `INTAKE_TO`, because the code addresses every order to `env.INTAKE_TO`. Tool requests go
   only to `env.REQUEST_TO`. Any other recipient fails with `E_RECIPIENT_NOT_ALLOWED`.
3. **Set the variable** under `[vars]`:

       REQUEST_TO = "<REQUEST_TO address>"

   Use `wrangler.toml`, not the dashboard. A dashboard-only variable is overwritten by the next `wrangler deploy`.
4. Deploy:

       npx wrangler deploy

5. Check it:

       curl -s -X POST https://api.solwhalelabs.com/request -H 'origin: https://solwhalelabs.com' -H 'content-type: application/json' -d '{}'
       #   -> 400 (turnstile, or a field error), no longer 503
       curl -s -X POST https://api.solwhalelabs.com/request -H 'origin: https://evil.example' -H 'content-type: application/json' -d '{}'
       #   -> 403 origin

   No page posts to `/request` yet: the site's `/request/` form is a mailto, and the route only accepts the
   solwhalelabs.com origin with a Turnstile token, so a full end-to-end test is not possible at this step. The two
   checks above are the whole test for now. The first real request is sent in step 6, after the form is switched.

   Start one more order and **stop before paying**, as in Phase A, to confirm the order email still reaches
   INTAKE_TO. **No real payment without the CEO's separate approval, and never from the Main, Claims or Sales wallets.**
6. **Only after step 5 passes:** the site's `/request/` form can switch from its mailto fallback to `POST /request`.
   That is a separate hub commit and goes to Safety first. Until then the site keeps using the mailto and this
   route simply waits. Once that commit is live, send one test request from https://solwhalelabs.com/request/. It
   must arrive at REQUEST_TO only, nothing may arrive in the order inbox, and the poller must log nothing.

## Rollback

* **Close only the request route (fastest, no code change):** remove the `REQUEST_TO` line from `[vars]` and run
  `npx wrangler deploy`. `/request` answers 503 again. Orders, the proxy and the site are unaffected (the site
  still uses its mailto). You can also put `destination_address = "<INTAKE_TO address>"` back in place of the list.
* **Turn off only the proxy:** `npx wrangler secret delete HELIUS_API_KEY`. `/rpc/scan` answers 503, and the
  sweeper and Token Check fall back on their own.
* **Everything back to the previous version:** `npx wrangler rollback <version ID noted in step 0>`
  (or the dashboard: Workers -> solwhale-order-worker -> Deployments -> the 7637f73 version -> Rollback).
  Then re-run `curl https://api.solwhalelabs.com/health` and place a test order. The product names return to the old
  ones. No site change is needed for any rollback path.
* No order data lives in Cloudflare except the existing intake KV, which none of these steps touches.

## What not to do

* Never set `SCAN_UPSTREAM_DEV` in production.
* Never point `REQUEST_TO` at the order inbox (`INTAKE_TO`) or at a personal address.
* Never paste a secret into `wrangler.toml`, this file, a commit or a chat.
