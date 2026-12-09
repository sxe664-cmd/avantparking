# Avant Parking

Single-hotel parking registration, Stripe Checkout, signed guest permit links, and a staff dashboard. Next.js on Vercel, Supabase Postgres and Auth, and Brevo SMTP.

- [Try it without any accounts](#try-it-without-any-accounts)
- [How it works](#how-it-works), [Design decisions](#design-decisions) and [Folder map](#folder-map)
- [Set up and deploy](#set-up-and-deploy), [Stripe setup walkthrough](#stripe-setup-walkthrough) and [Email setup with Brevo (SMTP)](#email-setup-with-brevo-smtp)
- [Go live](#go-live), [Day to day](#day-to-day) and [Check your changes](#check-your-changes)
- [When something goes wrong](#when-something-goes-wrong) and [Known limitations](#known-limitations)

## Try it without any accounts

Needs Node.js 24 or newer.

```sh
npm ci
npm run local-stack
```

This runs the app with a throwaway database and fake sign-in, payments and email. Open the address Next.js prints. Staff sign-in is `staff@example.test` with password `test-password`. No money moves and no email leaves your machine.

## How it works

- Guests scan the QR sign from `/staff/signage` to open registration at `/`. `app/staff/(app)/signage/page.tsx` renders the sign.
- Guests enter their plate, email, phone and vehicle make. They choose how long to park. `app/(guest)/actions.ts` validates the form and starts the order.
- `lib/server/checkout.ts` reserves a space while payment is pending. It sends the guest to Stripe's hosted Checkout and asks Stripe for card payments only. Checkout expires after about 31 minutes. The hold can last five minutes longer.
- On supported devices, Stripe's hosted Checkout can show Apple Pay without extra setup. It can also show Google Pay when enabled in Stripe, with no extra app code. The project's tests do not cover these wallets. This has not been tested on a real iPhone here. [Stripe Apple Pay docs](https://docs.stripe.com/apple-pay?platform=web), [Stripe Google Pay docs](https://docs.stripe.com/google-pay?platform=web).
- Stripe's webhook at `/api/stripe/webhook` and the guest's return to `/p/[token]` can each settle a paid order. Both use `settleCheckoutSession` in `lib/server/checkout.ts`.
- The scheduled job at `/api/cron` also checks unfinished payments. Any one of the three paths can confirm payment on its own. The shared SQL function `settle_order` handles repeat calls without applying the same payment twice.
- Settlement activates the permit or adds the purchased time. If a late payment can no longer be applied, `lib/server/refunds.ts` handles the automatic refund. A guest who leaves Checkout can resume payment while the hold is live or release the hold from the permit page.
- `lib/server/notifications.ts` sends the confirmation through Brevo. The **View your permit** button in `lib/server/email.ts` opens a signed link at `/p/[token]`.
- `/p/[token]` shows the plate, permit status, parking times and amount paid. An active permit shows a countdown and can be extended. `lib/token.ts` signs the permit ID so the link can open the permit without a guest account.
- `scripts/setup-supabase.ts` uses `pg_cron` and `pg_net` to call `/api/cron` every minute. `supabase/migrations/0001_init.sql` defines when reminders are due.
- The job sends a reminder about 30 minutes before expiry by default. Staff can change the lead time or disable the reminder. The job also queues a separate notice for permits that expired in the last 24 hours when that notice is enabled.
- `app/(guest)/actions.ts` and `lib/server/checkout.ts` quote extensions from the permit's current expiry at current rates. If the total changes or the quoted expiry shifts by more than two minutes, the guest confirms the updated quote before returning to Checkout.
- The `/staff` dashboard opens on **Parked now**. `components/staff/permits-table.tsx` shows the plate, time left or time since expiry. The dashboard also shows active permits, available permits, upcoming expiries and today's revenue.
- Staff can create a manual or complimentary permit at the front desk. `/staff/dashboard-data` updates the open dashboard every 30 seconds while it is visible and online.
- Staff can correct a vehicle, add time, cancel a permit or refund a payment from its details in `/staff`. `app/staff/actions.ts` handles the request, and `lib/server/refunds.ts` submits card refunds to Stripe.
- The webhook and the scheduled scan in `lib/server/refund-reconciliation.ts` also record refunds made in the Stripe Dashboard. The app matches them to the original payment.

## Design decisions

- One settings row holds the rates, timezone and capacity for one hotel. The initial capacity is 20 spaces. Staff can change it in **Settings**.
- The server computes every guest price with `lib/pricing.ts`. The browser uses the same calculation for its preview, and the server checks the price before payment. Staff enter amounts for payments made at the desk.
- Amounts use integer US cents. Orders keep the rate and amount charged so later rate changes apply to new purchases and extensions.
- The server uses `pg` with plain parameterized SQL and Postgres functions. This works through Supabase's transaction pooler without an ORM or named prepared statements.
- The SQL functions `permit_occupies` and `occupied_count` define which permits and payment holds use a space. Changes that add occupancy lock the hotel settings row before counting so simultaneous requests cannot overbook the lot.
- App tables have row level security enabled with no policies. Browser roles have no grants, so app data goes through the server.
- Supabase Auth signs in staff with email and password. The app's sign-in screen has no second-factor step. Staff access also requires an entry in the app's staff list. Turn off public sign-ups so staff accounts are created by an administrator.
- Guest checkout starts without identity verification or hold-abuse protection. See [Known limitations](#known-limitations) for the effect of unpaid holds on capacity.
- The permit page uses `same-origin` for its referrer policy. This lets a guest submit a form before the page scripts load and keeps the permit address from other sites.

## Folder map

| Path | What lives there | When you would touch it |
| --- | --- | --- |
| `app/` | Guest pages, staff pages, form actions and API routes. | Change a page, a form submission or an endpoint. |
| `components/` | Guest forms, staff screens and shared UI controls. | Change what guests or staff see and use. |
| `lib/` | Shared pricing, validation, types and formatting. | Change a rule or display format used across the app. |
| `lib/server/` | Server code for payments, refunds, email and staff data. | Change how the app handles a payment, sends mail or reads staff data. |
| `supabase/migrations/` | SQL that creates tables and defines how permits, payments and notifications change state. | Add a migration when the database structure or rules change. |
| `scripts/` | `setup.ts` configures and deploys the app. `setup-supabase.ts` applies migrations, provisions staff access and schedules the job. `local-stack.ts` runs the app with a temporary database and fake services. | Change deployment, database setup or the local demo. |
| `tests/` | Unit, server, database and browser tests. | Check behavior when a parking or payment rule changes. |
| `docs/` | The app contract and test inventory. | Look up how parking works or which checks cover it. |
| `proxy.ts` | Staff session handling and redirects to `/staff/login`. Staff pages and actions also check access on the server. | Change how staff sessions are refreshed or how signed-out requests are redirected. |

## Set up and deploy

Use a Stripe **test** key the first time. You need [Git](https://git-scm.com) and Node.js 24 or newer. On Windows, use **Command Prompt** and type `copy` where these steps say `cp` (PowerShell can block `npm`).

### 1. Create the accounts

- In **Supabase**, create a project with a database password made of letters and numbers only. Unescaped symbols can break the connection URLs. Under **Authentication > Users > Add user > Create new user**, create your staff login with **Auto Confirm User** on. Supabase requires a confirmed email for sign-in. Under **Authentication > Sign In / Providers**, turn off **Allow new users to sign up**.
- In **Stripe**, use an account that takes payments for parking only. The webhook ignores Checkout events without an order ID in their metadata. Checkout completion events with an order ID must match a parking order. Set the business name and logo so guests can recognize them at Checkout. Copy a test secret key (`sk_test_...`).
- Create a **Vercel** account. Business use needs a paid plan.
- In **Brevo**, verify the sender, copy the SMTP login and create an SMTP key. Disable blocking of unknown IPs for SMTP keys because Vercel's default outbound IPs can change. See [Email setup with Brevo (SMTP)](#email-setup-with-brevo-smtp).

### 2. Fill in `.env.local`

```sh
git clone <this repo>
cd avantparking
npm ci
cp .env.example .env.local
```

| Variable | Where to find it |
| --- | --- |
| `DATABASE_URL` | Supabase **Connect** > transaction pooler. Put your database password in it. |
| `DATABASE_URL_DIRECT` | Optional setup connection. Use Supabase **Connect** > session pooler. The direct address uses IPv6 by default. |
| `DATABASE_CA_CERT` | Supabase **Database settings > SSL Configuration**. Paste the PEM if the connection fails certificate checks. |
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase project URL. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase publishable key or legacy anon key. |
| `STRIPE_SECRET_KEY` | Stripe **Developers > API keys**. |
| `STAFF_EMAIL` | The staff login you created in step 1. |
| `NEXT_PUBLIC_SITE_URL` | Leave empty the first time to use the Vercel address. See **Custom domain** below. |

Setup fills in the other secrets itself.

### 3. Run setup

```sh
npm run setup
```

It checks your keys, links the Vercel project (signing you in if needed), generates the app secrets, creates the Stripe webhook, prepares the database and the reminder job, sends the settings to Vercel, and deploys. If a step fails, fix what it reports and run it again. If Vercel reports that you are not signed in, run `npx vercel@68 login` first.

**Back up `.env.local`** somewhere private, such as a password manager, and never commit it. Setup creates `PERMIT_LINK_SECRET` and `MAIL_SECRET_KEY` in Vercel once and never overwrites them, so a later run from another machine cannot break existing permit links or the saved Brevo SMTP key.

### 4. Finish in the browser

1. In Supabase, set **Authentication > URL Configuration > Site URL** to your app address.
2. Sign in at `/staff/login`. Under **Settings**, set capacity, rates, checkout time and timezone.
3. Save the Brevo SMTP login, Brevo SMTP key, sender email and sender name, then send a test email. Follow [Email setup with Brevo (SMTP)](#email-setup-with-brevo-smtp).
4. Buy one hour of parking with Stripe's test card `4242 4242 4242 4242` and check the confirmation email. In Stripe under **Developers > Webhooks**, the delivery must show success (200). The permit can turn Active even when the webhook is broken, so check this.
5. Leave that permit alone until its reminder email arrives, about 30 minutes later with the default settings. That proves the scheduled job works.
6. Then extend it, cancel it and refund it from the staff dashboard.
7. Print the QR sign last, and scan it with a phone. Changing the address afterwards makes printed signs wrong.

### Custom domain

Do this before printing the QR sign. Add the domain to the Vercel project, wait until Vercel shows it as valid, set `NEXT_PUBLIC_SITE_URL=https://your.domain` in `.env.local`, and run `npm run setup` again. Then update the Supabase **Site URL** and delete the old address's webhook in Stripe.

### Supabase setup walkthrough

Supabase hosts the parking database and provides staff sign-in. Create the project and the confirmed staff user in step 1. Copy the connection URLs and public project key in step 2. `NEXT_PUBLIC_SUPABASE_ANON_KEY` accepts a publishable key or a legacy anon key. When `DATABASE_URL_DIRECT` is blank, setup uses `DATABASE_URL` for setup as well as for app traffic.

Setup checks the database connection, the public Auth key and the user named in `STAFF_EMAIL`. It applies each unapplied migration, adds that user to the staff list, and schedules `parking-every-minute`. The scheduled job sends an authenticated request to `/api/cron` using the secret saved in Supabase Vault. The Supabase dashboard steps for disabling sign-ups and setting the Auth Site URL are manual.

### Vercel

Link the project when `npm run setup` prompts you. Choose **No** if Vercel offers to pull environment variables. Unless you supply a custom HTTPS origin, setup looks for a verified production domain and prefers the stable `vercel.app` address. If no verified production domain exists yet, setup attempts an initial deployment to discover one. It then configures Stripe and Supabase, pushes the runtime values to Vercel production and deploys again.

## Stripe setup walkthrough

1. Use the Stripe account to take parking payments through hosted Checkout and refund card payments. Set the business name and logo in Stripe.
2. Open **Developers > API keys**. Put `sk_test_...` in `STRIPE_SECRET_KEY` for the initial setup. Use `sk_live_...` only when following [Go live](#go-live). The restricted equivalents are `rk_test_...` and `rk_live_...`.
3. For a restricted key, grant **Write** on **Checkout Sessions**, **Charges and Refunds**, and **Webhook Endpoints**. The app creates, retrieves and expires Checkout Sessions and creates, retrieves and lists refunds. Setup manages the webhook endpoint. Write includes read access. See [`.env.example`](.env.example).
4. Run `npm run setup`. It creates or updates `<site>/api/stripe/webhook` for the mode of your key and subscribes it to Checkout completion, Checkout expiry and refund events. When setup creates an endpoint, it saves the signing secret and endpoint ID to `.env.local`. The deployed app uses the signing secret to verify incoming events.
5. In test mode, buy one hour using `4242 4242 4242 4242`, a future expiry date and any three-digit CVC. Open **Developers > Webhooks**, select the app endpoint and open the delivery for the purchase. A `200` means the handler succeeded. Check this even if the permit already shows **Active**. The return page or scheduled job can settle the payment when the webhook fails. [Stripe test cards](https://docs.stripe.com/testing#use-test-cards).
6. On supported devices, hosted Checkout can show Apple Pay without extra setup and Google Pay when enabled in Stripe. Neither needs extra app code. This has not been tested on a real iPhone here. [Stripe Apple Pay docs](https://docs.stripe.com/apple-pay?platform=web), [Stripe Google Pay docs](https://docs.stripe.com/google-pay?platform=web).

## Email setup with Brevo (SMTP)

1. Create a Brevo account and verify the email address you want guests to see as the sender. Brevo may replace a free-mail sender address with its own until a sending domain is authenticated. [Brevo sender rules](https://help.brevo.com/hc/en-us/articles/14925263522578-Comply-with-Gmail-Yahoo-and-Microsoft-s-requirements-for-email-senders).
2. In Brevo, open **Settings > SMTP & API**. Copy the SMTP login, which differs from the sender address. Create and copy an **SMTP key** for the app. The settings page needs the SMTP key. Brevo's API key is a separate credential. [Brevo SMTP keys](https://help.brevo.com/hc/en-us/articles/7959631848850-Create-and-manage-your-SMTP-keys).
3. Open **Settings > Security > Authorized IPs**. Turn off blocking of unknown IPs for SMTP keys. Vercel functions use a pool of changing outbound IP addresses by default. [Brevo authorized IPs](https://help.brevo.com/hc/en-us/articles/5740111683858-Authorize-and-block-IP-addresses-for-API-security), [Vercel outbound IPs](https://domains.vercel.com/academy/optimize-your-vercel-account/backend-egress).
4. Sign in to the app and open **Settings**. Fill in these four fields:

   | Field | What to enter |
   | --- | --- |
   | **Brevo SMTP login** | The login from Brevo's SMTP settings. |
   | **Sender email** | The address verified in Brevo. Re-enter the SMTP key if you change this address. |
   | **Sender name** | The name guests see in the From field. |
   | **Brevo SMTP key** | The key created in Brevo's SMTP settings. Leave it blank on later edits to keep the saved key while the sender email stays the same. |

5. Select **Save email settings**, then **Send test email**. The test goes to the signed-in staff email. An SMTP `250` means Brevo accepted the message. Check **Transactional > Logs** for the delivery result. [Brevo transactional logs](https://help.brevo.com/hc/en-us/articles/360021533839-Manage-your-transactional-logs-and-email-previews).

The app sends guests permit confirmations and extension confirmations. It also sends expiration reminders and expired permit notices when those options are enabled. Every guest permit email includes the logo and a **View your permit** button. The staff test email is a plain text delivery check.

`lib/server/mail-account.ts` encrypts the SMTP key with `MAIL_SECRET_KEY` and stores it in the database's `mail_account` table. Keep `MAIL_SECRET_KEY` stable. See [Brevo sending limits](#brevo-sending-limits) for the shared allowance.

## Go live

Review these before going live.

- Have the wording in the parking [Terms](app/(guest)/terms/page.tsx), [Privacy Policy](app/(guest)/privacy/page.tsx) and [Refund Policy](app/(guest)/refunds/page.tsx) reviewed before launch.
- There are no error alerts. Failures only appear in Vercel logs.
- Check that your Supabase plan includes backups.

Then:

1. Test permits stay in the database. Active test permits use spaces, and test payments count as revenue. For a clean start, create a new Supabase project with a staff user and sign-ups turned off, as in step 1. Put the new project's values in `.env.local` and rerun setup. Set the Supabase Site URL, parking settings and Brevo credentials again as in step 4. Pause or delete the old project. If you keep the same project, cancel every test permit and finish every test refund **before** switching keys.
2. Activate your Stripe account.
3. Put your live key (`sk_live_...`) in `STRIPE_SECRET_KEY` and run `npm run setup`. It creates the live webhook.
4. Make one small real purchase and refund it from the staff dashboard.

To use a restricted key (`rk_test_` or `rk_live_`), grant **Write** on **Checkout Sessions**, **Charges and Refunds**, and **Webhook Endpoints**.

## Day to day

- To deploy an update, run `git pull`, `npm ci` and `npm run setup`.
- To add a staff member, create the user in Supabase with **Auto Confirm User** on. Set `STAFF_EMAIL` to their email and run `npm run db:setup`.
- To remove a staff member, delete their user in Supabase.
- To reset a staff password, delete the user in Supabase and add them again as above with a new password. The app has no reset screen.
- Issue refunds from the staff dashboard. The app usually picks up a refund made in the Stripe Dashboard within a few minutes.
- Keep `PERMIT_LINK_SECRET` and `MAIL_SECRET_KEY` stable. Changing the first breaks existing permit links. Changing the second means saving the Brevo SMTP key again.
- Add a new migration for a database change. Applied files in `supabase/migrations/` stay in place.

## Check your changes

```sh
npm run check
```

This runs the type check, the lint rules and the tests. GitHub runs the same command on each push.

Database tests start a disposable embedded PostgreSQL. See [test inventory and gaps](docs/testing/TESTS.md).

Vitest runs unit and server tests alongside a separate database project. `npm run e2e` runs the browser tests with Playwright. Playwright starts its own local stack and requires its ports to be free.

The custom lint rules protect these conventions:

- Use status polling to update an open screen and preserve unfinished form entries.
- Keep the permit page referrer policy compatible with forms submitted before scripts load.
- Use the server clock for countdowns displayed in components.
- Keep guest checkout error wording in `expectedReservationErrors`.
- Share one definition of the fake Brevo credentials across tests.
- Use Vitest imports so `npm test` discovers test files.
- Use the shared Supabase client to keep staff session handling consistent.

## When something goes wrong

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Brevo reports `525 5.7.1 Unauthorized IP address`. | Brevo blocks unknown IPs for SMTP keys, and the sending IP is outside its allowed list. | In Brevo, open **Settings > Security > Authorized IPs** and turn off blocking of unknown IPs for SMTP keys. [Brevo SMTP troubleshooting](https://help.brevo.com/hc/en-us/articles/115000188150-Troubleshooting-Issues-with-Brevo-SMTP). |
| Brevo accepts the test email, but it does not arrive. | The sender may be unverified. Brevo can also rewrite the From address, so the message may appear under a different sender. | Check **Transactional > Logs** for the delivery status and sender. Verify the sender in Brevo. [Brevo transactional logs](https://help.brevo.com/hc/en-us/articles/360021533839-Manage-your-transactional-logs-and-email-previews), [Brevo sender rules](https://help.brevo.com/hc/en-us/articles/14925263522578-Comply-with-Gmail-Yahoo-and-Microsoft-s-requirements-for-email-senders). |
| Stripe shows webhook failures, but the permit is Active. | The guest's return page or the scheduled job may have settled the payment. | Open the failed delivery in Stripe, check the endpoint URL and signing secret, and check Vercel logs for processing errors. Verify a webhook delivery returns 200. |
| A guest sees an Internal Server Error or an origin problem after the site address changes. | Next.js can reject a form when the browser origin and the host received by the server differ. If `NEXT_PUBLIC_SITE_URL` still has the old address, Checkout return links and the QR sign still point there. | Follow [Custom domain](#custom-domain). Set `NEXT_PUBLIC_SITE_URL` to the new HTTPS address, redeploy with `npm run setup` and update the Supabase Site URL. [Next.js origin checks](https://nextjs.org/docs/app/api-reference/config/next-config-js/serverActions). |
| The guest sees a prompt that the extension price or time changed. | The latest quote has a different total or an expiry more than two minutes from the one on the form. | Review the updated expiry and total, then select **Confirm updated quote**. |
| Setup cannot connect to Supabase. | The direct address may require IPv6. The pooler address may be wrong, or unescaped password symbols may break the URL. | Copy the transaction pooler address to `DATABASE_URL` and the session pooler address to `DATABASE_URL_DIRECT`. Use a database password made of letters and numbers, then rerun setup. [Supabase connection modes](https://supabase.com/docs/guides/database/connecting-to-postgres). |
| A staff member cannot sign in and sees a request to confirm their email. | The Supabase user was created without **Auto Confirm User**. | Confirm the user in Supabase. Turn on **Auto Confirm User** when creating staff users. |
| Buttons fail or scripts are blocked when opening the dev server on a Wi-Fi or LAN address. | In development, Next.js can block requests to scripts from an origin it does not allow. | On the machine running the dev server, open the app using `localhost`. [Next.js development origins](https://nextjs.org/docs/app/api-reference/config/next-config-js/allowedDevOrigins). |

## Brevo sending limits

Sending limits depend on your [Brevo plan](https://www.brevo.com/pricing/). Confirmations, extensions, reminders, expired permit notices and test messages share that allowance.

## Known limitations

- Unauthenticated holds can temporarily fill capacity. There is no guest identity verification or hold-abuse protection.
- Hold replacement can reveal a matching plate and email registration and invalidate its pending Checkout. See the test inventory.
- On the one autumn night when clocks go back, staff cannot pick the second 1:00 to 2:00 hour for a manual extension. Pick 2:00 or later.
- If Stripe is slow or unreachable right after a payment, a guest who books the same car again can receive a second charge. The app automatically refunds the extra payment when it settles.
- Extensions charge current rates. Original orders retain their purchased rates.
- Capacity counts authorized permits and holds, not physical vehicles. There is no gate or occupancy sensor integration.
- SMTP has no provider deduplication guarantee. A crash after sending but before recording success can resend an email.
