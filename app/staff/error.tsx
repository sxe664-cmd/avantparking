"use client";

import { useEffect } from "react";
import { Button } from "@/components/ui/button";
import { useJsonPolling } from "@/lib/use-json-polling";
import { parseDashboardData } from "./dashboard-data";

export default function StaffError({ retry }: { error: unknown; retry: () => void }) {
  // Retry only after the system has answered, so a retry cannot land on a browser error page.
  const { data } = useJsonPolling("/staff/dashboard-data", 15_000, parseDashboardData);
  useEffect(() => { if (data) retry(); }, [data, retry]);
  return (
    <main className="mx-auto max-w-lg px-4 py-8">
      <section className="rounded-xl border bg-card p-6">
        <h1 className="text-xl font-semibold">We can’t reach the parking system</h1>
        <p className="mt-2 text-sm text-muted-foreground">Nothing was changed on this screen.</p>
        <Button className="mt-5" type="button" onClick={retry}>Try again</Button>
      </section>
    </main>
  );
}
