# Cloudflare setup (for the CEO, free plan)

This Worker takes checkout orders at `https://api.solwhalelabs.com` and emails each signed order
to the bot inbox. Nobody but you holds a Cloudflare login or token. About 15 minutes.

Already true (checked read-only, 29 Nov 2026): `solwhalelabs.com` is on Cloudflare, Email Routing
is on (MX `route1/2/3.mx.cloudflare.net`, SPF includes `_spf.mx.cloudflare.net`), and
`api.solwhalelabs.com` does not exist yet, which is what step 5 needs.

## 1. Verify the inbox that receives orders

1. Cloudflare dashboard -> select **solwhalelabs.com** -> **Email** -> **Email Routing** -> **Destination addresses**.
2. **Add destination address**: enter the bot inbox address (never a personal email address).
3. Cloudflare emails a verification link to that inbox. The bot reads it and passes the link to you; open it.
   The address must show **Verified**.

## 2. Put the address in `wrangler.toml`

Replace both `REPLACE_WITH_VERIFIED_DESTINATION_ADDRESS` values (`INTAKE_TO` and
`send_email.destination_address`) with that same verified address: the bot inbox, never a personal email address. Free plan: Workers
can only send to verified destination addresses, which is all this Worker needs.

## 3. Install and log in (on your own computer)

    npm install
    npx wrangler login          # opens the browser; approve for the SolWhale Cloudflare account

## 4. Make the order signing key and store it as a secret

    node scripts/make-signing-key.mjs
    npx wrangler secret put ORDER_SIGNING_JWK < signing-key.private.jwk
    rm signing-key.private.jwk

The script prints a **public** key (64 hex characters). Pass that line to the team: it
goes into the poller as `SWP_ORDER_PUBKEY`. It is not a secret. Never send the `.private.jwk` file
to anyone; after `secret put` it is not needed (if lost, make a new key and repeat this step).

## 5. Contract Check quote key (public part only)

The operator runs `python3 -m solwhale_pay cc-keygen <file>` on the bot's machine and sends you the
printed public key. Put it in `wrangler.toml` as `QUOTE_PUBKEY` (replace `REPLACE_WITH_QUOTE_PUBKEY_HEX`).

## 6. Deploy

    npx wrangler deploy

Deploying creates the `api.solwhalelabs.com` custom domain, its DNS record and certificate
(Workers -> solwhale-order-worker -> Settings -> Domains & Routes shows it). `workers_dev` and preview
URLs stay off, so the Worker answers only on that hostname, and only to `https://solwhalelabs.com`.

Check: `curl https://api.solwhalelabs.com/health` returns `{"ok":true}`.

## 7. Optional

* **Rate limit**: the `[[ratelimits]]` block (10 requests per minute per IP). If `wrangler deploy`
  refuses it on your plan, delete that block; the built-in fallback limit still applies.
* **Turnstile (bot check on orders)**: the Worker verifies a Cloudflare Turnstile token on
  `POST /order`, `POST /contract-check` and `POST /contract-check/accept`. It is enforced whenever
  the `TURNSTILE_SECRET` secret exists; without it the check is off and the Worker logs
  `TURNSTILE_SECRET is not set` once per isolate. The 10 requests per minute per IP limit stays and
  runs before the check. A missing, expired or failed token gets HTTP 400 with `"error": "turnstile"`
  and a plain message; if Cloudflare's siteverify cannot be reached the order is refused (fail closed).
  The person who holds the Cloudflare login does this, **in this order** (so no real order is ever refused):
  1. Dashboard -> **Turnstile** -> **Add widget**. Hostnames: `solwhalelabs.com`. Mode: Managed.
     Copy the **site key** (starts with `0x`; it is public) and the **secret key**.
  2. Pass the site key to the team. It goes into two config files, `turnstile_sitekey` in
     `solwhale-watch-pay/config.json` and in `contract-check/config.json`. Until a real key
     is there the pages show no widget (the placeholder `REPLACE_WITH_TURNSTILE_SITEKEY` is ignored).
     Publish those pages.
  3. Only after the widget shows on both pages, store the secret (it is never written to any file or
     repo, and never sent to anyone):

         npx wrangler secret put TURNSTILE_SECRET

     A secret put on a deployed Worker applies right away.
  4. Check: `curl -s -X POST https://api.solwhalelabs.com/order -H 'origin: https://solwhalelabs.com' -H 'content-type: application/json' -d '{}'`
     now answers 400 `turnstile` (before 400 `product` or similar), and an order placed from the
     checkout page still works.
  Rollback: `npx wrangler secret delete TURNSTILE_SECRET` turns the check off again.
  The pages need `https://challenges.cloudflare.com` in their Content-Security-Policy for scripts
  and frames; the checkout and Contract Check pages already carry it.

* **Pay in USDC on Base (optional, off by default)**: set `EVM_ENABLED = "1"` under `[vars]` in `wrangler.toml` and
  deploy. Until then the Worker answers any `chain: "base"` request with HTTP 400 `chain`. The order is for the
  Sales EVM address `0x672791c02ff009e8ba37A4C59ed9E2e0F67D201d` on Base (chain ID 8453), USDC only, on Circle's
  contract `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`. EVM has no memo, so the Worker adds 1 to 9,999 micro-USDC
  (under one cent) to the list price and the buyer pays exactly that amount; an optional `payer` address locks the
  order to one sending wallet. `POST /order/tx` then accepts a Base transaction hash as a pointer. Turnstile and the rate
  limit apply as for Solana; Contract Check stays Solana-only. **Order of switching on**: the poller first
  (`SWP_EVM_ENABLED=1`, see solwhale-watch-pay `docs/EVM-BASE.md`), then this variable, then the checkout page's
  `evm.enabled` in its `config.json`. Turning it off again is the reverse; open Base orders still settle while the
  poller has it on.


## 6. Customer mail from support@ (Email Sending)

Needs Workers Paid and Email Sending enabled for `solwhalelabs.com` (`npx wrangler email sending list`
shows `enabled yes`). Add to `wrangler.toml` (this file is not tracked) next to `ORDER_EMAIL`:

    [[send_email]]
    name = "EMAIL"
    allowed_sender_addresses = ["support@solwhalelabs.com"]   # sender locked; recipients unrestricted

and one new public var in `[vars]`:

    MAIL_PUBKEY = "<64 hex characters printed by: python3 -m solwhale_pay mail-keygen <mail key file>>"

`ORDER_EMAIL` (intake, locked to the intake inbox) is unchanged and must not be reused for customer mail.
Until `MAIL_PUBKEY` is set, every `/mail/send` call is refused with 401. There is no fallback to
`INTAKE_PUBKEY`, so the intake key cannot send mail. Keep the existing `SCAN_LIMITER` binding (required
for `POST /rpc/scan`); do not deploy from a `wrangler.toml` that is missing it.

## Undo

Workers -> solwhale-order-worker -> Settings -> **Delete**. The checkout page then shows that online
checkout is unavailable and keeps the pay-by-link fallback; no order data lives in Cloudflare.
