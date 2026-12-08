"use client";

import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { useJsonPolling } from "@/lib/use-json-polling";

const status = z.object({ version: z.string().regex(/^[0-9a-f]{64}$/) });
const parse = (value: unknown) => status.parse(value);

export function RefreshStatus({ token, version, sessionId, fast, showControls }: {
  token: string; version: string; sessionId?: string; fast: boolean; showControls: boolean;
}) {
  const query = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : "";
  const { data, stale, check } = useJsonPolling(`/p/${encodeURIComponent(token)}/status${query}`, fast ? 5_000 : 10_000, parse);
  const reloading = useRef(false);
  const [checking, setChecking] = useState(false);
  const changed = Boolean(data && data.version !== version);

  function reload() {
    if (reloading.current || !navigator.onLine || document.visibilityState !== "visible") return;
    reloading.current = true;
    window.location.reload();
  }

  useEffect(() => {
    if (changed && !stale && !document.querySelector("[data-permit-editing]")) reload();
  }, [changed, data, stale]);

  async function checkStatus() {
    setChecking(true);
    try { await check(); }
    finally { setChecking(false); }
  }

  if (!showControls && !stale && !changed) return null;
  return <div className="mt-4 space-y-2">
    <p aria-live="polite" className="text-xs text-muted-foreground">
      {stale ? "Couldn’t check for permit updates. Try again when you’re connected."
        : changed ? "Your permit changed. Reload to see its latest status."
        : fast ? "Checking payment every few seconds…"
        : "If you’ve paid, check your latest status. If it still hasn’t updated, contact the front desk."}
    </p>
    <Button type="button" variant="outline" className="min-h-11" disabled={checking} onClick={checkStatus}>
      {checking ? "Checking…" : "Refresh status"}
    </Button>
    {changed && !stale && <Button type="button" variant="outline" className="min-h-11" onClick={reload}>
      Show updated permit
    </Button>}
  </div>;
}
