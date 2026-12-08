export const guestPermitCookie = "guest_permits";
export const guestPermitCookieMaxAge = 365 * 24 * 60 * 60;
const tokenShape = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.[\w-]{43}$/i;

export function readPermitTokens(raw: string | undefined): string[] {
  if (!raw || raw.length > 4096) return [];
  try {
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries)) return [];
    return [...new Set(entries.filter((entry): entry is string => typeof entry === "string" && tokenShape.test(entry)))].slice(0, 5);
  } catch { return []; }
}

export function rememberPermitToken(raw: string | undefined, token: string): string {
  return JSON.stringify(readPermitTokens(JSON.stringify([token, ...readPermitTokens(raw)])));
}
