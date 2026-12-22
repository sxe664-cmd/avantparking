# Contract

## Stack decisions
- Next.js App Router, TypeScript strict, Tailwind, shadcn/ui, Lucide, Geist.
- Database access: `pg` (node-postgres) with `DATABASE_URL`, calling SQL functions and plain
  parameterized SQL. No ORM. No supabase-js data access. Queries must work through Supabase's
  transaction pooler (no named prepared statements, no session state).
- Supabase: Postgres, Auth (staff only, `@supabase/ssr`), pg_cron + pg_net.
- Stripe hosted Checkout (cards only), Brevo SMTP through `nodemailer`, `qrcode`, `zod`, `date-fns-tz`.
- RLS enabled on every table. The property policy applies to `parking_app`, and the signup policy is readable by Supabase Auth. `anon`/`authenticated` get nothing; all data goes
  through the server. Function EXECUTE revoked from `public`.

## Money and time
- Integer cents. Currency USD. Server computes every price; client preview is display only.
- `lib/pricing.ts` is the one pure implementation used by both. Timestamps are `timestamptz`.
- `quote(settings, mode, quantity, start) -> { startsAt, endsAt, unitRateCents, amountCents }`.
  - `start` is floored to the minute.
  - Hourly quantity is elapsed minutes, from 60 through the largest configured quick pick
    (in hours) times 60, in 15-minute increments. `endsAt = start + quantity minutes`
    (DST safe). `unitRateCents` is the hourly rate and `amountCents = Math.round(unitRateCents * quantity / 60)`.
  - overnight: quantity = nights. Let d = local date of `start` in property timezone; if local
    time is before 06:00, d = d - 1. `endsAt = (d + quantity days) at checkout_time` local.
    While the elapsed coverage is less than 60 minutes, advance `endsAt` by one local calendar
    day at the same checkout time. The billed quantity stays the same.
    The amount is `quantity * unitRateCents`; the quantity must be in `overnightDurations`.
  - Disabled modes are rejected.
- `hourlyDurations` contains whole-hour quick picks up to 24 hours. The minimum card charge
  for the 60-minute hourly stay is $0.50, regardless of the configured quick picks.
- `checkout_time` must be 06:00..23:59.
- Extension: `quote` with `start` = current `endsAt` of the permit and **current** rates.
  The original purchase keeps the rate it was bought at (stored on its order).

## Tables
- `properties`: id integer identity primary key, slug text unique (lowercase letters and digits,
  with optional separating hyphens, 1 to 63 characters, never one of `RESERVED_SLUGS` in `lib/property-slug.ts`;
  `0023_property_pages.sql` refuses the same list), name text, timezone text, logo bytea and logo_type text
  (both null, or PNG, JPEG or WebP up to 256 KB; `npm run property:add -- … --logo <file>` sets it), created_at timestamptz.
  Migration `0016_properties.sql` seeds id=1 (slug `sense28`, name `Sense28`) with the existing settings timezone.
  `properties.name` is the only property name (`0019_property_name.sql`); the settings form saves it there.
- Every row in `settings`, `mail_account`, `staff`, `permits`, `orders`, `refunds`, `audit_events`,
  and `notifications` has a non-null integer `property_id` referencing `properties(id)`, defaulting to
  `current_property_id()`. The settings and mail account property IDs are unique, and their `id` equals `property_id`.
- Property scope (`0018_property_scoping.sql`): `current_property_id()` reads `app.property_id` and raises when it
  is unset. `query()` in `lib/db.ts` runs each statement in a transaction as role `parking_app` with that setting,
  so the `property_scope` row level security policy limits every table, and every function, to one property.
  Links between property rows include `property_id` (`0020_property_links.sql`). Supabase's `postgres` role bypasses
  row level security, so every SQL function that changes data starts with `require_property_scope()`, which refuses a
  superuser or a role that bypasses row level security (`0021_function_property_guard.sql`). Run them through the app.
  Requests get the property only from trusted records, in `lib/server/auth.ts` (`withStaff`: the staff row) and
  `lib/server/property-scope.ts` (permit token, Stripe session/payment/refund, `withPropertySlug` for the address `/<slug>`, the cron
  property list). `unscopedQuery()` runs as the owner across properties; lint limits it to those files and alerts.
  `incident_alert_limits` is keyed by `property_id` and written only by the alert code.
