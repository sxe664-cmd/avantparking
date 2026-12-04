export function guestPortalUrl(siteUrl: string | undefined): string | null {
  if (!siteUrl?.trim()) return null;
  try {
    const url = new URL(siteUrl);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
      return null;
    }
    return `${url.origin}/`;
  } catch {
    return null;
  }
}
