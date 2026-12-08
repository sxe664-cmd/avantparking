# Avant Parking: worker rules

Single-hotel parking registration and payment app. One Next.js app. Stripe test and live modes supported.

## Read first
- `docs/CONTRACT.md`: data shapes, state machines, interfaces, ownership. Authoritative.
- `C:\Users\santi\.claude\skills\ponytail\SKILL.md`: apply to all work (smallest complete change).
- P-stack skills at `C:\Users\santi\.claude\skills\pStack\skills\<name>\SKILL.md`. Apply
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
  `lib/server/` server-only services. `supabase/` SQL. `tests/` vitest and e2e.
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

Based on payment review findings and corrections in commits `e1df7de`, `f19fe2f`, and `b11b7a0`. References below exist; listing a check does not claim it was run.

| Rule | Enforcing check or gap |
| --- | --- |
| Reconcile interrupted settlements and refunds; preserve provider IDs and recover without duplicate money movement. | `tests/server/checkout.test.ts`: `refunds a late payment exactly once after replaying an interrupted settlement with a full lot`; `recovers a staff reservation interrupted before calling Stripe exactly once`; `finds a refund by metadata after a lost response even after the idempotency window`. `tests/server/review-money-probe.test.ts`: `returns the stored provider ID for a pending staff card refund`. |
| Keep capacity decisions in the shared SQL occupancy functions; do not duplicate the rule in callers. | `tests/db/transitions.test.ts`: `many separate connections cannot reserve beyond capacity`; `expired permit with pending extension still occupies exactly one slot`. `tests/server/staff.test.ts`: `capacity counts distinct permits and clamps available when capacity is reduced`. Single-owner/no-duplication rule: **NOT ENFORCED**. |
| A migration that adds a table, view, sequence or function takes back Supabase's default grants to `anon` and `authenticated`, and enables row level security on tables. | `tests/db/exposure.test.ts` |
| E2e must own its local stack and reject occupied ports rather than drive another app. | `tests/e2e/local-stack.check.ts` asserts occupied IPv4/IPv6 ports are rejected without stopping existing listeners; `playwright.config.ts` sets `reuseExistingServer: false` and uses the shared stack URL. |
| Show plain-English validation and status labels, never raw schema errors or internal `void`. | `tests/unit/validation.test.ts`: `covers empty and garbage input for %s` rejects raw schema wording. `tests/e2e/parking.spec.ts`: `staff vehicle correction, manual and complimentary, extension, refund, cancellation, revenue` asserts `Not paid` in the filter, row, and detail dialog. |
| Guest failure wording lives only in `expectedReservationErrors` in `lib/server/checkout.ts`. A new database refusal gets a message there. | `tests/e2e/parking.spec.ts`: `a second booking for a car that already has parking says why` covers that one code. Other codes: **NOT ENFORCED**. |
| A rule about who may hold a permit is enforced where permits activate (`settle_order`), not only where booking starts. | `tests/db/transitions.test.ts` duplicate settlement cases. Other future rules: **NOT ENFORCED**. |
| The test database lacks what Supabase adds (`auth.users`, default grants). Behaviour that depends on them is tested with them created first. | `tests/db/exposure.test.ts` creates both. Other database tests do not: **NOT ENFORCED** there. |
| Render staff pages per request; the open dashboard must show new data by itself. | `tests/e2e/parking.spec.ts`: `the open dashboard shows new cars and time left by itself and keeps what staff type` (fails if a refresh returns stale data). The normal run uses the dev server. `app/staff/(app)/layout.tsx` exports `dynamic = "force-dynamic"`. |
| Let pending DB operations finish before reset/teardown and allow DB tests time under load. | `tests/db/transitions.test.ts` drains `previousTest` before reset/teardown and uses `finishTogether`; `vitest.config.ts` gives the database project 30-second test and 120-second hook timeouts. Load-flakiness regression check: **NOT ENFORCED**. |
