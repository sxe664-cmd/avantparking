import { statSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTypeScript from "eslint-config-next/typescript";

// Each rule below stops a mistake this repo has made twice. The message says what to use instead.
const refresh = "A failed page refresh reloads the whole page and loses what was typed. Poll JSON with useJsonPolling from lib/use-json-polling.ts.";
const noRefresh = [
  { selector: "CallExpression[callee.property.name='refresh']", message: refresh },
  { selector: "VariableDeclarator[init.callee.name='useRouter'] > ObjectPattern > Property[key.name='refresh']", message: refresh },
];
const noReferrerCopy = "referrer: no-referrer makes a form posted before the page scripts run send Origin: null, and the server answers Internal Server Error. Use same-origin: it still keeps the address from other sites.";
const noNoReferrer = [{ selector: "Property[key.name='referrer'][value.value='no-referrer']", message: noReferrerCopy }];
const clock = "Device clocks are wrong on some phones and desks. Pass serverNow from the server and use startServerClock from lib/countdown.ts.";
const noDeviceClock = [
  { selector: "NewExpression[callee.name='Date'][arguments.length=0]", message: clock },
  { selector: "CallExpression[callee.object.name='Date'][callee.property.name='now']", message: clock },
];
const guestWording = {
  selector: "NewExpression[callee.name='AppError'][arguments.1.type=/Literal$/]:not([arguments.0.value=/^(configuration_error|payment_unpaid)$/])",
  message: "Guests only see messages listed in expectedReservationErrors. Add the code there and use it, or the guest gets a generic error.",
};

const fakeMailCopy = "Import fakeMail from tests/e2e/local-stack.ts. The fake mail server, the browser test and the unit tests must read one definition, or a stale copy keeps passing.";
const noFakeMailCopy = [
  { selector: "Literal[value=/^xsmtpsib-|smtp-brevo\\.example/]", message: fakeMailCopy },
  { selector: "TemplateElement[value.raw=/xsmtpsib-|smtp-brevo\\.example/]", message: fakeMailCopy },
];

const oneRunner = { name: "node:test", message: "Write tests with Vitest (import from \"vitest\"). npm test does not run node:test files, so they are silently skipped." };

const plainWords = {
  create(context) {
    function check(node, text) {
      if (typeof text === "string" && /npm run|npx |`[^`]+`/.test(text)) {
        context.report({ node, message: "Staff and guests see this text. Write what they should do in plain words; put commands in README.md." });
      }
    }
    return {
      Literal: node => check(node, node.value),
      TemplateElement: node => check(node, node.value.cooked ?? node.value.raw),
      JSXText: node => check(node, node.value),
    };
  },
};

const appAlerts = {
  create(context) {
    return {
      "CallExpression[callee.property.name='getByRole'][arguments.0.value='alert']"(node) {
        context.report({ node, message: "Next's route announcer is also role=alert. Use appAlert(page) from tests/e2e/parking.spec.ts." });
      },
    };
  },
};

const incidentReporting = {
  create(context) {
    return { "MemberExpression[object.name='console']:matches([property.name='error'],[property.value='error'])"(node) {
      context.report({ node, message: "Use reportIncident from lib/server/incidents.ts so failures reach Slack without guest data." });
    } };
  },
};
const staffRoot = join(import.meta.dirname, "app", "staff");
const staffLoading = {
  create(context) {
    return {
      Program(node) {
        for (let segment = dirname(context.physicalFilename); segment.startsWith(staffRoot + sep); segment = dirname(segment)) {
          if (statSync(join(segment, "loading.tsx"), { throwIfNoEntry: false })?.isFile()) return;
        }
        context.report({ node, message: "Add loading.tsx to this segment or an ancestor below app/staff so staff navigation shows feedback." });
      },
    };
  },
};

export default defineConfig([
  ...nextVitals,
  ...nextTypeScript,
  { plugins: { local: { rules: { "incident-reporting": incidentReporting, "staff-loading": staffLoading, "plain-words": plainWords, "app-alerts": appAlerts } } } },
  { files: ["app/**/*.{ts,tsx}", "lib/**/*.{ts,tsx}"], ignores: ["lib/server/incidents.ts", "**/*.test.*"], rules: { "local/incident-reporting": "error" } },
  { files: ["app/**/*.{ts,tsx}", "components/**/*.{ts,tsx}"], ignores: ["**/*.test.*"], rules: { "local/plain-words": "error" } },
  // A thrown string or number cannot carry the property it failed at, so its alert says "Unknown property".
  { files: ["{app,components,lib,scripts}/**/*.{ts,tsx}"], ignores: ["**/*.test.*"], rules: { "no-throw-literal": "error", "prefer-promise-reject-errors": "error" } },
  { files: ["tests/e2e/**/*.{ts,tsx}"], rules: { "local/app-alerts": "error" } },
  {
    files: ["{app,components,lib,scripts}/**/*.{ts,tsx}", "proxy.ts"],
    ignores: ["lib/database-tls.ts", "**/*.test.*"],
    rules: { "no-restricted-properties": ["error", {
      property: "DATABASE_CA_CERT",
      message: "Use databaseConnectionOptions from lib/database-tls.ts to select the database CA.",
    }] },
  },
  { files: ["app/**/*.{ts,tsx}", "lib/**/*.{ts,tsx}"], rules: { "no-restricted-syntax": ["error", ...noRefresh, ...noNoReferrer] } },
  { files: ["tests/**/*.{ts,tsx}", "scripts/**/*.ts"], ignores: ["tests/e2e/local-stack.ts"], rules: { "no-restricted-syntax": ["error", ...noFakeMailCopy] } },
  { files: ["app/**/*.test.{ts,tsx}"], rules: { "no-restricted-syntax": ["error", ...noRefresh, ...noFakeMailCopy] } },
  { files: ["components/**/*.{ts,tsx}"], rules: { "no-restricted-syntax": ["error", ...noRefresh, ...noDeviceClock] } },
  { files: ["lib/server/checkout.ts"], rules: { "no-restricted-syntax": ["error", ...noRefresh, guestWording] } },
  {
    files: ["app/staff/**/page.tsx"],
    ignores: ["app/staff/login/page.tsx", "app/staff/set-password/page.tsx", "app/staff/**/_*/**"],
    rules: { "local/staff-loading": "error" },
  },
  {
    files: ["next.config.ts"],
    rules: { "no-restricted-syntax": ["error", {
      selector: "Property:matches([computed=false][key.name='devIndicators'], [key.value='devIndicators']):not([value.type='Literal'][value.value=false])",
      message: "Set devIndicators to false so the Next.js development indicator stays hidden when idle.",
    }] },
  },
  {
    files: ["app/**/*.{ts,tsx}", "components/**/*.{ts,tsx}", "lib/**/*.{ts,tsx}", "proxy.ts"],
    ignores: ["lib/supabase/client.ts"],
    rules: { "no-restricted-imports": ["error", { paths: [oneRunner], patterns: [{
      group: ["@supabase/*"],
      message: "Use createSupabaseServerClient from lib/supabase/client.ts. A second client signs staff out when sign-in has a bad moment.",
    }] }] },
  },
  {
    // Same rule as above plus the property scope: this later block replaces it for these files.
    files: ["app/**/*.{ts,tsx}", "components/**/*.{ts,tsx}", "lib/**/*.{ts,tsx}", "proxy.ts"],
    ignores: ["lib/supabase/client.ts", "lib/db.ts", "lib/server/property-scope.ts", "lib/server/auth.ts", "lib/server/incidents.ts", "lib/sqlite.ts", "**/*.test.*"],
    rules: { "no-restricted-imports": ["error", { paths: [oneRunner], patterns: [{
      group: ["@supabase/*"],
      message: "Use createSupabaseServerClient from lib/supabase/client.ts. A second client signs staff out when sign-in has a bad moment.",
    }, {
      group: ["@/lib/db", "**/db"],
      importNames: ["unscopedQuery", "useTestProperty"],
      message: "Queries run under the request's property. Find a property with lib/server/property-scope.ts and use query() inside withProperty.",
    }, {
      group: ["@/lib/sqlite", "**/sqlite"],
      importNames: ["transactionAcrossProperties", "openDatabase"],
      message: "Use transaction() inside withProperty; initialize the database only in the server startup path.",
    }, {
      group: ["better-sqlite3", "drizzle-orm", "drizzle-orm/*"],
      message: "Use transaction() from lib/sqlite.ts. Another connection would skip the property guards and the write lock.",
    }] }] },
  },
  { files: ["tests/**/*.{ts,tsx}", "scripts/**/*.ts"], rules: { "no-restricted-imports": ["error", { paths: [oneRunner] }] } },
  globalIgnores([".next/**", ".npm-cache/**", ".worktrees/**", "artifacts/**", "out/**", "coverage/**", "playwright-report/**", "test-results/**", "next-env.d.ts"]),
]);