- `settings` (one row per property): capacity, hourly_rate_cents, nightly_rate_cents,
  hourly_enabled, overnight_enabled, hourly_durations int[], overnight_durations int[],
  checkout_time time, timezone text, reminder_minutes int, notify_expiring bool,
  notify_expired bool. New properties begin without settings. A member creates settings under the property scope, with capacity and rates from their form, timezone from the property, and defaults for durations, checkout at 11:00, reminders at 30 minutes and notification toggles. Concurrent setup submissions cannot overwrite an existing row.
- `mail_account` (one row per configured property): login, address, sender_name, reply_to text, password_ciphertext,
  updated_by, updated_at, delivery_failed_at timestamptz. The sender name defaults to the property name plus " Parking".
  Reply-To defaults to the sender address. Migration `0025_property_email.sql` adds nullable `reply_to` and
  `delivery_failed_at` columns and preserves saved credentials.
  New SMTP keys use AES-256-GCM with a fresh IV and the property ID and sender address as authenticated data.
  The server still reads legacy address-bound ciphertext. Saving a key writes the property-bound `v2:` format.
  A blank key keeps the saved ciphertext and requires the same sender address.
  `MAIL_SECRET_KEY` derives the encryption key and must remain stable. Staff reads never return the key.
  Saving a key or changing the SMTP login sets `delivery_failed_at` to the current time.
  A decryption or SMTP delivery failure also sets it. SMTP acceptance clears it.
  Delivery health updates apply only if the saved ciphertext and login still match the send.
  A failed health update logs a warning and does not change the delivery outcome.
- `signup_policy`: one row with boolean primary key `id=true` and nullable `email_domain`. NULL allows any email domain. Supabase Auth reads it through `hook_staff_signup(event jsonb)`, a STABLE function that returns a 403 refusal for email addresses outside the configured domain.
- `staff` (user_id uuid pk, email, name nullable for legacy members, property_id). A confirmed, signed-in user with an allowed email can join one property. The user_id primary key prevents a second membership. The row survives Auth user deletion to preserve history; `requireStaff` verifies the user with Supabase Auth.
- `permits`: id uuid, code text unique (short human reference), room, plate (new registrations,
  staff creates and corrections require 2–8 letters or numbers after uppercasing and removing
  whitespace and hyphens; legacy values remain readable), make, color, email, phone, mode `hourly|overnight`, status `pending|active|cancelled|void`,
  source `online|manual|complimentary`, starts_at, ends_at, created_by uuid, created_at,
  cancelled_at, cancel_reason. "Expired" is derived: active and ends_at <= now(). Never stored.
  Guest registration asks for plate, vehicle make and email. Staff permit creation asks for plate,
  email and an optional make. Room, color and phone are no longer collected or shown; they are
  stored as null, and older permits keep their stored values.
- `orders` (checkout intents and payment history): id, permit_id, kind `initial|extension`,
  method `stripe|offline`, quantity (minutes for hourly, nights for overnight), mode, unit_rate_cents, amount_cents, previous_ends_at,
  new_ends_at, status `pending|paid|void|refund_due`, hold_expires_at, stripe_session_id unique,
  stripe_payment_intent_id, paid_at, created_at, last_stripe_check_at, stripe_session_closed_at.
  Migration `0006_hourly_minutes.sql` multiplies existing hourly quantities by 60 and preserves
  their dates, rates, and amounts.
- `refunds`: id, order_id, amount_cents >0, status `pending|succeeded|failed`, stripe_refund_id
  unique, reason, staff_id (null = automatic or Stripe Dashboard), created_at, and stripe_idempotency_key for
  automatic requests interrupted before the refund reconciliation migration.
- `audit_events`: id, permit_id, actor (staff uuid text | 'system' | 'guest'), action,
  details jsonb, created_at. Every cancel, refund, manual/complimentary create, staff
  extension and vehicle correction writes one.
