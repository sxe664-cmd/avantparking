# Avant Parking: worker rules

Single-hotel parking registration and payment app. One Next.js app. Stripe test and live modes supported.

## Read first
- `docs/CONTRACT.md`: data shapes, state machines, interfaces, ownership. Authoritative.
- Make the smallest complete change (the `ponytail` skill, if installed).
- P-stack skills, if installed. Apply
  `principle-prove-it-works` and `principle-fix-root-causes` always;
  `principle-type-system-discipline` and `principle-boundary-discipline` for server code;
  `principle-experience-first` for UI; `principle-test-behavior-not-implementation` for tests.

## Hard rules
- Edit only the paths your assignment owns. Other workers edit this same directory right now.
- Never run git (the sandbox cannot write `.git`). Never run `next build` or `next dev` unless
  your assignment says you are the only worker running.
- Do not edit `package.json` unless your assignment owns it. Report a missing dependency instead.
- Finish within 8 minutes. The process is killed at 10. Write files early.
- Never fabricate results. Report PASS, FAIL or UNVERIFIED with the command you ran.
- No secrets in files. No new architecture docs.

## Map
- `app/` routes. `components/` UI (`components/ui` is shadcn). `lib/` shared pure code.
  `lib/server/` server-only services. `supabase/` SQL. `drizzle/` SQLite schema, not used by the app yet. `tests/` vitest and e2e.
  `docs/testing/TESTS.md` test inventory.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->

## Rules and what enforces them

Based on payment review findings and corrections in commits `e1df7de`, `f19fe2f`, and `b11b7a0`. References below exist; listing a check does not claim it was run. `npm run check` runs the lint rules and tests locally and in `.github/workflows/check.yml`.

