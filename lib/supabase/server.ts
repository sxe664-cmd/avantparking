import "server-only";
import { cookies } from "next/headers";
import { createSupabaseServerClient } from "./client";

export async function createAuthClient(writable = false) {
  const store = await cookies();
  return createSupabaseServerClient({
    getAll: () => store.getAll(),
    setAll: (updates) => {
      // Proxy persists refreshed cookies for Server Components.
      if (!writable) return;
      for (const { name, value, options } of updates) store.set(name, value, options);
    },
  });
}
