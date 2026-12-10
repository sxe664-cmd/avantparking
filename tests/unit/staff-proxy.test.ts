import { afterEach, expect, test, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
const { getClaims } = vi.hoisted(() => ({ getClaims: vi.fn() }));
vi.mock("@supabase/ssr", () => ({ createServerClient: () => ({ auth: { getClaims } }) }));
vi.mock("@/lib/supabase/config", () => ({ supabaseUrl: "https://auth.test", supabaseKey: "test" }));
afterEach(() => vi.resetAllMocks());
test.each([0, 500, 503])("proxy defers an auth outage (%s) to server authorization", async (status) => {
  getClaims.mockResolvedValue({ data: null, error: { status } });
  const response = await proxy(new NextRequest("https://parking.test/staff"));
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("x-middleware-next")).toBe("1");
  expect(response.headers.get("cache-control")).toBe("private, no-store");
});
test("proxy defers thrown network errors to server authorization", async () => {
  getClaims.mockRejectedValue(new TypeError("fetch failed"));
  const response = await proxy(new NextRequest("https://parking.test/staff"));
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("x-middleware-next")).toBe("1");
});
test.each([null, { status: 401 }, { status: 404 }])("proxy redirects missing or invalid claims (%j)", async (error) => {
  getClaims.mockResolvedValue({ data: null, error });
  const response = await proxy(new NextRequest("https://parking.test/staff"));
  expect(response.headers.get("location")).toBe("https://parking.test/staff/login");
});

test.each(["GET", "POST"])("proxy allows a signed-out password setup %s", async (method) => {
  getClaims.mockResolvedValue({ data: null, error: null });
  const response = await proxy(new NextRequest("https://parking.test/staff/set-password?token_hash=test", { method }));
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("x-middleware-next")).toBe("1");
  expect(response.headers.get("cache-control")).toBe("private, no-store");
});
