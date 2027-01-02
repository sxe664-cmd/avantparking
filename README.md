# Avant Parking

Multi-property parking registration, Stripe Checkout, signed guest permit links, and a staff dashboard. Next.js on Amazon Lightsail, Supabase Postgres and Auth, and Brevo SMTP.

- [Try it without any accounts](#try-it-without-any-accounts)
- [How it works](#how-it-works), [Design decisions](#design-decisions) and [Folder map](#folder-map)
- [Set up and deploy](#set-up-and-deploy), [One-time email setup with Brevo](#one-time-email-setup-with-brevo) and [Stripe setup walkthrough](#stripe-setup-walkthrough)
- [Go live](#go-live), [Deploy an update](#deploy-an-update), [Day to day](#day-to-day) and [Check your changes](#check-your-changes)
- [When something goes wrong](#when-something-goes-wrong) and [Known limitations](#known-limitations)

## Try it without any accounts

Needs Node.js 24 or newer.

```sh
npm ci
npm run local-stack
```

This runs the app with a throwaway database and fake sign-in, payments and email. Open the address Next.js prints. Staff sign-in is `staff@example.test` with password `test-password`. No money moves and no email leaves your machine.

## How it works

```mermaid
flowchart LR
  Guest["Guest phone<br/>scans the QR sign"] -->|register and pay| App["Next.js app on Lightsail<br/>app/ and lib/server/"]
  App -->|hosted Checkout| Stripe
  Stripe -->|webhook| App
  Cron["Supabase pg_cron<br/>every minute"] -->|/api/cron| App
  App <-->|plain SQL| DB[("SQLite file<br/>permits, orders, refunds")]
  App -->|SMTP| Brevo -->|confirmation and reminder emails| Guest
  Staff["Staff browser<br/>/staff"] -->|Supabase Auth sign-in| App
```

1. The guest scans the QR sign (rendered at `/staff/signage`) and registers at `/` with plate, vehicle make, email and duration. `app/(guest)/actions.ts` validates the form.
2. `lib/server/checkout.ts` holds a space and sends the guest to Stripe's hosted Checkout, which is asked for card payments. Checkout expires after about 31 minutes and the hold lasts five minutes longer.
3. Stripe's hosted Checkout can show Apple Pay on supported devices, and Google Pay when enabled in Stripe, with no extra app code ([Apple Pay](https://docs.stripe.com/apple-pay?platform=web), [Google Pay](https://docs.stripe.com/google-pay?platform=web)). This has not been tested on a real iPhone here.
4. Three paths can settle a paid order: the Stripe webhook (`/api/stripe/webhook`), the guest's return to `/p/[token]`, and the cron job. The SQL function `settle_order` applies a payment once. A late payment that can no longer be applied is refunded automatically (`lib/server/refunds.ts`).
5. The confirmation email (`lib/server/email.ts`) has a **View your permit** button. It opens a signed link at `/p/[token]` (`lib/token.ts`), so guests need no account.
6. The permit page shows a countdown and can extend the permit. An extension is priced from the current expiry at current rates. If the total changes or the expiry shifts by more than two minutes, the guest confirms the updated quote first.
7. `scripts/setup-supabase.ts` schedules `/api/cron` every minute. The job checks unfinished payments and refunds, then sends a reminder about 30 minutes before expiry (staff can change this) and an expired notice for permits that ended in the last 24 hours.
8. The `/staff` dashboard opens on **Parked now** with plates and time left, and refreshes every 30 seconds. Staff can create manual or complimentary permits, correct a vehicle, add time, cancel and refund. A refund made in the Stripe Dashboard is matched to its payment by `lib/server/refund-reconciliation.ts`.

## Design decisions

- **Small and simple on purpose.** This is one hotel with a tiny lot, so easy setup and use come first. There is no 2FA for staff and no protection against guests holding spaces without paying. This is a choice, not an oversight. See [Known limitations](#known-limitations).
- **The server prices everything.** `lib/pricing.ts` computes every guest price in integer US cents. The browser uses it only for a preview. Orders keep the rate they were bought at.
- **Plain SQL, no ORM.** The app uses `better-sqlite3` with parameterized SQL in `lib/sqlite.ts`. Every write runs in one transaction that locks the file first.
- **One capacity rule.** The SQL functions `permit_occupies` and `occupied_count` decide what uses a space, and requests lock the settings row so two guests cannot overbook the lot.
- **Data only through the server.** Tables use row level security and browser roles have no grants. Staff sign in with Supabase Auth (email and password), join one property with a verified work email.
- **The permit page uses referrer policy `same-origin`.** A form tapped before the page scripts load still works, and other sites do not see the permit address.

## Folder map

```text
avantparking/
├── app/
│   ├── (guest)/           Registration at /, permit page p/[token], legal pages, form actions
│   ├── staff/             Dashboard, login, settings and QR signage for staff
│   └── api/
│       ├── stripe/webhook/   Stripe events
│       └── cron/             Minute job for payments, refunds and emails
├── components/            guest/ and staff/ screens, ui/ (shadcn controls)
├── lib/                   Shared code: pricing, validation, tokens, types
│   └── server/            Server-only services: checkout, refunds, email, notifications, settings
├── supabase/
│   ├── migrations/        SQL for tables and rules. Add a new file, never edit an applied one
│   └── cron.sql           Manual version of the minute job that setup schedules for you
├── scripts/               setup.ts (deploy), setup-supabase.ts (database), local-stack.ts (fake demo)
├── tests/                 unit/, server/, db/ (embedded Postgres) and e2e/ (Playwright)
├── docs/                  CONTRACT.md (rules and state machines), testing/TESTS.md (test inventory)
└── proxy.ts               Staff session refresh and redirect to /staff/login
```

## Set up and deploy

### First day checklist

Do these in order:

1. Create the Supabase, Stripe, AWS and Brevo accounts ([step 1](#1-create-the-accounts)).
2. Fill in `.env.local` with a Stripe **test** key and the shared Brevo credentials ([step 2](#2-fill-in-envlocal)). Add `SUPABASE_ACCESS_TOKEN` to let setup configure staff sign-up and email.
3. Run `npm run setup` ([step 3](#3-run-setup)).
4. Complete the five front desk setup screens ([step 4](#4-finish-in-the-browser)).
5. Make test purchases with the test card and with Apple Pay on an iPhone. Check that the email arrives and that its **View your permit** button opens the permit. Then extend, cancel and refund ([step 4](#4-finish-in-the-browser)).
6. Switch to live Stripe keys, make one small real purchase and refund it ([Go live](#go-live)).
7. Print the QR sign ([step 4](#4-finish-in-the-browser)).

Use a Stripe **test** key the first time. You need [Git](https://git-scm.com), Node.js 24 or newer, Docker Desktop (with WSL 2 on Windows), AWS CLI v2 and the lightsailctl plugin. Sign in to AWS with `aws login`. On Windows, use **Command Prompt** and type `copy` where these steps say `cp` (PowerShell can block `npm`).

### 1. Create the accounts

- In **Supabase**, create a project with a database password made of letters and numbers only. Unescaped symbols can break the connection URLs. Create a personal access token so setup can configure staff sign-up and email.
- In **Stripe**, use an account that takes payments for parking only. The webhook ignores Checkout events without an order ID in their metadata. Checkout completion events with an order ID must match a parking order. Set the business name and logo so guests can recognize them at Checkout. Copy a test secret key (`sk_test_...`).
- Create an **AWS** account with access to Lightsail. Setup creates a nano container service if one does not exist. It costs about $7 USD per month.
- Create one **Brevo** account for all properties and staff emails. Follow the one-time email setup below.

#### One-time email setup with Brevo

1. Verify the sender address in Brevo and put it in `MAIL_FROM` in `.env.local`. Brevo may replace a free-mail sender address with its own until a sending domain is authenticated. [Brevo sender rules](https://help.brevo.com/hc/en-us/articles/14925263522578-Comply-with-Gmail-Yahoo-and-Microsoft-s-requirements-for-email-senders).
2. Open **Settings > SMTP & API**. Copy the SMTP login into `SMTP_LOGIN` and create an **SMTP key** for `SMTP_KEY`. The login differs from the sender address. Use an SMTP key, not an API key. [Brevo SMTP keys](https://help.brevo.com/hc/en-us/articles/7959631848850-Create-and-manage-your-SMTP-keys).
3. Open **Settings > Security > Authorized IPs** and turn off blocking of unknown IPs for SMTP keys. Lightsail and Supabase send from IPs you do not know in advance. [Brevo authorized IPs](https://help.brevo.com/hc/en-us/articles/5740111683858-Authorize-and-block-IP-addresses-for-API-security).

`npm run setup` deploys these credentials for every property. The SMTP key is not stored in the database. There is no Brevo form or test-email button in the app.

Guests see `<Property> Parking` as the sender name.

The app sends permit confirmations, extension confirmations, expiration reminders and expired permit notices. Guest permit emails include the logo and a **View your permit** button. Check delivery with a test purchase and Brevo's **Transactional > Logs**. An SMTP `250` means Brevo accepted the message, not that it arrived. [Brevo transactional logs](https://help.brevo.com/hc/en-us/articles/360021533839-Manage-your-transactional-logs-and-email-previews). See [Brevo sending limits](#brevo-sending-limits) for the shared allowance.

### 2. Fill in `.env.local`

```sh
git clone <this repo>
cd avantparking
npm ci
cp .env.example .env.local
```

| Variable | Where to find it |
| --- | --- |
| `DATABASE_FILE` | The SQLite file, created on first use. The Docker image sets `/data/app.sqlite`; mount a volume at `/data` or the data is lost with the container. |
| `DATABASE_URL` | Used only by the Supabase setup scripts. Supabase **Connect** > transaction pooler. Put your database password in it. |
| `DATABASE_URL_DIRECT` | Optional setup connection. Use Supabase **Connect** > session pooler. The direct address uses IPv6 by default. |
| `DATABASE_CA_CERT` | Optional custom CA in PEM format. Leave blank to use the bundled Supabase CA for Supabase database hosts. |
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase project URL. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase publishable key or legacy anon key. |
| `STRIPE_SECRET_KEY` | Stripe **Developers > API keys**. |
| `SMTP_LOGIN` | The shared Brevo SMTP login. |
| `SMTP_KEY` | The shared Brevo SMTP key. |
| `MAIL_FROM` | A sender address verified in Brevo. |
| `STAFF_EMAIL_DOMAIN` | Use `avantstay.com` in production. Blank allows any address for local database setup. |
| `STAFF_EMAIL_ALLOW` | Test sites only. Exact addresses allowed besides the domain, separated by commas, such as a tester's own inbox. Leave blank in production. Rerun `npm run setup` after changing it. |
| `STAFF_EMAIL` | Optional recovery email for an existing staff member or a legacy staff login. |
| `SUPABASE_SECRET_KEY` | Supabase **Project Settings > API Keys**. Use a secret key (`sb_secret_...`) or the legacy `service_role` key. Required only for the optional recovery email, never deployed. |
| `NEXT_PUBLIC_SITE_URL` | Leave empty the first time to use the Lightsail HTTPS address. See **Custom domain** below. |
| `AWS_REGION` | Optional AWS region. Defaults to `us-east-1`. |
| `LIGHTSAIL_SERVICE` | Optional Lightsail container service name. Defaults to `avantparking`. |
| `SUPABASE_ACCESS_TOKEN` | Supabase **Account > Access Tokens**. Lets setup configure Auth and staff email. Without it, setup prints manual steps. Required for live Stripe backup checks. |
| `SLACK_ALERT_WEBHOOK_URL` | Optional incoming Slack webhook URL for server failure alerts. |

Setup fills in the other secrets itself.

### 3. Run setup

```sh
npm run setup
```

Setup checks your settings and AWS access. It creates the Lightsail container service if needed and uses its HTTPS address unless you set your own. It saves the app secrets, configures the Stripe webhook, prepares the database and schedules the minute job in Supabase. It then deploys the app with the shared Brevo credentials. With `SUPABASE_ACCESS_TOKEN`, it also configures Supabase Auth as described below. Without it, setup prints the manual steps. If a step fails, fix what it reports and run setup again. If AWS reports that you are not signed in, run `aws login` first.

**Back up `.env.local`** somewhere private, such as a password manager, and never commit it. Setup recovers `PERMIT_LINK_SECRET` and `MAIL_SECRET_KEY` from the running Lightsail container if they are missing locally. Setup and deploy refuse changed values for these secrets.

`MAIL_SECRET_KEY` only encrypts saved Stripe keys. Keep it stable or those keys must be entered again.

### 4. Finish in the browser

1. If setup ran without `SUPABASE_ACCESS_TOKEN`, complete the manual Supabase steps below. Add the properties before staff sign up.
2. Open `/staff/signup`. Front desk setup has five screens: create account, property, lot, payments (Stripe), and sign. Confirm the work email, choose the property, enter lot capacity and rates, and connect Stripe. Staff can change their password and lot settings in **Settings**.
3. Buy one hour of parking with Stripe's test card `4242 4242 4242 4242` and check the confirmation email. Buy another hour on an iPhone with Apple Pay. In test mode Apple Pay charges nothing, even with a real card in the wallet. In Stripe under **Developers > Webhooks**, the delivery must show success (200). The permit can turn Active even when the webhook is broken, so check this.
4. Leave that permit alone until its reminder email arrives, about 30 minutes later with the default settings. That proves the scheduled job works.
5. Then extend it, cancel it and refund it from the staff dashboard.
6. Print the QR sign last, and scan it with a phone. Changing the address afterwards makes printed signs wrong.

### Custom domain

Do this before printing the QR sign. Create and validate a [certificate in Lightsail](https://docs.aws.amazon.com/lightsail/latest/userguide/amazon-lightsail-creating-container-services-certificates.html), then enable the custom domain on the container service. Add a DNS record that points the domain to the service.

Set `NEXT_PUBLIC_SITE_URL=https://your.domain` in `.env.local` and run `npm run setup` again. With `SUPABASE_ACCESS_TOKEN`, setup updates the Supabase **Site URL**. Otherwise, update it by hand. Delete the old address's webhook in Stripe.

### Supabase setup walkthrough

Supabase hosts the database and staff sign-in. `NEXT_PUBLIC_SUPABASE_ANON_KEY` accepts a publishable key or a legacy anon key. When `DATABASE_URL_DIRECT` is blank, setup uses `DATABASE_URL` for both.

Set `STAFF_EMAIL_DOMAIN=avantstay.com` in `.env.local`. Hosted setup defaults to this domain and deploys it to the app. Database setup writes the configured domain to `signup_policy` on each run. Setup also schedules `parking-every-minute`, which calls `/api/cron` with a secret saved in Supabase Vault.

With `SUPABASE_ACCESS_TOKEN` in `.env.local`, `npm run setup` enables sign-ups and email confirmation, installs the configured domain's signup hook, configures Brevo SMTP for staff emails, and sets the confirmation email template, Site URL and confirmation redirect URL.

Without the token, setup prints the manual steps. After migrations have run:

1. Under **Authentication > Hooks > Before User Created**, enable the hook and select the Postgres function `public.hook_staff_signup`.
2. Under **Authentication > Sign In / Providers**, enable **Allow new users to sign up** and email confirmation.
3. Under **Authentication > Email**, enable custom SMTP. Use `smtp-relay.brevo.com`, port `587`, `SMTP_LOGIN` as the username, `SMTP_KEY` as the password and `MAIL_FROM` as the sender address. Set the sender name to `Avant Parking`.
4. Under **Authentication > Email Templates > Confirm signup**, set the confirmation link to `<a href="{{ .SiteURL }}/staff/confirm?token_hash={{ .TokenHash }}">Confirm your email</a>`.
5. Under **Authentication > URL Configuration**, set **Site URL** to the app's HTTPS origin and add the app's `/staff/confirm` URL to the redirect URLs.

See the Supabase [sign-up hook](https://supabase.com/docs/guides/auth/auth-hooks/before-user-created-hook) and [email template](https://supabase.com/docs/guides/auth/auth-email-templates) guides.

Add each property before sharing the staff signup link. Use the property slug, display name and IANA timezone:

```sh
npm run property:add -- desert-villa "Desert Villa" America/Phoenix
```

Running the same command again leaves the existing property unchanged. The first staff member configures its lot after signup.

### Lightsail

The deployment builds a Docker image for `linux/amd64`, pushes it to Lightsail and starts a new deployment. Docker receives the three public app settings at build time. The deployment passes server secrets to the running container. Deployment waits for the new version to become active and checks `/api/health` on both the site address and the Lightsail address.

The scheduled job runs in Supabase through pg_cron and calls `/api/cron` every minute. It does not depend on the hosting provider.

## Stripe setup walkthrough

1. Use the Stripe account to take parking payments through hosted Checkout and refund card payments. Set the business name and logo in Stripe.
2. Open **Developers > API keys**. Put `sk_test_...` in `STRIPE_SECRET_KEY` for the initial setup. Use `sk_live_...` only when following [Go live](#go-live). The restricted equivalents are `rk_test_...` and `rk_live_...`.
3. For a restricted key, grant **Write** on **Checkout Sessions**, **Charges and Refunds**, and **Webhook Endpoints**. The app creates, retrieves and expires Checkout Sessions and creates, retrieves and lists refunds. Setup manages the webhook endpoint. Write includes read access. See [`.env.example`](.env.example).
4. Run `npm run setup`. It creates or updates `<site>/api/stripe/webhook` for the mode of your key and subscribes it to Checkout completion, Checkout expiry and refund events. When setup creates an endpoint, it saves the signing secret and endpoint ID to `.env.local`. The deployed app uses the signing secret to verify incoming events.
5. In test mode, buy one hour using `4242 4242 4242 4242`, a future expiry date and any three-digit CVC. Open **Developers > Webhooks**, select the app endpoint and open the delivery for the purchase. A `200` means the handler succeeded. Check this even if the permit already shows **Active**. The return page or scheduled job can settle the payment when the webhook fails. [Stripe test cards](https://docs.stripe.com/testing#use-test-cards).
6. Apple Pay and Google Pay: see step 3 of [How it works](#how-it-works).

## Go live

Review these before going live.

- Have the wording in the parking [Terms](app/(guest)/terms/page.tsx), [Privacy Policy](app/(guest)/privacy/page.tsx) and [Refund Policy](app/(guest)/refunds/page.tsx) reviewed before launch.
- Check the container logs in the Lightsail console. Set `SLACK_ALERT_WEBHOOK_URL` in `.env.local` to receive server failure alerts in Slack, including `mail_delivery_failed` for email delivery failures.
- Enable Supabase backups and wait for a completed backup, or enable Point-in-Time Recovery. Setup and deploy check this for a live Stripe key and require `SUPABASE_ACCESS_TOKEN`.

Then:

1. Test permits stay in the database. Active test permits use spaces, and test payments count as revenue. For a clean start, create a new Supabase project. Put its values in `.env.local`, keep the shared Brevo credentials and rerun setup. With `SUPABASE_ACCESS_TOKEN`, setup configures the new project's Auth and staff email. Otherwise, follow the manual steps above. Add the properties and complete front desk setup again. Pause or delete the old project. If you keep the same project, cancel every test permit and finish every test refund **before** switching keys.
2. Activate your Stripe account.
3. Open staff **Settings > Payments**, paste your live key (`sk_live_...` or `rk_live_...`), and save. Wait for **Can take payments**. Settings registers the live webhook. Do not replace `STRIPE_SECRET_KEY` to switch accounts. Setup refuses a different key when property 1 already has one.
4. Make one small real purchase and refund it from the staff dashboard.

## Deploy an update

Run `git pull` and `npm ci`. Run `npm run db:rehearse` before deployment. It applies the new migrations in a transaction, checks that every row is kept and that properties stay separate, then rolls back. If the rehearsal passes, run `npm run db:setup` when there are pending migrations, then run `npm run deploy`. For changes to the site address or Stripe webhook settings, rerun `npm run setup`.

## Day to day

- Staff create accounts at `/staff/signup`, confirm their work email, and select their property.
- To remove a staff member, delete their user in Supabase.
- Staff can change their password in **Settings**. If they forget it, set `STAFF_EMAIL` to their email, `STAFF_PROPERTY` to their property slug and `SUPABASE_SECRET_KEY` to the setup key, then rerun `npm run db:setup` for a new one-time link.
- Issue refunds from the staff dashboard. The app usually picks up a refund made in the Stripe Dashboard within a few minutes.
- Keep `PERMIT_LINK_SECRET` and `MAIL_SECRET_KEY` stable. Changing the first breaks existing permit links. The second only encrypts saved Stripe keys; changing it means entering those keys again.
- Add a new migration for a database change. Applied files in `supabase/migrations/` stay in place.

## Check your changes

```sh
npm run check
```

This runs the type check, the lint rules and the tests. GitHub runs the same command on each push.

App tests use a disposable SQLite file. `tests/db/` starts an embedded PostgreSQL for the old Supabase schema. See [test inventory and gaps](docs/testing/TESTS.md).

Vitest runs unit and server tests alongside a separate database project; a test file joins it by importing `tests/db/harness`. `npm run check:all` runs `npm run check` and the browser tests, as CI does. `npm run e2e` runs the browser tests with Playwright. Playwright starts its own local stack and requires its ports to be free. Run `npm run e2e:standalone` to build and test the standalone app. GitHub also builds the Docker image and runs the browser tests against the container.

The custom lint rules in `eslint.config.mjs` protect the conventions listed in `AGENTS.md`, such as updating open screens without refreshing, using the server clock in components, one wording home for guest errors, and one Supabase client.

## When something goes wrong

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Brevo reports `525 5.7.1 Unauthorized IP address`. | Brevo blocks unknown IPs for SMTP keys, and the sending IP is outside its allowed list. | In Brevo, open **Settings > Security > Authorized IPs** and turn off blocking of unknown IPs for SMTP keys. [Brevo SMTP troubleshooting](https://help.brevo.com/hc/en-us/articles/115000188150-Troubleshooting-Issues-with-Brevo-SMTP). |
| A guest or staff email does not arrive. | The shared SMTP credentials or sender may be wrong. Brevo can also rewrite an unverified sender address. | Check `SMTP_LOGIN`, `SMTP_KEY` and `MAIL_FROM` in `.env.local`, then rerun setup after correcting them. Check Brevo **Transactional > Logs** and Slack for `mail_delivery_failed`. Verify `MAIL_FROM` in Brevo. [Brevo transactional logs](https://help.brevo.com/hc/en-us/articles/360021533839-Manage-your-transactional-logs-and-email-previews), [Brevo sender rules](https://help.brevo.com/hc/en-us/articles/14925263522578-Comply-with-Gmail-Yahoo-and-Microsoft-s-requirements-for-email-senders). |
| Stripe shows webhook failures, but the permit is Active. | The guest's return page or the scheduled job may have settled the payment. | Open the failed delivery in Stripe, check the endpoint URL and signing secret, and check the Lightsail container logs for processing errors. Verify a webhook delivery returns 200. |
| A guest sees an Internal Server Error or an origin problem after the site address changes. | Next.js can reject a form when the browser origin and the host received by the server differ. If `NEXT_PUBLIC_SITE_URL` still has the old address, Checkout return links and the QR sign still point there. | Follow [Custom domain](#custom-domain). Set `NEXT_PUBLIC_SITE_URL` to the new HTTPS address and rerun `npm run setup`. Without `SUPABASE_ACCESS_TOKEN`, update the Supabase Site URL by hand. [Next.js origin checks](https://nextjs.org/docs/app/api-reference/config/next-config-js/serverActions). |
| The guest sees a prompt that the extension price or time changed. | The latest quote has a different total or an expiry more than two minutes from the one on the form. | Review the updated expiry and total, then select **Confirm updated quote**. |
| Setup cannot connect to Supabase. | The direct address may require IPv6. The pooler address may be wrong, or unescaped password symbols may break the URL. | Copy the transaction pooler address to `DATABASE_URL` and the session pooler address to `DATABASE_URL_DIRECT`. Use a database password made of letters and numbers, then rerun setup. [Supabase connection modes](https://supabase.com/docs/guides/database/connecting-to-postgres). |
| A staff member cannot sign in and sees a request to confirm their email. | They have not confirmed their work email. | Use the confirmation link in their email. If it does not arrive, check the shared Brevo setup and Supabase Auth settings above. |
| A staff member forgot their password or the link expired. | The staff member needs a fresh recovery link. | Set `STAFF_EMAIL` to their email, `STAFF_PROPERTY` to their property slug and `SUPABASE_SECRET_KEY` to the setup key in `.env.local`, then run `npm run db:setup` again. It prints a new one-time set-password link. Send it to them. |
| Buttons fail or scripts are blocked when opening the dev server on a Wi-Fi or LAN address. | In development, Next.js can block requests to scripts from an origin it does not allow. | On the machine running the dev server, open the app using `localhost`. [Next.js development origins](https://nextjs.org/docs/app/api-reference/config/next-config-js/allowedDevOrigins). |

## Brevo sending limits

Sending limits depend on your [Brevo plan](https://www.brevo.com/pricing/). All properties share one allowance for guest emails and staff emails, including Supabase Auth emails.

## Known limitations

- Unauthenticated holds can temporarily fill capacity. There is no guest identity verification or hold-abuse protection.
- Hold replacement can reveal a matching plate and email registration and invalidate its pending Checkout. See the test inventory.
- On the one autumn night when clocks go back, staff cannot pick the second 1:00 to 2:00 hour for a manual extension. Pick 2:00 or later.
- If Stripe is slow or unreachable right after a payment, a guest who books the same car again can receive a second charge. The app automatically refunds the extra payment when it settles.
- Extensions charge current rates. Original orders retain their purchased rates.
- Capacity counts authorized permits and holds, not physical vehicles. There is no gate or occupancy sensor integration.
- SMTP has no provider deduplication guarantee. A crash after sending but before recording success can resend an email.

To cut off someone who left, run `npm run staff:remove -- <email>`. It deletes their login and staff row, keeps the permits and refunds they handled, and prints the property. If they come back, they sign up again at /staff/signup. Settings uses **Longest stay (hours)** for the hourly maximum; guests choose any length in 15-minute steps from one hour up to it. The dashboard shows Active permits, Available permits and Collected, with Today, Last 7 days, Last 30 days and This month calculated in the property time zone.
