import Link from "next/link";
import { GuestShell } from "@/components/guest/shell";
import { Button } from "@/components/ui/button";

export default function GuestNotFound() {
  return <GuestShell><section className="rounded-xl border bg-white p-7"><h1 className="text-xl font-semibold">Permit link not found</h1><p className="mt-3 text-sm leading-6 text-muted-foreground">Check the link in your confirmation email, or contact the front desk for help finding your permit.</p><Button asChild variant="outline" className="mt-5 min-h-12 w-full"><Link href="/">Register for parking</Link></Button></section></GuestShell>;
}