- `notifications`: id, permit_id, kind `confirmation|extension|expiring|expired`,
  dedupe_key unique, status `pending|sending|sent|failed`, attempts, next_attempt_at,
  locked_at, last_error, sent_at, created_at.

## Capacity (the core invariant)
A permit **occupies** a slot when any of: status=active and ends_at > now; status=pending with a
pending order whose hold_expires_at > now; it has a pending extension order whose
hold_expires_at > now. Count distinct permits. Every function that can add occupancy first locks
the settings row (`select ... for update`), then counts, then writes, in one transaction.
No over-capacity override. Lowering capacity below current use is allowed (available = 0).

## SQL functions (all state transitions live here)
- `reserve_permit(guest fields, mode, quantity, unit_rate, amount, starts_at, ends_at, hold_until)`
  -> permit_id, order_id, replaced_session_ids[]. Voids live pending holds with the same plate AND
  email first (email is compared case-insensitively and stored unchanged). Under the settings row lock, before replacing holds, rejects an active permit
  with `ends_at > now()` and matching plate AND case-insensitive email (`already_has_parking`). The
  guest is directed to add time from their permit on this phone or the confirmation email
  link, or ask the front desk. Expired, cancelled and void permits do not block booking;
  staff creation and extensions do not use this restriction. Raises `capacity_full`.
- `reserve_guest_permit(..., phone)` validates the required guest fields and calls the shared reservation
  function. Guests are not asked for a phone number, so the app passes null. A number that is passed
  must still be valid and is stored in the same transaction.
- `reserve_extension(permit_id, quantity, mode, unit_rate, amount, previous_ends_at, new_ends_at,
  hold_until)` -> order_id, replaced_session_ids[]. Only for active, unexpired permits
  (`not_extendable`); `previous_ends_at` must equal current (`stale_quote`).
  Voids pending extension orders for the permit. Returns recorded Stripe session IDs from
  pending extensions and from void extensions whose `stripe_session_closed_at` is null.
- `settle_order(order_id, stripe_session_id, payment_intent_id, amount_cents)` -> outcome
  `activated|extended|already_settled|refund_due`. Idempotent. Amount and session must match
  (raise otherwise). A pending or void order that was paid late is activated only if the permit
  is not cancelled, the resulting coverage is still valid, and (it still occupies or capacity
  is free); else `refund_due`. An initial order also returns `refund_due` if a different permit
  with the same plate and case-insensitive email is active with `ends_at > now()`, even with
  spare capacity. The existing automatic refund returns this duplicate payment; extensions
  and staff creation are unaffected.
  Extension applies `new_ends_at` if permit.ends_at = previous_ends_at, else adds
  (new_ends_at - previous_ends_at) to ends_at. Enqueues `confirmation:{order_id}` or
  `extension:{order_id}` in the same transaction. A superseded order can never apply twice.
- `void_order(order_id)`: pending -> void; initial order also voids a still-pending permit.
- `create_staff_permit(fields, source manual|complimentary, ..., amount_cents, staff_id)`:
  capacity checked, active immediately, paid `offline` order (amount 0 for complimentary), audit.
  Enqueues `confirmation:{order_id}` in the same transaction.
- `staff_extend(permit_id, new_ends_at, expected_ends_at, amount_cents, staff_id, note)`: audit;
  amount > 0 records a paid offline order. Capacity checked if the permit had expired.
  This desk adjustment accepts an explicit end time and amount. Hourly orders record the
  elapsed minutes added, rounded up for partial minutes, and the current hourly rate.
  Enqueues `extension:{order_id}`, or `extension:staff:{permit_id}:{epoch new ends_at}`
  when amount is zero and no order exists, in the same transaction.
- `cancel_permit(permit_id, reason, staff_id)`: audit; idempotent.
- `request_refund(order_id, amount_cents, reason, staff_id)` -> refund_id; locks order; raises
  `over_refund` if pending+succeeded+new > order amount. `ensure_auto_refund(order_id)` resumes
  an automatic refund awaiting a Stripe ID or reserves only the unreserved remainder. Returns null
  when pending and succeeded refunds cover the payment and no Stripe request needs retrying.
  `finish_refund(refund_id, status, stripe_refund_id)`
  stores the provider ID even while pending and ignores duplicate or stale refund updates.
