# ITGGD checkout and delivery (test mode only)

Cloudflare Pages site plus Pages Functions for a one-time digital download and an optional mailed USB add-on.

- `index.html`, `upsell.html`, `thanks.html`: static pages (noindex while in test).
- `functions/api/`: `create-checkout` and `create-usb-checkout` (Stripe Checkout, test key only), `stripe-webhook` (signature check, dedupe, token, email, fulfillment), `download` (token-gated), `trepstar` (USB fulfillment API), `origin-check` (cross-site POST guard).
- `schema.sql`, `migrate-v2.sql`: D1 schema.
- `_headers`: security headers.
- `robots.txt`, `sitemap.xml`, `llms.txt`: launch placeholders (`[DOMAIN]`).
- `test/run.mjs`: Node test suite (`node test/run.mjs`).

All secrets are Cloudflare environment variables and never live in this repo. Code refuses any non-test Stripe key.
