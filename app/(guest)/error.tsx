"use client";

import { GuestShell } from "@/components/guest/shell";
import { Button } from "@/components/ui/button";

export default function GuestError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <GuestShell><section className="rounded-xl border bg-white p-7"><h1 className="text-xl font-semibold">We couldn’t load your parking</h1><p className="mt-3 text-sm leading-6 text-muted-foreground">Please try again. If you’ve just paid, avoid making another payment until your status is confirmed. The front desk can help.</p><Button onClick={reset} className="mt-5 min-h-12 w-full">Try again</Button></section></GuestShell>;
}
