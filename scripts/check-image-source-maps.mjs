// Runs inside the built server image: proves a real error site in our code maps back to its source file,
// which is what lets alerts name the failing file and line. Usage: node check-image-source-maps.mjs [/app]
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { SourceMap } from "node:module";
import path from "node:path";

const root = path.join(process.argv[2] ?? "/app", ".next/server");
const marker = "This property does not recognize the paid checkout.";
const expected = "app/api/stripe/webhook/handler.ts";

const files = readdirSync(root, { recursive: true }).map(String).filter(file => file.endsWith(".js"));
const chunk = files.map(file => path.join(root, file)).find(file => readFileSync(file, "utf8").includes(marker));
if (!chunk) throw new Error(`No server file contains the webhook error "${marker}".`);
if (!existsSync(`${chunk}.map`)) throw new Error(`${path.relative(root, chunk)} has no source map in the image. Alerts cannot name a file and line.`);

const lines = readFileSync(chunk, "utf8").split("\n");
const line = lines.findIndex(text => text.includes(marker));
const entry = new SourceMap(JSON.parse(readFileSync(`${chunk}.map`, "utf8"))).findEntry(line, lines[line].indexOf(marker));
if (!("originalSource" in entry) || !entry.originalSource.endsWith(expected)) {
  throw new Error(`The webhook error maps to ${JSON.stringify(entry.originalSource ?? null)}, not ${expected}.`);
}
const maps = files.filter(file => existsSync(path.join(root, `${file}.map`))).length;
console.log(`Source maps ok: the webhook error maps to ${expected}:${entry.originalLine + 1}; ${maps} of ${files.length} server files have maps.`);
