# Avant Parking

Single-hotel parking registration, Stripe Checkout, signed guest permit links, and a staff dashboard. Next.js on Vercel, Supabase Postgres and Auth, and Brevo SMTP.

## Try it without any accounts

Needs Node.js 24 or newer.

```sh
npm ci
npm run local-stack
```

This runs the app with a throwaway database and fake sign-in, payments and email. Open the address Next.js prints. Staff sign-in is `staff@example.test` with password `test-password`. No money moves and no email leaves your machine.

## Set up and deploy

Use a Stripe **test** key the first time. You need [Git](https://git-scm.com) and Node.js 24 or newer. On Windows, use **Command Prompt** and type `copy` where these steps say `cp` (PowerShell can block `npm`).

### 1. Create the accounts

- **Supabase**: create a project with a database password made of letters and numbers only (symbols break the connection addresses below). Under **Authentication > Users > Add user > Create new user**, create your staff login with **Auto Confirm User** on (the app cannot sign in an unconfirmed user). Under **Authentication > Sign In / Providers**, turn off **Allow new users to sign up**.
- **Stripe**: use an account that takes payments for parking only (other online payments on it would make the app's webhook fail), set its business name and logo (guests see them at checkout), and copy a test secret key (`sk_test_...`).
- **Vercel**: create an account. Business use needs a paid plan.
- **Brevo**: verify the sender in Brevo, then copy the SMTP login and create an SMTP key under Settings > SMTP & API. Use the SMTP key, not the API key. Turn off blocking of unknown IPs for SMTP keys under Settings > Security > Authorized IPs because Vercel has no fixed IP. Brevo may replace a free-mail sender address with its own until a domain is verified.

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
| `DATABASE_URL_DIRECT` | Supabase **Connect** > session pooler. Used for setup. (The direct connection only works on IPv6 networks.) |
| `DATABASE_CA_CERT` | Supabase **Database settings > SSL Configuration**. Paste the PEM if the connection fails certificate checks. |
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase project URL. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase anon (public) key. |
| `STRIPE_SECRET_KEY` | Stripe **Developers > API keys**. |
| `STAFF_EMAIL` | The staff login you created in step 1. |
| `NEXT_PUBLIC_SITE_URL` | Leave empty the first time; setup uses the Vercel address. See **Custom domain** below. |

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
3. Save the Brevo SMTP login, Brevo SMTP key, sender email and sender name, then send a test email.
4. Buy one hour of parking with Stripe's test card `4242 4242 4242 4242` and check the confirmation email. In Stripe under **Developers > Webhooks**, the delivery must show success (200). The permit can turn Active even when the webhook is broken, so check this.
5. Leave that permit alone until its reminder email arrives, about 30 minutes later with the default settings. That proves the scheduled job works.
6. Then extend it, cancel it and refund it from the staff dashboard.
7. Print the QR sign last, and scan it with a phone. Changing the address afterwards makes printed signs wrong.

### Custom domain

Do this before printing the QR sign. Add the domain to the Vercel project, wait until Vercel shows it as valid, set `NEXT_PUBLIC_SITE_URL=https://your.domain` in `.env.local`, and run `npm run setup` again. Then update the Supabase **Site URL** and delete the old address's webhook in Stripe.

## Go live

Review these before going live.

- Have the wording in the parking [Terms](app/(guest)/terms/page.tsx), [Privacy Policy](app/(guest)/privacy/page.tsx) and [Refund Policy](app/(guest)/refunds/page.tsx) reviewed before launch.
- There are no error alerts. Failures only appear in Vercel logs.
- Check that your Supabase plan includes backups.

Then:

1. Test permits stay in the database: they use spaces and count as revenue. For a clean start, create a new Supabase project (with a staff user and sign-ups turned off, as in step 1), put its values in `.env.local`, and after setup redo step 4: Site URL, settings and Brevo. Pause or delete the old project. Otherwise cancel every test permit and finish every test refund **before** switching keys.
2. Activate your Stripe account.
3. Put your live key (`sk_live_...`) in `STRIPE_SECRET_KEY` and run `npm run setup`. It creates the live webhook.
4. Make one small real purchase and refund it from the staff dashboard.

To use a restricted key (`rk_test_` or `rk_live_`), grant **Write** on **Checkout Sessions**, **Charges and Refunds**, and **Webhook Endpoints**.

## Day to day

- **Deploy an update:** `git pull`, `npm ci`, `npm run setup`.
- **Add a staff member:** create the user in Supabase (**Auto Confirm User** on), set `STAFF_EMAIL` to their email, run `npm run db:setup`.
- **Remove a staff member:** delete their user in Supabase.
- **Reset a staff password:** the app has no reset screen. Delete the user in Supabase, then add them again as above with a new password.
- **Refunds:** issue them from the staff dashboard. A refund made in the Stripe Dashboard is picked up within a few minutes.
- **Secrets:** do not change `PERMIT_LINK_SECRET` (it breaks existing permit links) or `MAIL_SECRET_KEY` (you would have to save the Brevo SMTP key again).
- **Migrations:** never edit an applied file in `supabase/migrations/`. Add a new one.

## Check your changes

```sh
npm run check
```

This runs the type check, the lint rules and the tests. GitHub runs the same command on each push.

Database tests start a disposable embedded PostgreSQL. See [test inventory and gaps](docs/testing/TESTS.md).

## Brevo sending limits

Sending limits depend on your [Brevo plan](https://www.brevo.com/pricing/). Confirmations, extensions, reminders and test messages share that allowance.

## Known limitations

- Unauthenticated holds can temporarily fill capacity. There is no guest identity verification or hold-abuse protection.
- Hold replacement can reveal a matching plate and email registration and invalidate its pending Checkout. See the test inventory.
- On the one autumn night when clocks go back, staff cannot pick the second 1:00 to 2:00 hour for a manual extension. Pick 2:00 or later.
- If Stripe is slow or unreachable right after a payment, a guest who books the same car again can receive a second charge; the extra payment is refunded automatically when it settles.
- Extensions charge current rates. Original orders retain their purchased rates.
- Capacity counts authorized permits and holds, not physical vehicles. There is no gate or occupancy sensor integration.
- SMTP has no provider deduplication guarantee. A crash after sending but before recording success can resend an email.
