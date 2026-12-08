import "server-only";
import { cookies } from "next/headers";
import { guestPermitCookie, guestPermitCookieMaxAge, rememberPermitToken } from "@/components/guest/remembered-permits";

export async function rememberPermit(token: string) {
  try {
    const jar = await cookies();
    jar.set(guestPermitCookie, rememberPermitToken(jar.get(guestPermitCookie)?.value, token), {
      httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: guestPermitCookieMaxAge,
    });
  } catch { /* Remembering a permit must never prevent payment. */ }
}
