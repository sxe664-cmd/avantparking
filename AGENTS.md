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

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