| Rule | Enforcing check or gap |
| --- | --- |
| Reconcile interrupted settlements and refunds; preserve provider IDs and recover without duplicate money movement. | `tests/server/checkout.test.ts`: `refunds a late payment exactly once after replaying an interrupted settlement with a full lot`; `recovers a staff reservation interrupted before calling Stripe exactly once`; `finds a refund by metadata after a lost response even after the idempotency window`. `tests/server/review-money-probe.test.ts`: `returns the stored provider ID for a pending staff card refund`. |
| A new guest extension checkout first re-checks every earlier extension checkout of that permit that is not confirmed closed (`reserve_extension` returns them), so a paid but unsettled payment is settled instead of a second payable page opening. | `tests/server/checkout.test.ts`: `blocks a concurrent extension retry while settling a replaced payment`; `recovers a paid replaced extension after a retry fails to settle it`. `tests/db/transitions.test.ts`: `extension reservation returns pending and unclosed void sessions and voids pending orders`. Expiry failure on a still-open session continues by design (`checkout.test.ts` initial-booking case): **NOT ENFORCED**. |
| Keep capacity decisions in the shared SQL occupancy functions; do not duplicate the rule in callers. | `tests/db/transitions.test.ts`: `many separate connections cannot reserve beyond capacity`; `expired permit with pending extension still occupies exactly one slot`. `tests/server/staff.test.ts`: `capacity counts distinct permits and clamps available when capacity is reduced`. Single-owner/no-duplication rule: **NOT ENFORCED**. |
| A migration that adds a table, view, sequence or function takes back Supabase's default grants to `anon` and `authenticated`, and enables row level security on tables. | `tests/db/exposure.test.ts` |
| A migration never deletes or overwrites the saved Brevo account; staff set up email once. | `tests/db/mail-account-survives.test.ts`: `preserves the saved Brevo account across migrations after 0013` |
| E2e must own its local stack and reject occupied ports rather than drive another app. | `tests/e2e/local-stack.check.ts` asserts occupied IPv4/IPv6 ports are rejected without stopping existing listeners; `playwright.config.ts` sets `reuseExistingServer: false` and uses the shared stack URL. |
| Show plain-English validation and status labels, never raw schema errors or internal `void`. | `tests/unit/validation.test.ts`: `covers empty and garbage input for %s` rejects raw schema wording. `tests/e2e/parking.spec.ts`: `staff vehicle correction, manual and complimentary, extension, refund, cancellation, revenue` asserts `Not paid` in the filter, row, and detail dialog. |
| Guest failure wording lives only in `expectedReservationErrors` in `lib/server/checkout.ts`. | Lint in `eslint.config.mjs` rejects a written-out `AppError` message in that file. `tests/unit/reservation-errors.test.ts` checks that guest reservation SQL refusal codes have entries. |
| A rule about who may hold a permit is enforced where permits activate (`settle_order`), not only where booking starts. | `tests/db/transitions.test.ts` duplicate settlement cases. Other future rules: **NOT ENFORCED**. |
| Nobody is asked for a phone number, room number or vehicle color, and no screen or email shows them. The footer under "Need a hand?" has no policy links. | The `Permit` types in `lib/types.ts` have no room, color or phone, so code that reads them does not compile. `tests/unit/validation.test.ts`: `asks guests for plate, make and email only, and ignores anything else they send`. `tests/server/notifications.test.ts`: `confirmation email never shows a room or color stored on an older permit`. Database reads that reach a browser name their columns with `PERMIT_COLUMNS` in `lib/server/permit-columns.ts`; `tests/server/staff.test.ts`: `staff screens never receive the room, color or phone stored on an older permit`. `tests/e2e/parking.spec.ts` checks the guest form, the staff screens and the footer. |
| Open screens update by themselves without refreshing the page. | Lint rejects `.refresh()`. `tests/e2e/parking.spec.ts`: the open-dashboard journeys. `app/staff/(app)/layout.tsx` exports `dynamic = "force-dynamic"`. |
| Staff page segments have a `loading.tsx` in the same segment or an ancestor below `app/staff` (except public sign-in and password setup). | `local/staff-loading` in `eslint.config.mjs`. |
| Staff use a verified email on the configured domain and belong to at most one property. Members without settings resume lot setup. | `tests/db/staff-signup.test.ts`, `tests/server/staff-password.test.ts`, `tests/server/staff-signup.test.ts`, `tests/server/staff-onboarding.test.ts`, `tests/e2e/parking.spec.ts`. |
| Time shown on screen follows the server clock. | Lint rejects `new Date()` and `Date.now()` in `components/`. |
| Every test file runs under Vitest, with no folder list to keep in sync. A test that starts a database runs with the database project's timeouts. | `vitest.config.ts` includes `{app,components,lib,scripts,tests}/**/*.test.{ts,tsx}` and puts every file importing `tests/db/harness` in the database project. Lint rejects `node:test` imports. |
| The fake Brevo account is defined once, in `tests/e2e/local-stack.ts` (`fakeMail`). | Lint rejects a copy of the fake key or login anywhere else in `tests/`, `scripts/` or `app/**/*.test.ts`. |
| The permit page uses `referrer: "same-origin"`, never `no-referrer`. A form posted before the page scripts run must still work, and other sites must not see the permit address. | Lint rejects `no-referrer` in `app/` and `lib/`. `tests/e2e/parking.spec.ts`: `a guest who taps before the page scripts run still reaches checkout, and the permit address stays private`. |
| Staff and guest text says what to do in plain words, never a developer command such as `npm run` or a span in backticks. Commands go in `README.md`. | Lint rule `local/plain-words` in `eslint.config.mjs` for `app/` and `components/` (test files excluded). |
| Browser tests find the app's own alert with `appAlert(page)`. Next's route announcer is also `role="alert"` once scripts run. | Lint rule `local/app-alerts` in `eslint.config.mjs` rejects `getByRole('alert')` in `tests/e2e/`. |
| Each local provider fake returns fields and types observed from the real service and includes the fields the app reads. | `tests/contracts/provider-shapes.test.ts` checks the Supabase Auth and Stripe HTTP responses and Stripe's signed checkout webhook. Run `node --require ./scripts/local-runtime.cjs --import tsx scripts/record-provider-shapes.ts` after Supabase changes and add `--stripe` for Stripe. The Stripe command uses a test key and writes to `tests/contracts/stripe/`. The contract fails for missing Stripe fixtures used by the fake. The fake sends only the `checkout.session.completed` webhook; other recorded event shapes apply once it sends them. `refund.failed` has no real sample yet: **NOT ENFORCED**. |
| One Supabase client, in `lib/supabase/client.ts`. | Lint rejects other `@supabase` imports. `tests/server/supabase-fetch.test.ts`. |
| Database TLS options come from one function; a fresh Supabase project connects with no certificate pasted | Lint restricts direct `DATABASE_CA_CERT` property access to `lib/database-tls.ts`. `tests/server/setup-supabase.test.ts` checks the bundled CA subject for pooler and direct connections, custom overrides, Node trust and loopback. `tests/server/setup.test.ts` checks the preflight TLS error code and redaction. |
| A payment's outcome never depends on one webhook or on the guest coming back. | `tests/server/payment-invariants.test.ts` |
| Let pending DB operations finish before reset/teardown and allow DB tests time under load. | `tests/db/transitions.test.ts` drains `previousTest` before reset/teardown and uses `finishTogether`; `vitest.config.ts` gives the database project 30-second test and 120-second hook timeouts. `tests/db/harness.test.ts` checks that a connection error during shutdown is ignored and any other is raised. Load-flakiness regression check: **NOT ENFORCED**. |
| Server failures use non-throwing, synchronous reportIncident logging with background delivery, context values only from fixed lists or bounded numbers (no exception text or free provider strings; the only code location is the `path:line` from `lib/server/source-location.ts`, which takes a path only from a source map our build wrote under `.next/server` or from a source file that exists, and never reads the message), outage-consistent repeat limits and retryable Slack claims. Expected guest refusals are excluded; every failed cron job and exhausted notification cause is reported. | `local/incident-reporting` in `eslint.config.mjs`; `tests/server/incident-regressions.test.ts`, `tests/unit/source-location.test.ts`, `scripts/check-image-source-maps.mjs` (CI container job: the built image must map a real error site to its source), `tests/server/incident-actions.test.ts`, `tests/server/incidents.test.ts`, `tests/db/incidents.test.ts`, and the real checkout/SMTP fault-injection cases in `tests/server/checkout.test.ts` and `tests/server/notifications.test.ts`. Tests drain background deliveries using `flushIncidents()`. |
| Each property sees only its own data. Queries go through `query()` inside `withProperty`, `withStaff` or a `lib/server/property-scope.ts` helper, which find the property from a trusted record, never the browser. | `tests/db/property-scoping.test.ts` (role, defaults, policies, no `id=1`); `tests/db/property-isolation.test.ts` (two properties through the real `query()`); lint limits `unscopedQuery` and `useTestProperty` imports. Every database test runs with properties 101 to 103 seeded, and the harness `pool` is under row level security (`tests/db/harness.ts`). Every SQL function that changes data refuses a superuser, a role that bypasses row level security, or a member of a table owner's role, such as Supabase's `postgres`: `property-isolation.test.ts` calls each as the owner. |
| SQLite code goes through `transaction()` in `lib/sqlite.ts`: one `BEGIN IMMEDIATE`, nothing awaited inside, `tx.now` as the only clock. Reads use plain table names; writes name `main.<table>`. | Views and triggers on the connection refuse another property's rows, `query()` refuses a `main.` read, and a failed statement saves nothing even when it is caught. Lint refuses other imports of `better-sqlite3`. `tests/sqlite/transaction.test.ts`; `tests/sqlite/schema.test.ts` has a failing bad write for every constraint and fails when a new one has none. |
| A guest page finds its property from its address `/<slug>` through `withPropertySlug`, or from a permit token; nothing else chooses the property, and a property address never takes an app path. | `tests/unit/property-slug.test.ts` (every top-level `app/` segment is in `RESERVED_SLUGS`), `tests/db/property-pages.test.ts` (the database refuses the same list), `tests/server/guest-property-pages.test.tsx`, `tests/unit/guest-actions.test.ts`, and the second-property journey in `tests/e2e/parking.spec.ts`. |
| Errors are thrown as error objects, so an alert can name the property it failed at. | `no-throw-literal` and `prefer-promise-reject-errors` in `eslint.config.mjs` for `app/`, `components/`, `lib/` and `scripts/`. |
| A change to routes or pages runs the browser tests before it is called done. | The `e2e` job in `.github/workflows/check.yml`; locally `npm run check:all`. |
| Migrations are rehearsed on the real database before a production deploy, with nothing changed. | `npm run db:rehearse` (`scripts/rehearse-migrations.ts`); `tests/server/rehearse-migrations.test.ts` checks it reports a failing migration, cannot be made to commit, checks production against the separation design rules in `scripts/property-separation.ts` (the same rules `tests/db/property-scoping.test.ts` applies), catches a leak between properties, and always rolls back. Setup and the rehearsal both run migrations through `runMigration`, where Postgres refuses transaction control inside a file. Running it before a deploy: **NOT ENFORCED**, a README step. |
| Every setting the app reads at runtime reaches the hosted container; setup and deploy share one list. | `runtimeVars` in `scripts/hosting.ts`; `tests/unit/runtime-vars.test.ts` scans `app/`, `lib/` and `components/` for `process.env` reads. |
| A deploy never rotates `PERMIT_LINK_SECRET` or `MAIL_SECRET_KEY`, never prints a setting, and a live Stripe key needs Supabase backups on. | `tests/server/deploy.test.ts`, `tests/server/setup.test.ts`, `tests/server/supabase-backups.test.ts`. Real AWS behavior: **NOT ENFORCED** until a deploy runs. |
