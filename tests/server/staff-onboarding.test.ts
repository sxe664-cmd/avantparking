vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: vi.fn() }) }));
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendAccountEmail } from "@/lib/server/mail-account";
import { joinProperty, saveLot } from "@/app/staff/setup/actions";
import SetupPage from "@/app/staff/setup/page";

import { startDatabase } from "../sqlite/harness";
import { openSql } from "../sqlite/sql";
const { getUser } = vi.hoisted(() => ({ getUser: vi.fn() }));
let db: ReturnType<typeof startDatabase>;
let sql: ReturnType<typeof openSql>;
vi.mock("@/lib/server/mail-account", () => ({ sendAccountEmail: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createAuthClient: async () => ({ auth: { getUser } }) }));
vi.mock("@/lib/server/incidents", () => ({ reportIncident: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(path); } }));

const user = { id: "verified-id", email: "staff@example.test", email_confirmed_at: "2026-01-01", user_metadata: { name: "Verified Name" } };
const property = { id: 2, name: "Property", slug: "property", timezone: "America/Chicago" };
const member = { userId: user.id, email: user.email, propertyId: property.id };
function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("STAFF_EMAIL_DOMAIN", "example.test");
  getUser.mockResolvedValue({ data: { user }, error: null });
  db = startDatabase();
  sql = openSql(db.file);
  sql.query("INSERT INTO main.properties(id,name,slug,timezone,created_at) VALUES (2,'Property','property','America/Chicago',at(0))");
});

afterEach(() => { sql.close(); db.stop(); vi.unstubAllEnvs(); });

describe("staff property setup", () => {
  it("returns the selection error without inserting a membership", async () => {
    await expect(joinProperty("", form({}))).resolves.toBe("Pick a property to continue.");
    expect(sql.query("SELECT * FROM main.staff").rows).toEqual([]);
  });
  it("uses the verified user identity and selected catalog property when joining", async () => {
    await expect(joinProperty("", form({ propertyId: "2", userId: "forged", email: "forged@example.test", name: "forged" })))
      .rejects.toThrow("/staff/setup");
    expect(sql.query("SELECT property_id FROM main.staff WHERE user_id=$1", [user.id]).rows).toEqual([{ property_id: 2 }]);
    expect(sql.query("SELECT user_id,email,name FROM main.staff").rows).toEqual([{ user_id: user.id, email: user.email, name: user.user_metadata.name }]);
  });

  it("does not move an existing member to another property", async () => {
    sql.query("INSERT INTO main.staff(user_id,email,property_id) VALUES ($1,$2,$3)", [member.userId, member.email, member.propertyId]);
    await expect(joinProperty("", form({ propertyId: "3" }))).rejects.toThrow("/staff/setup");
    expect(sql.query("SELECT user_id,email,property_id FROM main.staff").rows).toEqual([{ user_id: member.userId, email: member.email, property_id: 2 }]);
  });

  it("initializes settings only under the member's property using its timezone", async () => {
    sql.query("INSERT INTO main.staff(user_id,email,property_id) VALUES ($1,$2,$3)", [member.userId, member.email, member.propertyId]);
    await expect(saveLot("", form({ propertyId: "3", timezone: "UTC", capacity: "42", hourlyRateCents: "3.50", nightlyRateCents: "20" })))
      .rejects.toThrow("/staff/setup/payments");
    expect(sql.query("SELECT property_id FROM main.settings WHERE id=2").rows).toEqual([{ property_id: property.id }]);
    expect(sql.query("SELECT capacity,hourly_rate_cents,nightly_rate_cents,timezone,lot_name FROM main.settings WHERE id=2").rows).toEqual([{ capacity: 42, hourly_rate_cents: 350, nightly_rate_cents: 2000, timezone: property.timezone, lot_name: "Public lot" }]);
    expect(sql.query("SELECT actor FROM main.audit_events WHERE property_id=2 AND action='settings_saved'").rows).toEqual([{ actor: user.id }]);
  });

  it("sends an existing member with configured settings straight to the dashboard", async () => {
    sql.query("INSERT INTO main.staff(user_id,email,property_id) VALUES ($1,$2,$3)", [member.userId, member.email, member.propertyId]);
    sql.query("INSERT INTO main.settings(id,property_id,capacity,hourly_rate_cents,nightly_rate_cents,timezone) VALUES (2,2,9,100,900,'America/Chicago')");
    sql.query("UPDATE main.properties SET setup_completed_at=at(0) WHERE id=2");
    await expect(SetupPage()).rejects.toThrow(/^\/staff$/);
  });

  it("does not overwrite an existing lot on a repeated or late submission", async () => {
    sql.query("INSERT INTO main.staff(user_id,email,property_id) VALUES ($1,$2,$3)", [member.userId, member.email, member.propertyId]);
    sql.query("INSERT INTO main.settings(id,property_id,capacity,hourly_rate_cents,nightly_rate_cents,timezone) VALUES (2,2,9,100,900,'America/Chicago')");
    await expect(saveLot("", form({ capacity: "42", hourlyRateCents: "3.50", nightlyRateCents: "20" })))
      .rejects.toThrow("/staff/setup/payments");
    expect(sql.query("SELECT capacity,hourly_rate_cents,nightly_rate_cents FROM main.settings WHERE id=2").rows).toEqual([{ capacity: 9, hourly_rate_cents: 100, nightly_rate_cents: 900 }]);
  });
});


it("emails current property staff who joined and keeps the join successful if sending fails", async () => {
  sql.query("INSERT INTO main.settings(id,property_id,capacity,hourly_rate_cents,nightly_rate_cents,timezone) VALUES (2,2,9,100,900,'America/Chicago')");
  sql.query("INSERT INTO main.staff(user_id,email,property_id) VALUES ('existing','existing@example.test',2)");
  vi.mocked(sendAccountEmail).mockRejectedValue(new Error("SMTP unavailable"));
  await expect(joinProperty("", form({ propertyId: "2" }))).rejects.toThrow("/staff/setup");
  expect(sendAccountEmail).toHaveBeenCalledExactlyOnceWith({
    to: "existing@example.test", subject: "Verified Name joined Property",
    text: "Verified Name (staff@example.test) joined Property.",
  });
});

it("refuses zero spaces in plain words", async () => {
  sql.query("INSERT INTO main.staff(user_id,email,property_id) VALUES ($1,$2,$3)", [member.userId, member.email, member.propertyId]);
  expect(await saveLot("", form({ capacity: "0", hourlyRateCents: "3", nightlyRateCents: "20" }))).toBe("Enter the number of spaces, 1 or more.");
  expect(sql.query("SELECT * FROM main.settings WHERE property_id=2").rows).toEqual([]);
});
it("saves the lot name with its settings", async () => {
  sql.query("INSERT INTO main.staff(user_id,email,property_id) VALUES ($1,$2,$3)", [member.userId, member.email, member.propertyId]);
  await expect(saveLot("", form({ lotName: "West lot", capacity: "7", hourlyRateCents: "3", nightlyRateCents: "20" }))).rejects.toThrow("/staff/setup/payments");
  expect(sql.query("SELECT capacity,hourly_rate_cents,nightly_rate_cents,lot_name FROM main.settings WHERE property_id=2").rows).toEqual([{ capacity: 7, hourly_rate_cents: 300, nightly_rate_cents: 2000, lot_name: "West lot" }]);
  expect(sql.query("SELECT actor FROM main.audit_events WHERE property_id=2 AND action='settings_saved'").rows).toEqual([{ actor: user.id }]);
});
