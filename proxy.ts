import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { supabaseKey, supabaseUrl } from "@/lib/supabase/config";

export async function proxy(request: NextRequest) {
  const isLogin = request.nextUrl.pathname.replace(/\/$/, "") === "/staff/login";
  const loginUrl = new URL("/staff/login", request.url);
  const redirectStatus = request.method === "GET" || request.method === "HEAD" ? 307 : 303;
  if (!supabaseUrl || !supabaseKey) {
    const response = isLogin ? NextResponse.next() : NextResponse.redirect(loginUrl, redirectStatus);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  }

  let response = NextResponse.next({ request });
  const auth = createServerClient(supabaseUrl, supabaseKey, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (updates, headers) => {
        for (const { name, value } of updates) request.cookies.set(name, value);
        const next = NextResponse.next({ request });
        for (const cookie of response.cookies.getAll()) next.cookies.set(cookie);
        for (const { name, value, options } of updates) next.cookies.set(name, value, options);
        for (const [key, value] of Object.entries(headers)) next.headers.set(key, value);
        response = next;
      },
    },
  });
  let signedOut = false;
  try {
    const { data, error } = await auth.auth.getClaims();
    signedOut = !(error && (!error.status || error.status >= 500)) && !data?.claims?.sub;
  } catch {
    // Server authorization surfaces outages inside the staff error boundary.
  }
  if (!isLogin && signedOut) {
    const redirect = NextResponse.redirect(loginUrl, redirectStatus);
    for (const cookie of response.cookies.getAll()) redirect.cookies.set(cookie);
    response = redirect;
  }
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export const config = { matcher: "/staff/:path*" };
