---
name: verify
description: Launch the isolated Avant Parking fake local stack, drive full-stack Playwright journeys, and retain screenshots and side-effect evidence.
---

Automated: run npm.cmd run e2e with no manually started stack. Playwright uses reuseExistingServer: false and refuses an existing server. The spec first asserts the home page title is exactly "Avant Parking" before connecting to the database.

Manual: npm.cmd run local-stack launches a new SQLite file, Fake Supabase Auth, Fake Stripe, Fake SMTP and Next dev. Wait for Next Ready and HTTP 200 at http://localhost:4310/. Staff: staff@example.test / test-password; non-staff: outsider@example.test / test-password. These credentials work only against the fake.

Ports: app 4310, Auth 4311, Stripe 4312, SMTP 4313 (`ports.smtp`). The single definition is tests/e2e/local-stack.ts, shared by launcher, Playwright config and spec. Override with LOCAL_APP_PORT, LOCAL_AUTH_PORT, LOCAL_STRIPE_PORT, LOCAL_SMTP_PORT in the command's environment. Values must be distinct TCP ports. Before database startup the launcher checks IPv4 and IPv6 loopback and fails loudly if any port cannot bind. An unexpected Next exit, including exit code zero, makes the stack exit non-zero. Never kill processes to free ports; choose overrides instead.

Doctor: fetch the configured app URL, confirm title "Avant Parking", and read artifacts/local-stack.json; use only this instance's `databaseFile`. Do not drive two instances together. Run node --require ./scripts/local-runtime.cjs --import tsx tests/e2e/local-stack.check.ts for isolated socket checks without starting Next or Playwright.

Drive: tests use labelled fields and real forms, hosted fake checkout and signed webhooks. `tests/sqlite/sql.ts` opens the same file for preconditions and side-effect assertions; email bodies are captured in artifacts/emails.json, with event keys derived from Message-ID. The local stack sets SMTP_LOGIN, SMTP_KEY and MAIL_FROM for the env-based fake SMTP account before purchases. Use fake credentials only. SMTP retries can resend after a crash between send and marking sent; assert one database notification event rather than provider deduplication. Filter purchases with npm.cmd run e2e -- --grep "purchase".

Evidence: artifacts/screenshots contains full-page responsive captures; artifacts/playwright-report and artifacts/test-results contain failures/traces. artifacts/last-webhook.json records the actual signed callback response. Passing tests establish local behavior with external-service test doubles, not live provider integration or deployment.

Cleanup: Ctrl+C the launch terminal. The stack closes fake listeners and stops its ephemeral database; it does not kill processes. Keep artifacts. If a child remains running, choose another set of port overrides rather than terminating processes.
