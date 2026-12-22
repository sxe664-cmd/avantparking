import { propertyLogo } from "@/lib/server/property-scope";

export async function GET(_request: Request, context: { params: Promise<{ property: string }> }) {
  const { property } = await context.params;
  const logo = await propertyLogo(property);
  if (!logo) return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  return new Response(new Uint8Array(logo.bytes), {
    headers: {
      "Content-Type": logo.type,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "public, max-age=60, must-revalidate",
    },
  });
}
