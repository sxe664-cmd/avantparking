# Avant Parking: worker rules

Single-hotel parking registration and payment app. One Next.js app. Test mode only.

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
