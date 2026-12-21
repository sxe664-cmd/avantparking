import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendAccountEmail } from "@/lib/server/mail-account";
import { joinProperty, saveLot } from "@/app/staff/setup/actions";
import SetupPage from "@/app/staff/setup/page";

const { query, unscopedQuery, getUser, withProperty } = vi.hoisted(() => ({
  query: vi.fn(), unscopedQuery: vi.fn(), getUser: vi.fn(),
  withProperty: vi.fn((_id: number, fn: () => Promise<unknown>) => fn()),
}));
vi.mock("@/lib/server/mail-account", () => ({ sendAccountEmail: vi.fn() }));
vi.mock("@/lib/db", () => ({ query, unscopedQuery, withProperty }));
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
  unscopedQuery.mockImplementation(async (sql: string) => sql.includes("FROM properties") ? [property] : []);
  query.mockResolvedValue([]);
});

afterEach(() => vi.unstubAllEnvs());

describe("staff property setup", () => {
  it("returns the selection error without inserting a membership", async () => {
    await expect(joinProperty("", form({}))).resolves.toBe("Pick a property to continue.");
    expect(query).not.toHaveBeenCalled();
  });
  it("uses the verified user identity and selected catalog property when joining", async () => {
    await expect(joinProperty("", form({ propertyId: "2", userId: "forged", email: "forged@example.test", name: "forged" })))
      .rejects.toThrow("/staff/setup");
    expect(withProperty).toHaveBeenCalledWith(2, expect.any(Function));
    expect(query).toHaveBeenCalledWith(expect.stringMatching(/ON CONFLICT \(user_id\) DO NOTHING/),
      [user.id, user.email, user.user_metadata.name, property.id]);
  });

  it("does not move an existing member to another property", async () => {
    unscopedQuery.mockResolvedValue([member]);
    await expect(joinProperty("", form({ propertyId: "3" }))).rejects.toThrow("/staff/setup");
    expect(query).not.toHaveBeenCalled();
  });

  it("initializes settings only under the member's property using its timezone", async () => {
    unscopedQuery.mockResolvedValue([member]);
    await expect(saveLot("", form({ propertyId: "3", timezone: "UTC", capacity: "42", hourlyRateCents: "3.50", nightlyRateCents: "20" })))
      .rejects.toThrow("/staff");
    expect(withProperty).toHaveBeenCalledWith(property.id, expect.any(Function));
    expect(query).toHaveBeenCalledWith(expect.stringMatching(/SELECT id, id, \$1, \$2, \$3, timezone FROM properties/), [42, 350, 2000]);
  });

  it("sends an existing member with configured settings straight to the dashboard", async () => {
    unscopedQuery.mockResolvedValue([member]);
    query.mockResolvedValue([{ id: property.id }]);
    await expect(SetupPage()).rejects.toThrow(/^\/staff$/);
  });

  it("does not overwrite an existing lot on a repeated or late submission", async () => {
    unscopedQuery.mockResolvedValue([member]);
    query.mockResolvedValue([{ id: property.id }]);
    await expect(saveLot("", form({ capacity: "42", hourlyRateCents: "3.50", nightlyRateCents: "20" })))
      .rejects.toThrow("/staff");
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^SELECT id FROM settings/));
  });
});


it("emails current property staff who joined and keeps the join successful if sending fails", async () => {
  query.mockImplementation(async (sql: string) => {
    if (sql.startsWith("INSERT INTO staff")) return [{ userId: user.id }];
    if (sql.startsWith("SELECT id FROM settings")) return [{ id: 2 }];
    if (sql.startsWith("SELECT email FROM staff")) return [{ email: "existing@example.test" }];
    return [];
  });
  vi.mocked(sendAccountEmail).mockRejectedValue(new Error("SMTP unavailable"));
  await expect(joinProperty("", form({ propertyId: "2" }))).rejects.toThrow("/staff/setup");
  expect(sendAccountEmail).toHaveBeenCalledExactlyOnceWith({
    to: "existing@example.test", subject: "Verified Name joined Property",
    text: "Verified Name (staff@example.test) joined Property.",
  });
  expect(query).toHaveBeenCalledWith("SELECT email FROM staff WHERE user_id <> $1", [user.id]);
});