- `enqueue_due_notifications()`: `expiring:{permit_id}:{epoch ends_at}` when active and
  now < ends_at <= now + reminder_minutes; `expired:{permit_id}:{epoch ends_at}` when active and
  ends_at in (now - 24h, now]. Respects the settings toggles. Also voids lapsed holds.
- `claim_notifications(limit)`: `for update skip locked`; due pending rows, and `sending` rows
  locked more than 10 minutes ago. Increments attempts. Max 5 attempts, then `failed`.
  `finish_notification(id, ok, error)` with backoff 1,5,15,60 minutes.

## Guest access
A server-set HttpOnly, SameSite=Lax cookie (Secure in production, path `/`, one-year lifetime) remembers up to five newest unique permit tokens when checkout starts.
The booking page verifies each token and offers only active/expiring permits and live payment holds; cookie or lookup failures never block booking or payment.
Permit link is `/p/{token}`, token = `{permitId}.{base64url HMAC-SHA256(permitId, PERMIT_LINK_SECRET)}`.
No token stored in the database. Verify with constant-time compare. Invalid token = 404. No lookup by plate, room
or email is exposed to guests.
Guest orders expose `refundedCents`, the sum of succeeded refunds for that order. Unapplied
payments show “Refund in progress” until the succeeded refunds cover the full amount.

