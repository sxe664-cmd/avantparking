import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTypeScript from "eslint-config-next/typescript";

// Each rule below stops a mistake this repo has made twice. The message says what to use instead.
const refresh = "A failed page refresh reloads the whole page and loses what was typed. Poll JSON with useJsonPolling from lib/use-json-polling.ts.";
const noRefresh = [
  { selector: "CallExpression[callee.property.name='refresh']", message: refresh },
  { selector: "VariableDeclarator[init.callee.name='useRouter'] > ObjectPattern > Property[key.name='refresh']", message: refresh },
];
const clock = "Device clocks are wrong on some phones and desks. Pass serverNow from the server and use startServerClock from lib/countdown.ts.";
const noDeviceClock = [
  { selector: "NewExpression[callee.name='Date'][arguments.length=0]", message: clock },
  { selector: "CallExpression[callee.object.name='Date'][callee.property.name='now']", message: clock },
];
const guestWording = {
  selector: "NewExpression[callee.name='AppError'][arguments.1.type=/Literal$/]:not([arguments.0.value=/^(configuration_error|payment_unpaid)$/])",
  message: "Guests only see messages listed in expectedReservationErrors. Add the code there and use it, or the guest gets a generic error.",
};

export default defineConfig([
  ...nextVitals,
  ...nextTypeScript,
  { files: ["app/**/*.{ts,tsx}", "lib/**/*.{ts,tsx}"], rules: { "no-restricted-syntax": ["error", ...noRefresh] } },
  { files: ["components/**/*.{ts,tsx}"], rules: { "no-restricted-syntax": ["error", ...noRefresh, ...noDeviceClock] } },
  { files: ["lib/server/checkout.ts"], rules: { "no-restricted-syntax": ["error", ...noRefresh, guestWording] } },
  {
    files: ["app/**/*.{ts,tsx}", "components/**/*.{ts,tsx}", "lib/**/*.{ts,tsx}", "proxy.ts"],
    ignores: ["lib/supabase/client.ts"],
    rules: { "no-restricted-imports": ["error", { patterns: [{
      group: ["@supabase/*"],
      message: "Use createSupabaseServerClient from lib/supabase/client.ts. A second client signs staff out when sign-in has a bad moment.",
    }] }] },
  },
  globalIgnores([".next/**", ".npm-cache/**", ".worktrees/**", "artifacts/**", "out/**", "coverage/**", "playwright-report/**", "test-results/**", "next-env.d.ts"]),
]);
