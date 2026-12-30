# ITGGD checkout and delivery (test mode only)

Cloudflare Pages site plus Pages Functions for a one-time digital download and an optional mailed USB add-on.

- `index.html` (free checklist opt-in), `subscribed.html` (check your email), `confirmed.html` (download), `offer.html` ($19.99 library), `upsell.html` (USB add-on), `thanks.html`, `funnel.css`, `first-72-hours.pdf` (lead magnet): the funnel, noindex while in test.
- `functions/api/`: `create-checkout` and `create-usb-checkout` (Stripe Checkout, test key only), `stripe-webhook` (signature check, dedupe, token, email, fulfillment), `download` (token-gated), `trepstar` (USB fulfillment API), `origin-check` (cross-site POST guard), `subscribe` and `confirm` (double opt-in for the checklist).
- `schema.sql`, `migrate-v2.sql`, `migrate-v3.sql`, `migrate-v4.sql`: D1 schema. Run `migrate-v4.sql` before deploying double opt-in.
- `_headers`: security headers.
- `robots.txt`, `sitemap.xml`, `llms.txt`: launch placeholders (`[DOMAIN]`).
- `test/run.mjs`: Node test suite (`node test/run.mjs`).

All secrets are Cloudflare environment variables and never live in this repo. Code refuses any non-test Stripe key.