## Payments
- Stripe session: `expires_at` = now + 31 min (Stripe's minimum requires at least 30 min); hold_until = now + 5 min for initial bookings and extensions at every property. The checkout job expires open sessions once their hold lapses, picking them up even if checked within the last two minutes. A check after the lapse returns to the normal two-minute retry interval until the session closes. `client_reference_id`
  and metadata carry order_id. Line item description includes the exact "valid until" local time.
- One function `settleCheckoutSession(sessionId)` retrieves the session from Stripe, requires
  `payment_status === 'paid'`, calls `settle_order`; on `refund_due` issues the Stripe refund with
  idempotency key `auto-refund:{refund_id}` for new reservations. Used by the reconciliation cron, webhook and by
  the return page, which first verifies the permit token and checks that the stored session
  belongs to one of the permit’s orders.
- If a replaced guest checkout cannot expire because it completed and was paid, release the new hold before settling the paid checkout. Extension retries recheck replaced sessions that are still recorded as unclosed. Refuse the new checkout with `already_has_parking` for initial bookings or `already_extended` for extensions only when the old permit is active and unexpired. Otherwise return `checkout_replaced` and reconcile any refund.
- Webhook `/api/stripe/webhook/<slug>` verifies the property signature on the raw body. The legacy `/api/stripe/webhook` is for property 1. Handles
  `checkout.session.completed` (settle), `checkout.session.expired` (void), and `refund.created`, `refund.updated`,
  `refund.failed`, and `charge.refund.updated` (reconcile staff, automatic, or Stripe Dashboard refunds).
  Checkout events without metadata.order_id are ignored with 200. Non-2xx on processing errors for our sessions.
- Stripe Dashboard refunds are recorded against the payment intent with reason `Refunded in Stripe` and no staff ID. Provider ID deduplicates created/updated/failed events; existing refund terminal-state rules apply. These failures do not count toward automatic-refund retry limits.
- Cron independently lists the Stripe refunds created in the last 40 days (a refund can bounce up to 30 days later) and records them through the webhook reconciliation path, within its shared deadline. Scan failures do not block other jobs or other refunds. Unknown payment intents and unmatched app refund metadata are ignored; metadata links in-flight app refunds to their reserved row. Unidentified legacy submissions defer external imports until recovery resolves them. More than 100 account refunds in this window, or an outage longer than seven days, requires manual reconciliation (a durable cursor is needed at higher volume).
- Cancel URL: `/p/{token}?checkout=cancelled` with "Resume payment" and "Release my space".

- Every minute cron reconciles at most ten pending or void Stripe checkouts, oldest checked first, claiming checks atomically. Checks run every two minutes, or on the first run after a hold lapses if the last check preceded the lapse. Paid complete sessions use the existing settlement and automatic refund path; expired sessions are voided and marked closed. Open sessions with void orders or lapsed holds are expired. Failed checks remain eligible for retry and do not block other orders. Jobs share a monotonic deadline and defer work when the remaining request/database budget is insufficient.

## Notifications
`/api/cron` (POST, `Authorization: Bearer CRON_SECRET`): enqueue, claim, send via Brevo SMTP with
a stable Message-ID derived from dedupe_key, then finish. SMTP has no provider deduplication guarantee.
A crash after acceptance but before recording success can resend the email. The database still keeps one notification event.
The job also runs best-effort after a settlement. Skip (mark
sent with last_error='skipped: stale') an `expiring` notice whose permit was extended, cancelled,
or has already expired.

Each send uses the current property's Brevo account, sender name, sender address, and Reply-To.
Saving email settings sends a test email to the signed-in staff member. A failed test leaves the saved settings
in place and returns the error. Staff can retry with the saved credentials. SMTP acceptance confirms health.
Staff validation refusals, including a missing required key, do not alert Slack.
Permanent SMTP authentication or sender refusals during staff tests do not alert Slack.
SMTP outages during staff tests and SMTP failures during guest or joined email delivery alert Slack as `mail_delivery_failed`.
Unreadable saved credentials or account queries alert as `mail_account_unreadable`.
Unexpected settings save failures alert as `settings_save_failed`.
Exhausted guest notification retries alert as `notification_gave_up`.

## Environment (`.env.example`)
NEXT_PUBLIC_SITE_URL, DATABASE_URL, NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY,
STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, MAIL_SECRET_KEY, PERMIT_LINK_SECRET,
CRON_SECRET, STAFF_EMAIL_DOMAIN (bare domain, production `avantstay.com`; NULL for unrestricted local setup). `MAIL_SECRET_KEY` must have at least 32 characters. Brevo credentials are saved through staff Settings.
`STRIPE_SECRET_KEY` accepts `sk_test_`, `rk_test_`, `sk_live_` and `rk_live_` keys. For a restricted key, grant
**Write** on **Checkout Sessions** (create, retrieve, expire) and **Charges and Refunds**
(create, retrieve, list refunds). Write includes read access. The app uses the PaymentIntent ID
from Checkout when calling the Refunds API. Webhook signature verification uses
`STRIPE_WEBHOOK_SECRET` locally.
Test only: STRIPE_API_BASE (honoured only for `sk_test_` and `rk_test_` keys; any non-empty value with a live key is a configuration error), SMTP_HOST, SMTP_PORT.
SMTP overrides work only for loopback hosts. Otherwise delivery uses `smtp-relay.brevo.com:465` with TLS.
Missing configuration must produce a clear error, never a fake success.

## Routes
`/<slug>` guest registration for one property; its sign's QR code encodes `NEXT_PUBLIC_SITE_URL + "/<slug>"`.
`/<slug>/terms`, `/<slug>/privacy` and `/<slug>/refunds` name that property as the operator. `/<slug>/logo` serves its logo.
`/`, `/terms`, `/privacy` and `/refunds` list the live properties (those with lot settings saved) with their logos,
each linking to its own page. The printed sign shows the address under its QR code.
The guest picks the property by its address. The registration action takes the slug bound by the page and resolves it
again on the server. A guest who edits the request to send another slug books that property at its own prices, lot and
Stripe account, because the quote, lot and payment all run in that property's scope. Only their own page may show that
quote in the first property's timezone; Stripe shows the real price before payment. A wrong or reserved address is an expected refusal, not an alert.
`/p/[token]` permit status and extension; the token finds the property, and its links go back to `/<slug>`. `/api/stripe/webhook`, `/api/cron`.
`/staff/login`, `/staff/signup`, `/staff/confirm?token_hash=…`, and `/staff/set-password?token_hash=…` are public. The dashboard at `/staff`,
`/staff/settings`, and `/staff/signage` (print) require staff access.
Protected staff pages and actions call `requireStaff()`; the proxy refreshes the session and redirects.

Staff sign up with name, work email and password of at least eight characters. The signup action checks the configured domain before calling Supabase. The Auth hook enforces the same rule for direct signup requests. The confirmation route verifies the email token before publishing a session. A confirmed user without a membership goes to `/staff/setup` to select a property. The server reads membership identity from Supabase and checks the chosen property before inserting under `withProperty`. A member cannot switch properties. Members whose property lacks settings resume lot setup before dashboard access. Setup creates settings once under the membership's property scope.
When a new member joins a property with parking settings, the app emails the other staff at that property.
The joined email includes the property name, the new member's email, and their name if available.
The recipient query excludes the joiner's email case-insensitively. A repeat join sends no notice.
Email failure does not undo membership.

Staff may change their password in Settings by confirming their current password. The operator can issue a one-time recovery link with `npm run db:setup`; the recovery page verifies it on form submission and publishes a session only after password update and the staff authorization check.
## Server interface (`lib/server/`, types in `lib/types.ts`)
- `settings.ts`: getSettings(), updateSettings(input, staffId)
- `checkout.ts`: startCheckout(registrationInput) -> {url, token}; startExtension(token, quantity, mode) -> {url};
  getPermitByToken(token) -> GuestPermit|null; settleCheckoutSession(sessionId); releaseHold(token);
  resumeCheckout(token) -> {url}; runCheckoutJob(deadline) reconciles unsettled Stripe sessions
- `staff.ts`: getDashboard() -> {activeCount, capacity, available, expiringSoon, revenueTodayCents,
  held}; listPermits({q, status}); getPermitDetail(id) (orders, refunds, audit, notifications);
  createStaffPermit(input, staffId); updateVehicle(id, input, staffId);
  staffExtend(id, input, staffId); cancelPermit(id, reason, staffId); refundOrder(orderId,
  amountCents, reason, staffId); listPayments()
- `auth.ts`: requireStaff() -> {userId, email}; findStaff(userId) -> staff identity or undefined;
  passwordUpdateError(code) -> plain-English message for an Auth password-update failure.
- Staff password actions: setPassword(form) verifies the recovery token, updates the password, checks
  the staff authorization rules, and redirects. changePassword(previous, form) requires staff, checks the current
  password, and returns an action result without exposing provider errors.
- `notifications.ts`: runNotificationJob(deadline, limit?) using a monotonic deadline in milliseconds
- `mail-account.ts`: getMailAccount(), getMailAccountHealth(), saveMailAccount(input, staffId), sendAccountEmail(message), sendTestEmail(to)
- Expected user errors are thrown as `AppError(code, message)`; actions return
  `{ ok: false, error, fieldErrors? }` and never leak internals.
- Revenue today = paid order amounts with paid_at today (property timezone) minus succeeded
  refunds created today. `refund_due` amounts are not revenue.
- Validation: zod schemas in `lib/validation.ts`, shared by client and server.

## Staff dashboard
- The default permit filter is `now` ("Parked now"): active permits with `ends_at > now() - 24 hours`. An ended permit is hidden if the same plate has an active, unended permit.
- `now` and `active` sort by end time ascending; other filters sort newest first. An unfiltered search covers all statuses; an explicitly chosen status is respected.
- The permits table shares one browser timer anchored to the dashboard server timestamp. Active rows show time left, amber within the reminder window, or red elapsed overstay time. Other statuses have no countdown.
- The dashboard reads `GET /staff/dashboard-data` (staff only, same view as the page) every 30 seconds while visible and online, and at once on visibility or connectivity recovery. It never refreshes the page. A failed read keeps the list and says it is old. Open dialogs keep what was typed. The staff error page retries once that read succeeds.
- The dashboard data includes `mailHealthy`. It is true when the property has a saved SMTP key and
  `delivery_failed_at` is null. The dashboard shows a warning linking to email settings when false.
  Polling responses show or clear the warning on the open dashboard.
- A guest permit page reads `GET /p/{token}/status`, which returns only a fingerprint of what the page shows, and reloads once when it changes. With `session_id` it also confirms that permit's own unconfirmed checkout.
- Supabase answers 408, 429 and 5xx count as network failures, so they never end a staff session.

## Ownership
- C (data/payments): `supabase/`, `lib/server/` (except auth.ts), `lib/db.ts`, `lib/token.ts`,
  `app/api/`, `tests/db/`, `tests/server/`.
- A (guest): `app/(guest)/`, `components/guest/`.
- B (staff): `app/staff/`, `components/staff/`, `lib/server/auth.ts`, `lib/supabase/`, `middleware.ts`.
- Foundation (frozen after wave 1): `package.json`, configs, `app/layout.tsx`, `app/globals.css`,
  `components/ui/`, `lib/types.ts`, `lib/pricing.ts`, `lib/validation.ts`, `lib/format.ts`.

## Visual direction
Linear/Stripe restraint with boutique hospitality: near-white background, white surfaces, subtle
neutral borders, near-black primary button, restrained status colors, minimal shadow, Geist.
No gradients, glass, hero sections, decoration, nested cards, or dashboard sidebar. Compact top
navigation for staff. Touch targets at least 44px on guest screens. Capacity visuals describe
authorized permits, never physical occupancy.


## Property Stripe accounts

`stripe_accounts` has one row per `property_id`, with property-scoped row level security.
Columns are `property_id`, `secret_key_ciphertext`, `livemode`, `stripe_account_id`,
`charges_enabled`, `details_reason`, `webhook_endpoint_id`, `webhook_secret_ciphertext`,
`webhook_url`, `readiness_checked_at`, `updated_at` and `updated_by`.
Encryption uses AES-256-GCM and a key derived from `MAIL_SECRET_KEY`. Secret keys bind to
`stripe:{property_id}:secret-key`; webhook secrets bind to `stripe:{property_id}:webhook-secret`.
Staff status responses exclude ciphertexts and plaintext secrets.

Settings has a Payments section for saving test or live secret and restricted keys. It shows
the saved mode and whether guests can pay. After the first Stripe order, the property's Stripe account cannot change. Keys for the same account can be rotated. Staff contact support to switch accounts.
Each changed key emails every staff member of that property through its saved Brevo account.
The email identifies who changed it, the mode and the account restriction.
No Brevo account means no email. Delivery failure does not block saving.

A save pauses payments with `charges_enabled=false` and `details_reason='Webhook not registered yet'`
until webhook registration succeeds. Registration failure leaves that paused status visible in Settings.
The minute job retries missing webhooks and changed website addresses, then checks readiness.
It also checks Stripe readiness every six hours. Account update events refresh readiness.
Readiness cannot enable charges without a saved webhook endpoint and signing secret.
Guest checkout and extension refuse payments while charges are disabled.

Each property's webhook is `/api/stripe/webhook/<slug>`. It uses that property's saved signing
secret for account updates, checkout completion and expiry, and refund events.
The legacy `/api/stripe/webhook` route belongs only to property 1 and uses `STRIPE_WEBHOOK_SECRET`.
Keep it while older Stripe endpoints deliver there. Delete the legacy endpoint in Stripe once
the property's slug endpoint receives events, then remove the legacy route and secret configuration.

Stripe failures enter the incident reporter for Slack delivery. Unexpected checkout failures,
settlement failures, webhook processing failures, settings saves and webhook registration failures,
failed scheduled jobs, missing checkout sessions and checkout expiry failures are reported.
An account changing from charges enabled to restricted is reported once per transition.
Expected guest refusals and repeated account restriction events do not alert.
Failed and canceled Stripe refunds, including refused refund creation, report the property, order and refund IDs. Payment settlement,
webhook, refund, restricted account and missing checkout incidents also go to optional ALERT_EMAIL
through the property's Brevo account. Slack and email each use the same per-property, per-cause
30-minute repeat limit for recurring incidents. A refund entering failed status creates a durable
alert obligation identified by its refund ID. Each configured channel records successful delivery
in incident_alert_limits and the minute job retries outstanding deliveries. The guarantee starts
with migration 0033: refunds that failed before it are marked handled, so a deploy replays no alerts.
Email is skipped if the recipient or Brevo account is absent. A provider accepting a message
while its response is lost can cause a duplicate after recovery.
Every authorized cron run records its completion on each property. Health checks query the latest
finish across all properties at most once per minute per process and report one scheduled_job_missed
incident if it is older than three minutes, or if no finish exists after five minutes of process
uptime. The health response stays HTTP 200.

Setup seeds property 1 from `STRIPE_SECRET_KEY` only when no key is saved. The same key is a no-op.
A different environment key stops setup and directs staff to Settings. Going live requires saving
the live key in Settings and waiting for payments to be enabled.

Stripe account IDs are unique across properties. A non-null account ID cannot change once the property has any Stripe order, in any status. The database trigger takes the same settings row lock as checkout before checking orders. Same-account key rotation is allowed. Account events retrieve current readiness. Readiness writes compare the fetch start time against readiness_checked_at and discard older results. Only an accepted change from enabled to restricted reports an incident. Failed checks also advance readiness_checked_at, so paused lots wait five minutes before retrying. The minute job retrieves readiness and the saved webhook every five minutes while paused, or six hours while enabled. Deleted or disabled endpoints are replaced. Stripe job failures use `stripe_account`.

Staff access uses nullable staff.removed_at and retains historical staff rows. Active membership queries exclude removed rows. Setup must call joinStaffProperty({userId,email,name}) in the selected property scope with verified Auth identity, replacing direct membership insertion. It returns changed rows and atomically records staff_joined; repeated active joins change nothing. Settings, email saves and removals atomically record settings_saved, email_account_saved and staff_removed with staff actor, current property and null permit_id.

Removed staff cannot rejoin through setup. Only active staff at that property can restore access. Restoration records staff_restored with null permit_id. Staff access changes serialize on the property row. Self-removal and removing the last active staff member are refused. Staff email recipients exclude removed rows. First-time lot creation records settings_saved atomically.

Property setup completion is stored in `properties.setup_completed_at`. Migration 0034 completes properties with existing settings. New properties resume across browsers from saved state: property selection, lot, payments without a saved Stripe account, email without a saved mail account, then sign. Skip links open the next screen. Go to dashboard sets completion once for the whole property, including later members. Until then, signing in and opening the dashboard resume setup. A member who already saved the lot can still open Settings, Signage and permit actions directly: they act on their own property, and Settings holds the same Stripe and Brevo forms as setup.

Every property has a fixed five-minute payment window. The sign and guest registration page show "Pay within 5 minutes of parking." Staff cannot change it. Settings include optional lot_directions of at most 500 characters. The existing settings save and settings_saved audit event cover directions. Confirmation emails include directions as escaped text only when set.

## Guest terms acceptance
Initial online bookings require explicit acceptance of the current TERMS_VERSION in the server action. The shared terms template and version live in components/guest/quote-confirmation.ts. Bump the version and its text fingerprint together whenever terms change. Plates are kept for 13 months for parking records.
Migration 0035 adds nullable terms_version and terms_accepted_at to orders. New initial Stripe orders require both; old rows and offline staff orders remain valid. Reservation records the server timestamp in the same insert. Extensions require no acceptance and show no terms controls.

Staff pay links contain only plate and email query parameters on the normal property booking page. Each value is validated with the shared form rules; invalid values are ignored. Sending uses the authenticated staff property and its Brevo account, creates no permit or hold, and records pay_link_sent with null permit_id. Drivers choose duration, accept terms and pay normally. Links need no expiry.

Staff pay links require the shared checkout readiness check. Each property reserves at most 30 pay links per rolling hour from pay_link_sent audit events under the property row lock before email delivery. Failed or interrupted delivery consumes the allowance so retries cannot bypass the limit. Missing email configuration reserves nothing. Paused payment status retains the saved test or live mode.
