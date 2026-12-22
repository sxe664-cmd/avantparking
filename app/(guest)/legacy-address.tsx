import Image from "next/image";
import Link from "next/link";
import { brandLogo } from "@/components/brand-logo";
import { GuestShell } from "@/components/guest/shell";
import { listLiveProperties } from "@/lib/server/property-scope";

/** The site root and the old policy addresses: a short list of live properties, each linking to its own page. */
export async function LegacyAddress({ policy = "" }: { policy?: string }) {
  const properties = await listLiveProperties();
  return <GuestShell>
    <section className="rounded-xl border bg-white p-6">
      <h1 className="text-xl font-semibold">Choose your property</h1>
      <p className="mt-2 text-sm text-muted-foreground">Or scan the parking sign at your lot.</p>
      <ul className="mt-5 grid gap-2">
        {properties.map(property => <li key={property.slug}>
          <Link href={`/${property.slug}${policy ? `/${policy}` : ""}`} className="flex min-h-14 items-center gap-3 rounded-md border p-3 hover:bg-muted">
            <Image src={brandLogo(property).src} alt="" width={80} height={40} unoptimized className="h-10 w-20 shrink-0 object-contain" />
            <span className="font-medium">{property.name}</span>
          </Link>
        </li>)}
      </ul>
      {!properties.length && <p className="mt-5 text-sm text-muted-foreground">Online parking isn’t open yet. Please ask the front desk.</p>}
    </section>
  </GuestShell>;
}
