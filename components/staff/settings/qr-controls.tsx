"use client";

import { Copy, Printer } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";

export function CopyPortalUrl({ url }: { url: string }) {
  const [feedback, setFeedback] = useState("");

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setFeedback("Guest portal URL copied.");
    } catch {
      setFeedback("Couldn’t copy automatically. Select the URL above to copy it.");
    }
  }

  return (
    <>
      <Button type="button" variant="outline" onClick={copy}>
        <Copy aria-hidden="true" />
        Copy URL
      </Button>
      <p role="status" className="basis-full text-sm text-muted-foreground" hidden={!feedback}>
        {feedback}
      </p>
    </>
  );
}

export function PrintSign() {
  return (
    <Button type="button" onClick={() => window.print()}>
      <Printer aria-hidden="true" />
      Print sign
    </Button>
  );
}
