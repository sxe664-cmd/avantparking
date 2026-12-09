export default function Loading() {
  return (
    <div role="status" className="rounded-xl border bg-card p-5 sm:p-6">
      <p className="text-sm text-muted-foreground">Loading staff page…</p>
      <div aria-hidden="true" className="mt-4 h-16 animate-pulse rounded-lg bg-muted motion-reduce:animate-none" />
    </div>
  );
}
