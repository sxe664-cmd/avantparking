import { NextResponse, type NextRequest } from "next/server";
import { createSupabaseServerClient } from "@/lib/supabase/client";

export async function proxy(request: NextRequest) {
  const isPublic = ["/staff/login", "/staff/set-password", "/staff/signup", "/staff/signup/check-email", "/staff/confirm"].includes(request.nextUrl.pathname.replace(/\/$/, ""));
  const loginUrl = new URL("/staff/login", request.url);
  const redirectStatus = request.method === "GET" || request.method === "HEAD" ? 307 : 303;
  let response = NextResponse.next({ request });
  const auth = createSupabaseServerClient({
    getAll: () => request.cookies.getAll(),
    setAll: (updates, headers) => {
      for (const { name, value } of updates) request.cookies.set(name, value);
      const next = NextResponse.next({ request });
      for (const cookie of response.cookies.getAll()) next.cookies.set(cookie);
      for (const { name, value, options } of updates) next.cookies.set(name, value, options);
      for (const [key, value] of Object.entries(headers)) next.headers.set(key, value);
      response = next;
    },
  });
  if (!auth) {
    const response = isPublic ? NextResponse.next() : NextResponse.redirect(loginUrl, redirectStatus);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  }
  let signedOut = false;
  try {
    const { data, error } = await auth.auth.getClaims();
    signedOut = !(error && (!error.status || error.status >= 500)) && !data?.claims?.sub;
  } catch {
    // Server authorization surfaces outages inside the staff error boundary.
  }
  if (!isPublic && signedOut) {
    const redirect = NextResponse.redirect(loginUrl, redirectStatus);
    for (const cookie of response.cookies.getAll()) redirect.cookies.set(cookie);
    response = redirect;
  }
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export const config = { matcher: "/staff/:path*" };
