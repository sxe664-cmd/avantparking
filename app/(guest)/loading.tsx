import { GuestShell } from "@/components/guest/shell";

export default function Loading() {
  return <GuestShell><div role="status" aria-live="polite" className="rounded-xl border bg-white p-7"><p className="text-lg font-semibold">Loading your parking…</p><p className="mt-2 text-sm text-muted-foreground">This should only take a moment.</p><div aria-hidden="true" className="mt-6 h-32 animate-pulse rounded-lg bg-muted motion-reduce:animate-none" /></div></GuestShell>;
}
