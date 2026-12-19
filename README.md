# Woodley Solutions — Website

woodleysolutions.tech: the marketing site, a spam-protected intake, and a private
admin for leads, clients and invoices (invoices are issued by **Woodley Web Services LLC**).

| Path | What it is |
| --- | --- |
| `/` and `/start/` | Public site. The `inquiry` and `client-onboarding` forms post to `/api/intake`. |
| `/admin/` | Admin (Netlify Identity login, invite only, plus the `ADMIN_EMAILS` allow-list). |
| `/invoice/?t=…` | Private client invoice link: view, print/PDF, pay by Stripe or Zelle. |
| `netlify/functions/intake.js` | Checks the honeypot and Cloudflare Turnstile server-side, saves to `inquiries`, emails a confirmation and a team alert. |
| `netlify/functions/admin.js` | Admin API (`/api/admin/*`). Every request re-checks the login and the allow-list; every change goes to `audit_log`. |
| `netlify/functions/invoice.js` | Public invoice data and Stripe Checkout for the balance due. |
| `netlify/functions/stripe-webhook.js` | Marks invoices paid from `checkout.session.completed` (idempotent). |
| `supabase/migrations/20261219_admin_invoicing.sql` | Admin tables. Run once in the Supabase SQL editor. |

Forms no longer use Netlify Forms; submissions live in Supabase and show up in `/admin/#/inquiries`.

### Setup checklist

1. Supabase SQL editor: run `supabase/migrations/20261219_admin_invoicing.sql`.
2. Cloudflare: create a Turnstile widget for the site's hostnames. Set `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` in Netlify.
3. Netlify → Identity: enable it, set registration to **Invite only**, invite the admins. Set `ADMIN_EMAILS` to the same emails.
4. Set `INQUIRY_NOTIFY_EMAIL` and `REPLY_TO_EMAIL`. (See `.env.example` for everything.)
5. Stripe (Woodley Web Services LLC account): set `STRIPE_SECRET_KEY`, add a webhook for `/api/stripe-webhook` on `checkout.session.completed`, set `STRIPE_WEBHOOK_SECRET`.
6. Sign in at `/admin/`, open **Settings** and fill in the invoice address, billing email and Zelle email or phone.

Without `TURNSTILE_SECRET_KEY` the forms refuse every submission (fail closed). On deploy previews you can use Cloudflare's always-pass test keys listed in `.env.example`.

### Tests

```bash
npm install
node --test tests/functions.test.js     # functions against an in-memory database
node tests/local-server.js 8888         # click through the site + admin locally (fake login: see the file)
```


### Deploys

The Netlify site builds from this repo once it is connected (Netlify → Site configuration → Build & deploy → Link repository). There is no build step: `publish = "."`.

### Resend domain verification

Add `woodleysolutions.tech` in the Resend dashboard and add the DKIM/SPF/
tracking DNS records it gives you to the GoDaddy DNS zone — required before
`RESEND_FROM` can send as `info@woodleysolutions.tech` instead of a
resend.dev sandbox address.


The pre-October home-network site is preserved at git tag `v1-networking-site`.
