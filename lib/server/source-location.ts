import { existsSync, readFileSync } from "node:fs";
import { SourceMap } from "node:module";
import path from "node:path";

// An alert may name a file only if our own build produced it: a source map from .next/server, or a source file on disk.
// That keeps guest data in an error message or a rewritten stack out of the alert.
const SOURCE = /^(app|lib|components)\/[\w\-./[\]()]+\.tsx?$/;
const SKIP = new Set(["lib/server/incidents.ts", "lib/server/source-location.ts"]);
const LOCATION = /^(.+):(\d+):(\d+)$/;
const maps = new Map<string, SourceMap | null>();
const lineCounts = new Map<string, number>();

function repoPath(file: string): string | undefined {
  const relative = path.relative(process.cwd(), path.resolve(file)).split(path.sep).join("/");
  return SOURCE.test(relative) ? relative : undefined;
}

function mapFor(file: string): SourceMap | null {
  if (!maps.has(file)) {
    const builtServer = path.join(process.cwd(), ".next", "server") + path.sep;
    let map: SourceMap | null = null;
    try {
      if (file.startsWith(builtServer) && file.endsWith(".js")) map = new SourceMap(JSON.parse(readFileSync(`${file}.map`, "utf8")));
    } catch { /* No map: the frame is not ours. */ }
    maps.set(file, map);
  }
  return maps.get(file) ?? null;
}

function onDisk(relative: string, line: number): boolean {
  const file = path.join(process.cwd(), relative);
  let count = lineCounts.get(file);
  if (count === undefined) {
    count = existsSync(file) ? readFileSync(file, "utf8").split("\n").length : 0;
    lineCounts.set(file, count);
  }
  return line >= 1 && line <= count;
}

function mappedSource(chunk: string, source: string): string {
  const project = /^(?:turbopack:\/\/\/\[project\]\/|webpack:\/\/[^/]*\/(?:\.\/)?)(.*)$/.exec(source);
  return project ? path.join(process.cwd(), project[1]) : path.resolve(path.dirname(chunk), source);
}

/** The first frame in our own code, as `path:line`, or undefined. Never throws. */
export function sourceLocation(error: unknown): string | undefined {
  try {
    if (!(error instanceof Error)) return undefined;
    const stack: unknown = error.stack;
    const message: unknown = error.message;
    if (typeof stack !== "string") return undefined;
    // The header is "Name: message"; skip as many lines as the message has, so text in the message is never read as a frame.
    const headerLines = typeof message === "string" ? message.split("\n").length : 1;
    for (const text of stack.split("\n").slice(headerLines)) {
      const frame = text.trim();
      if (!frame.startsWith("at ")) continue;
      // "at fn (path:1:2)" or "at path:1:2"; route group folders put parentheses in the path itself.
      const call = frame.slice(3);
      const open = call.indexOf(" (");
      const match = LOCATION.exec(open >= 0 && call.endsWith(")") ? call.slice(open + 2, -1) : call);
      if (!match) continue;
      const file = path.resolve(match[1].replace(/^file:\/\/\/?/, ""));
      const line = Number(match[2]);
      const map = mapFor(file);
      if (map) {
        const entry = map.findEntry(line - 1, Number(match[3]) - 1);
        if (!("originalSource" in entry)) continue;
        const source = repoPath(mappedSource(file, entry.originalSource));
        if (source && !SKIP.has(source)) return `${source}:${entry.originalLine + 1}`;
        continue;
      }
      const source = repoPath(file);
      if (source && !SKIP.has(source) && onDisk(source, line)) return `${source}:${line}`;
    }
  } catch { /* Location is optional. */ }
  return undefined;
}
