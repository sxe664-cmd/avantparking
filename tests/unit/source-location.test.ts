import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { quote } from "@/lib/pricing";
import { sourceLocation } from "@/lib/server/source-location";
import type { Settings } from "@/lib/types";

const root = process.cwd();
const disabledModeThrow = `lib/pricing.ts:${readFileSync("lib/pricing.ts", "utf8").split("\n").findIndex(line => line.includes('"This parking mode is disabled"')) + 1}`;
const withStack = (stack: string, message = "x") => Object.assign(new Error(message), { stack });
afterEach(() => vi.restoreAllMocks());

test("a real error thrown in our code names its file and line", () => {
  let error: unknown;
  try { quote({ hourlyEnabled: false } as Settings, "hourly", 60, new Date()); } catch (caught) { error = caught; }
  expect(sourceLocation(error)).toBe(disabledModeThrow);
});

test("frames in node_modules and the test file are skipped for the first frame in our code", () => {
  const stack = ["Error: x",
    `    at Stripe.request (${root}/node_modules/stripe/cjs/index.js:10:5)`,
    `    at test (${root}/tests/unit/source-location.test.ts:3:1)`,
    `    at quote (${root}/lib/pricing.ts:20:11)`].join("\n");
  expect(sourceLocation(withStack(stack))).toBe("lib/pricing.ts:20");
});

test("a frame written inside the message is never read", () => {
  const message = `guest@example.test\n    at injected (${root}/lib/server/checkout.ts:8:1)`;
  const stack = `Error: ${message}\n    at quote (${root}/lib/pricing.ts:20:11)`;
  expect(sourceLocation(withStack(stack, message))).toBe("lib/pricing.ts:20");
});

test.each([
  ["a file that does not exist", `${root}/app/privateplate.ts:8:1`],
  ["a line past the end of the file", `${root}/lib/pricing.ts:4242424242:1`],
  ["a file outside app, lib and components", `${root}/tests/unit/pricing.test.ts:1:1`],
  ["a path that leaves the project", `${root}/../guest@example.test/lib/x.ts:1:1`],
])("%s is never named", (_name, frame) => {
  expect(sourceLocation(withStack(`Error: x\n    at PRIVATEPLATE (${frame})`))).toBeUndefined();
});

test.each([
  ["a relative map source", "../../../lib/server/fake.ts"],
  ["a Turbopack project source", "turbopack:///[project]/lib/server/fake.ts"],
])("a built chunk maps back to our source through its map (%s)", (_name, source) => {
  const project = mkdtempSync(path.join(tmpdir(), "srcloc-"));
  const chunks = path.join(project, ".next", "server", "chunks");
  mkdirSync(chunks, { recursive: true });
  const chunk = path.join(chunks, "a.js");
  writeFileSync(chunk, "x");
  writeFileSync(`${chunk}.map`, JSON.stringify({ version: 3, sources: [source], names: [], mappings: "+EACA" }));
  vi.spyOn(process, "cwd").mockReturnValue(project);
  expect(sourceLocation(withStack(`Error: x\n    at ${chunk}:1:80`))).toBe("lib/server/fake.ts:2");
});

test("a map outside the built server folder is not trusted", () => {
  const project = mkdtempSync(path.join(tmpdir(), "srcloc-"));
  const chunk = path.join(project, "elsewhere.js");
  writeFileSync(`${chunk}.map`, JSON.stringify({ version: 3, sources: ["lib/server/fake.ts"], names: [], mappings: "+EACA" }));
  vi.spyOn(process, "cwd").mockReturnValue(project);
  expect(sourceLocation(withStack(`Error: x\n    at ${chunk}:1:80`))).toBeUndefined();
});

test("hostile errors return nothing and never throw", () => {
  expect(sourceLocation("Error: x\n    at y (lib/pricing.ts:1:1)")).toBeUndefined();
  expect(sourceLocation(Object.assign(new Error(), { stack: 123 }))).toBeUndefined();
  const hostile = new Error();
  Object.defineProperty(hostile, "stack", { get() { throw new Error(); } });
  expect(sourceLocation(hostile)).toBeUndefined();
});

test("the alert code's own frames are skipped", () => {
  const stack = `Error: x\n    at reportIncident (${root}/lib/server/incidents.ts:5:1)\n    at quote (${root}/lib/pricing.ts:20:11)`;
  expect(sourceLocation(withStack(stack))).toBe("lib/pricing.ts:20");
});

test.each([
  ["a named call", (file: string) => `at submit (${file}:20:5)`],
  ["an anonymous call", (file: string) => `at ${file}:20:5`],
])("a route group path with parentheses keeps its location (%s)", (_name, frame) => {
  const file = path.join(root, "app", "(guest)", "actions.ts");
  expect(sourceLocation(withStack(`Error: x\n    ${frame(file)}`))).toBe("app/(guest)/actions.ts:20");
});
