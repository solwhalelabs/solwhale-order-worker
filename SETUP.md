# Cloudflare setup (for the CEO, free plan)

This Worker takes checkout orders at `https://api.solwhalelabs.com` and emails each signed order
to the bot inbox. Nobody but you holds a Cloudflare login or token. About 15 minutes.

Already true (checked read-only, 29 Nov 2026): `solwhalelabs.com` is on Cloudflare, Email Routing
is on (MX `route1/2/3.mx.cloudflare.net`, SPF includes `_spf.mx.cloudflare.net`), and
`api.solwhalelabs.com` does not exist yet, which is what step 5 needs.

## 1. Verify the inbox that receives orders

1. Cloudflare dashboard -> select **solwhalelabs.com** -> **Email** -> **Email Routing** -> **Destination addresses**.
2. **Add destination address**: the bot inbox address the Team Manager gives you.
3. Cloudflare emails a verification link to that inbox. The bot reads it and passes the link to you; open it
   (or ask the Team Manager to confirm it is verified). The address must show **Verified**.

## 2. Put the address in `wrangler.toml`

Replace both `REPLACE_WITH_VERIFIED_DESTINATION_ADDRESS` values (`INTAKE_TO` and
`send_email.destination_address`) with that same verified address. It must be the bot inbox the
Team Manager gives you, never a personal email address. Free plan: Workers
can only send to verified destination addresses, which is all this Worker needs.

## 3. Install and log in (on your own computer)

    npm install
    npx wrangler login          # opens the browser; approve for the SolWhale Cloudflare account

## 4. Make the order signing key and store it as a secret

    node scripts/make-signing-key.mjs
    npx wrangler secret put ORDER_SIGNING_JWK < signing-key.private.jwk
    rm signing-key.private.jwk

The script prints a **public** key (64 hex characters). Send that line to the Team Manager: it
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
* **Turnstile**: Dashboard -> **Turnstile** -> **Add widget** for `solwhalelabs.com` (Managed).
  Give the **site key** to the Team Manager for the checkout page, and store the secret with
  `npx wrangler secret put TURNSTILE_SECRET`. Without it the check is off.

## Undo

Workers -> solwhale-order-worker -> Settings -> **Delete**. The checkout page then shows that online
checkout is unavailable and keeps the pay-by-link fallback; no order data lives in Cloudflare.
