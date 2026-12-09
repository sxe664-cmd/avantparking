import { readdir, readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { expectedReservationErrors } from "../../lib/server/checkout";

it("has guest wording for every reservation refusal code", async () => {
  const migrations = new URL("../../supabase/migrations/", import.meta.url);
  const functions = ["reserve_permit", "reserve_guest_permit", "reserve_extension"];
  const definition = /\bcreate\s+(?:or\s+replace\s+)?function\s+(?:public\s*\.\s*)?(reserve_permit|reserve_guest_permit|reserve_extension)\s*\([^$]*\$\$([\s\S]*?)\$\$/gi;
  const bodies = new Map<string, string>();

  for (const file of (await readdir(migrations)).filter((name) => name.endsWith(".sql")).sort()) {
    const sql = await readFile(new URL(file, migrations), "utf8");
    for (const [, name, body] of sql.matchAll(definition)) bodies.set(name.toLowerCase(), body);
  }

  for (const name of functions) {
    const body = bodies.get(name);
    if (body === undefined) throw new Error(`Missing migration definition for ${name}`);

    for (const [, code] of body.matchAll(/\braise\s+exception\s+'([^']*)'(?!')/gi)) {
      if (!/^[a-z][a-z0-9_]*$/.test(code)) continue;
      expect.soft(
        Object.hasOwn(expectedReservationErrors, code),
        `${name} raises ${code}: add guest wording to expectedReservationErrors in lib/server/checkout.ts`,
      ).toBe(true);
    }
  }
});
