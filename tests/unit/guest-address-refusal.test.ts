import { TERMS_VERSION } from "../../components/guest/quote-confirmation";
import { afterEach, expect, test, vi } from "vitest";
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));
import { registerAction } from "../../app/(guest)/actions";
import { flushIncidents } from "../../lib/server/incidents";

const log = vi.spyOn(console, "error").mockImplementation(() => {});
afterEach(async () => { await flushIncidents(); });

function form() {
  const data = new FormData();
  for (const [key, value] of Object.entries({ accepted: "true", termsVersion: TERMS_VERSION, plate: "ABC123", make: "Toyota", email: "guest@example.test", mode: "hourly", quantity: "60" })) data.set(key, value);
  return data;
}

// Real property lookup and real guest wording: a reserved or malformed address is refused before any database call.
test.each(["staff", "Not-A-Slug"])("a guest on the wrong address %s gets plain words and raises no alert", async slug => {
  expect(await registerAction(slug, { ok: true }, form())).toEqual({
    ok: false, error: "This parking page doesn’t exist. Scan the parking sign at your lot, or ask the front desk.",
  });
  await flushIncidents();
  expect(log).not.toHaveBeenCalled();
});
