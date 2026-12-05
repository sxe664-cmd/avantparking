# Avant Parking

Single-hotel parking registration, Stripe test Checkout, signed guest permit links, and a staff dashboard. Next.js, Supabase Postgres and Auth, and Gmail SMTP. Payments are test mode only.

## Verify locally

Use Node.js 24 or newer. Install dependencies with `npm ci`. Copy `.env.example` to `.env.local` and fill in the values for your test services.

```sh
npm run test
npm run typecheck -- --incremental false
npm run lint
```

Database tests start disposable embedded PostgreSQL. E2e uses fake Auth, Stripe, and SMTP. See [test inventory and gaps](docs/testing/TESTS.md).

## Deploy a test installation

1. Create a Supabase project. Copy its project URL, anon key, and database connection URL into the matching `.env.local` variables. Use the transaction pooler for the app. Set `DATABASE_URL_DIRECT` to a direct or session-pooler connection for setup. Set `DATABASE_CA_CERT` to the downloaded database CA PEM if needed. TLS certificate verification stays enabled.
2. In Supabase, open **Authentication > Users > Add user** and create the staff user. Set `STAFF_EMAIL` locally to that email. Under **Authentication > Sign In / Providers**, disable **Allow new users to sign up**. Set the Auth site URL to the deployment origin.
3. Create a Stripe test webhook at `https://YOUR_HOST/api/stripe/webhook`. Subscribe to `checkout.session.completed`, `checkout.session.expired`, `refund.created`, `refund.updated`, `refund.failed`, and `charge.refund.updated`. Set `STRIPE_SECRET_KEY` to your test secret key (`sk_test_`) or restricted test key (`rk_test_`). Set `STRIPE_WEBHOOK_SECRET` to this endpoint's signing secret.

   For a restricted key, grant **Write** on **Checkout Sessions** (create, retrieve, expire) and **Charges and Refunds** (create, retrieve, list refunds). Write includes read access. The app uses the PaymentIntent ID from Checkout when calling the Refunds API and verifies webhooks locally with the endpoint signing secret. [Stripe API key setup](https://docs.stripe.com/keys)
4. Create a dedicated Gmail sending account. Enable **2-Step Verification**, then create an [app password](https://support.google.com/accounts/answer/185833?hl=en). Google Workspace administrators may disable app passwords. You do not need an email domain when you use a Gmail address.
5. Set the `.env.example` variables in Vercel. Use the final HTTPS origin for `NEXT_PUBLIC_SITE_URL`. Generate separate random `PERMIT_LINK_SECRET`, `CRON_SECRET`, and `MAIL_SECRET_KEY` values. `MAIL_SECRET_KEY` must have at least 32 characters. Keep it stable because it encrypts the saved Gmail app password. Changing it requires saving the app password again. Leave `STRIPE_API_BASE`, `SMTP_HOST`, and `SMTP_PORT` unset for hosted services. Keep the permit secret stable because rotation invalidates existing links.
6. Put that same HTTPS origin and cron secret in `.env.local`. Run `npm run db:setup` from a machine that can reach the setup database connection. This applies each migration once, upserts the staff allow-list, updates the Vault secret, and replaces the every-minute cron job. Rerun after adding a missing Auth user or changing the cron secret or origin. Migration files are immutable after application. An existing database migrated outside this runner needs its history reconciled before use.
7. Deploy the app to Vercel. Confirm the guest page loads and staff login works. Configure capacity, rates, checkout time, and property timezone under staff settings. Save the Gmail address, sender name, and app password in **Settings**. Send a test email from the deployed app and confirm receipt. This checks that Vercel can reach Gmail over outbound SMTP with TLS on port 465.
8. Smoke test a test-card purchase, signed email link, extension, cancelled Checkout, staff complimentary permit, cancellation, and refund through the app staff dashboard. Issue all refunds there. Refunds initiated in the Stripe Dashboard are not tracked by the app. Replay a Stripe event and confirm there is one payment and notification. Check cron job history and received reminder email. Download the signage QR and scan it with a physical phone.

Setup needs database-owner privileges for migrations, Vault, `pg_cron`, and `pg_net`. An empty staff allow-list without STAFF_EMAIL, or a STAFF_EMAIL with no matching Auth user, fails setup after migrations with instructions to fix staff access. Missing cron configuration prints a skip message. Setup failures return a nonzero exit code without printing credentials. Store setup-only `DATABASE_URL_DIRECT` and `STAFF_EMAIL` locally. Never expose database or provider secrets through `NEXT_PUBLIC_` variables.

## Enable live payments later

Live payments require a code change. `lib/server/stripe.ts` accepts only `sk_test_` and `rk_test_` keys.

1. Change `getStripe()` to explicitly support the chosen live key type (`sk_live_` or `rk_live_`). Update its configuration error and add tests for both modes, including that a live key cannot use `STRIPE_API_BASE`.
2. Activate the Stripe account. Create a live-mode webhook with the six event types above (including `refund.created`).
3. Set `STRIPE_SECRET_KEY` to the live key. If using a restricted live key, grant the same permissions listed in test setup. Set `STRIPE_WEBHOOK_SECRET` to the live endpoint's signing secret, remove `STRIPE_API_BASE`, and redeploy.
4. Verify a controlled live purchase and refund, webhook retries, and email delivery before advertising the parking link. Test-mode payments do not become live payments.

## Gmail sending limits

A personal Gmail account can send up to [500 messages per day](https://support.google.com/mail/answer/22839?hl=en). Google Workspace has [account-specific sending limits](https://knowledge.workspace.google.com/admin/gmail/gmail-sending-limits-in-google-workspace), including lower limits for trial accounts. Check the account limit before deployment. Confirmations, extensions, reminders, and test messages share that limit.

## Known limitations

- Unauthenticated holds can temporarily fill capacity. There is no guest identity verification or hold-abuse protection.
- Hold replacement can reveal a matching plate and email registration and invalidate its pending Checkout. See the test inventory.
- Extensions charge current rates. Original orders retain their purchased rates.
- Capacity counts authorized permits and holds, not physical vehicles. There is no gate or occupancy sensor integration.
- SMTP has no provider deduplication guarantee. A crash after sending but before recording success can resend an email. The database still keeps one notification event.
- Hosted Auth and pooler behavior, real providers, cron delivery, and physical QR scans require deployment smoke tests.
