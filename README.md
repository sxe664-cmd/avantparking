# Avant Parking

Single-hotel parking registration, Stripe Checkout, signed guest permit links, and a staff dashboard. Next.js on Vercel, Supabase Postgres and Auth, and Gmail SMTP.

## Try it without any accounts

Needs Node.js 24 or newer.

```sh
npm ci
npm run local-stack
```

This runs the app with a throwaway database and fake sign-in, payments and email. Open the address Next.js prints. Staff sign-in is `staff@example.test` with password `test-password`. No money moves and no email leaves your machine.

## Set up and deploy

Use a Stripe **test** key the first time.

### 1. Create the accounts

- **Supabase**: create a project. Under **Authentication > Users > Add user**, create your staff login. Under **Authentication > Sign In / Providers**, turn off **Allow new users to sign up**.
- **Stripe**: use an account that takes payments for parking only (other online payments on it would make the app's webhook fail), set its business name and logo (guests see them at checkout), and copy a test secret key (`sk_test_...`).
- **Vercel**: create an account. Business use needs a paid plan.
- **Gmail**: use a dedicated sending account, enable 2-Step Verification, and create an [app password](https://support.google.com/accounts/answer/185833?hl=en).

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
| `DATABASE_URL_DIRECT` | Supabase **Connect** > session pooler (or direct connection). Used for setup. |
| `DATABASE_CA_CERT` | Supabase **Database settings > SSL Configuration**. Paste the PEM if the connection fails certificate checks. |
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase project URL. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase anon (public) key. |
| `STRIPE_SECRET_KEY` | Stripe **Developers > API keys**. |
| `STAFF_EMAIL` | The staff login you created in step 1. |
| `NEXT_PUBLIC_SITE_URL` | Only for a custom domain (`https://...`). Add the domain to the Vercel project first. Otherwise setup uses the Vercel address. |

Setup fills in the other secrets itself.

### 3. Run setup

```sh
npm run setup
```

It checks your keys, links the Vercel project (signing you in if needed), generates the app secrets, creates the Stripe webhook, prepares the database and the reminder job, sends the settings to Vercel, and deploys. If a step fails, fix what it reports and run it again. If Vercel reports that you are not signed in, run `npx vercel@68 login` first.

**Back up `.env.local`** somewhere private, such as a password manager, and never commit it. Setup creates `PERMIT_LINK_SECRET` and `MAIL_SECRET_KEY` in Vercel once and never overwrites them, so a later run from another machine cannot break existing permit links or the saved Gmail password.

### 4. Finish in the browser

1. In Supabase, set **Authentication > URL Configuration > Site URL** to your app address.
2. Sign in at `/staff/login`. Under **Settings**, set capacity, rates, checkout time and timezone.
3. Save the Gmail address, sender name and app password, then send a test email.
4. Buy parking with Stripe's test card `4242 4242 4242 4242`. Check the confirmation email, then extend, cancel and refund it from the staff dashboard.
5. Wait for a reminder email to confirm the scheduled job works.
6. Print the QR sign last, and scan it with a phone. Changing the address afterwards makes printed signs wrong.

## Go live

Review these before going live.

- Have the wording in the parking [Terms](app/(guest)/terms/page.tsx), [Privacy Policy](app/(guest)/privacy/page.tsx) and [Refund Policy](app/(guest)/refunds/page.tsx) reviewed before launch.
- There are no error alerts. Failures only appear in Vercel logs.
- Check that your Supabase plan includes backups.

Then:

1. Test permits stay in the database: they use spaces and count as revenue. For a clean start, create a new Supabase project and put its values in `.env.local`. Otherwise cancel every test permit and finish every test refund **before** switching keys.
2. Activate your Stripe account.
3. Put your live key (`sk_live_...`) in `STRIPE_SECRET_KEY` and run `npm run setup`. It creates the live webhook.
4. Make one small real purchase and refund it from the staff dashboard.

To use a restricted key (`rk_test_` or `rk_live_`), grant **Write** on **Checkout Sessions**, **Charges and Refunds**, and **Webhook Endpoints**.

## Day to day

- **Deploy an update:** `git pull`, `npm ci`, `npm run setup`.
- **Add a staff member:** create the user in Supabase, set `STAFF_EMAIL` to their email, run `npm run db:setup`.
- **Reset a staff password:** the app has no reset screen. In the Supabase SQL editor run:
  ```sql
  update auth.users set encrypted_password = extensions.crypt('NEW-PASSWORD', extensions.gen_salt('bf')) where email = 'staff@example.com';
  ```
- **Refunds:** issue them only from the staff dashboard. Refunds made in the Stripe Dashboard are not tracked.
- **Secrets:** do not change `PERMIT_LINK_SECRET` (it breaks existing permit links) or `MAIL_SECRET_KEY` (you would have to save the Gmail password again).
- **Migrations:** never edit an applied file in `supabase/migrations/`. Add a new one.

## Check your changes

```sh
npm run test
npm run typecheck -- --incremental false
npm run lint
```

Database tests start a disposable embedded PostgreSQL. See [test inventory and gaps](docs/testing/TESTS.md).

## Gmail sending limits

A personal Gmail account can send up to [500 messages per day](https://support.google.com/mail/answer/22839?hl=en). Google Workspace has [account-specific limits](https://knowledge.workspace.google.com/admin/gmail/gmail-sending-limits-in-google-workspace). Confirmations, extensions, reminders and test messages share the limit.

## Known limitations

- Unauthenticated holds can temporarily fill capacity. There is no guest identity verification or hold-abuse protection.
- Hold replacement can reveal a matching plate and email registration and invalidate its pending Checkout. See the test inventory.
- Extensions charge current rates. Original orders retain their purchased rates.
- Capacity counts authorized permits and holds, not physical vehicles. There is no gate or occupancy sensor integration.
- SMTP has no provider deduplication guarantee. A crash after sending but before recording success can resend an email.
