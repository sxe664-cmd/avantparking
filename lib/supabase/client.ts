import "server-only";
import { createServerClient, type CookieMethodsServer } from "@supabase/ssr";
import { supabaseKey, supabaseUrl } from "./config";

const authFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  if (response.status === 408 || response.status === 429 || response.status >= 500) {
    // Auth only preserves the session when it recognizes a refresh failure as retryable.
    void response.body?.cancel().catch(() => {});
    throw new TypeError(`Supabase returned HTTP ${response.status}`);
  }
  return response;
};

export function createSupabaseServerClient(cookies: CookieMethodsServer) {
  if (!supabaseUrl || !supabaseKey) return null;
  return createServerClient(supabaseUrl, supabaseKey, {
    cookies,
    global: { fetch: authFetch },
  });
}
