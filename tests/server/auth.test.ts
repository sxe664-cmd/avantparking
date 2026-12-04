import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireStaff } from "@/lib/server/auth";

const { getUser, query } = vi.hoisted(() => ({ getUser: vi.fn(), query: vi.fn() }));

vi.mock("@/lib/supabase/server", () => ({
  createAuthClient: async () => ({ auth: { getUser } }),
}));
vi.mock("@/lib/db", () => ({ query }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => { throw new Error(path); },
}));

const staff = { userId: "b4b36ee2-e325-4a1d-acf1-84aa39a8c282", email: "staff@example.test" };
const visitorId = "19f83c05-e18a-4237-b08d-6a9752fc3345";

afterEach(() => {
  vi.resetAllMocks();
});

describe("staff authorization", () => {
  beforeEach(() => {
    query.mockImplementation(async (_sql: string, ids: string[]) => ids[0] === staff.userId ? [staff] : []);
  });

  it("returns the allow-listed staff identity for a signed-in user", async () => {
    getUser.mockResolvedValue({ data: { user: { id: staff.userId } }, error: null });

    await expect(requireStaff()).resolves.toEqual(staff);
  });

  it("redirects a signed-in user who lacks a staff entry", async () => {
    getUser.mockResolvedValue({ data: { user: { id: visitorId } }, error: null });

    await expect(requireStaff()).rejects.toThrow(/^\/staff\/login\?reason=unauthorized$/);
  });

  it("redirects a visitor with no signed-in user to login", async () => {
    getUser.mockResolvedValue({ data: { user: null }, error: null });

    await expect(requireStaff()).rejects.toThrow(/^\/staff\/login$/);
  });
});
