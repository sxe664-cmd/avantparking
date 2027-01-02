import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireStaff } from "@/lib/server/auth";
import * as sqlite from "@/lib/sqlite";
import { startDatabase } from "../sqlite/harness";
import { openSql } from "../sqlite/sql";

const { getUser } = vi.hoisted(() => ({ getUser: vi.fn() }));

vi.mock("@/lib/supabase/server", () => ({
  createAuthClient: async () => ({ auth: { getUser } }),
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => { throw new Error(path); },
}));

const staff = { propertyId: 1, userId: "b4b36ee2-e325-4a1d-acf1-84aa39a8c282", email: "staff@example.test" };
const verified = { email: staff.email, email_confirmed_at: "2026-01-01" };
const visitorId = "19f83c05-e18a-4237-b08d-6a9752fc3345";

let db: ReturnType<typeof startDatabase>;
let sql: ReturnType<typeof openSql>;
let across: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  db = startDatabase();
  sql = openSql(db.file);
  sql.query("UPDATE main.properties SET setup_completed_at=at(0) WHERE id=1");
  sql.query("INSERT INTO main.staff(user_id,email,property_id) VALUES ($1,$2,1)", [staff.userId, staff.email]);
  // Membership is read across properties, because it is what says which property the person belongs to.
  across = vi.spyOn(sqlite, "transactionAcrossProperties");
});
afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
  sql.close();
  db.stop();
  vi.unstubAllEnvs();
});

describe("staff authorization", () => {
  beforeEach(() => {
    vi.stubEnv("STAFF_EMAIL_DOMAIN", "example.test");
  });

  it("returns the staff member identity for a signed-in user", async () => {
    getUser.mockResolvedValue({ data: { user: { id: staff.userId, ...verified } }, error: null });

    await expect(requireStaff()).resolves.toEqual(staff);
  });

  it("redirects a signed-in user who lacks a staff entry", async () => {
    getUser.mockResolvedValue({ data: { user: { id: visitorId, ...verified } }, error: null });

    await expect(requireStaff()).rejects.toThrow(/^\/staff\/setup\?step=property$/);
  });

  it("redirects staff whose parking settings are missing to setup", async () => {
    getUser.mockResolvedValue({ data: { user: { id: staff.userId, ...verified } }, error: null });
    sql.query("DELETE FROM main.settings WHERE property_id=1");
    sql.query("UPDATE main.properties SET setup_completed_at=NULL WHERE id=1");
    await expect(requireStaff()).rejects.toThrow(/^\/staff\/setup$/);
  });

  it("refuses non-work or unconfirmed email addresses before reading membership", async () => {
    for (const user of [
      { id: staff.userId, ...verified, email: "staff@notexample.test" },
      { id: staff.userId, ...verified, email_confirmed_at: null },
    ]) {
      getUser.mockResolvedValue({ data: { user }, error: null });
      await expect(requireStaff()).rejects.toThrow(/^\/staff\/login\?reason=unauthorized$/);
    }
    expect(across).not.toHaveBeenCalled();
  });

  it("redirects a visitor with no signed-in user to login", async () => {
    getUser.mockResolvedValue({ data: { user: null }, error: null });

    await expect(requireStaff()).rejects.toThrow(/^\/staff\/login$/);
  });
});


describe("auth outages are not sign-outs", () => {
  it.each([0, 500, 503])("surfaces status %s without reading staff data", async (status) => {
    const error = Object.assign(new Error("Auth unavailable"), { status });
    getUser.mockResolvedValue({ data: { user: { id: staff.userId, ...verified } }, error });
    await expect(requireStaff()).rejects.toBe(error);
    expect(across).not.toHaveBeenCalled();
  });
  it.each([400, 401, 403, 404])("redirects invalid or deleted users (%s)", async (status) => {
    getUser.mockResolvedValue({ data: { user: null }, error: { status } });
    await expect(requireStaff()).rejects.toThrow(/^\/staff\/login$/);
    expect(across).not.toHaveBeenCalled();
  });
  it("surfaces a thrown network failure", async () => {
    const error = new TypeError("fetch failed");
    getUser.mockRejectedValue(error);
    await expect(requireStaff()).rejects.toBe(error);
    expect(across).not.toHaveBeenCalled();
  });
});
