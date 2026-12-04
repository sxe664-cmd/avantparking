import "server-only";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { supabaseKey, supabaseUrl } from "./config";

export async function createAuthClient(writable = false) {
  if (!supabaseUrl || !supabaseKey) return null;
  const store = await cookies();
  return createServerClient(supabaseUrl, supabaseKey, {
    cookies: {
      getAll: () => store.getAll(),
      setAll: (updates) => {
        // Proxy persists refreshed cookies for Server Components.
        if (!writable) return;
        for (const { name, value, options } of updates) store.set(name, value, options);
      },
    },
  });
}
