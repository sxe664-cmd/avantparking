"use client";

import { useActionState } from "react";
import { resumeAction, releaseAction } from "@/app/(guest)/actions";
import { Button } from "@/components/ui/button";
import type { ActionResult } from "@/lib/types";

export function HoldControls({ token, extension = false }: { token: string; extension?: boolean }) {
  const [resume, resumeForm, resuming] = useActionState<ActionResult, FormData>(resumeAction.bind(null, token), { ok: true });
  const [release, releaseForm, releasing] = useActionState<ActionResult, FormData>(releaseAction.bind(null, token), { ok: true });
  return <div className="mt-5 space-y-3" data-permit-editing={resuming || releasing || undefined}><form action={resumeForm}><Button className="min-h-12 w-full" disabled={resuming || releasing}>{resuming ? "Opening payment…" : "Resume payment"}</Button>{!resume.ok && <p role="alert" className="mt-2 text-sm text-destructive">{resume.error}</p>}</form><form action={releaseForm}><Button variant="outline" className="min-h-12 w-full" disabled={resuming || releasing}>{releasing ? "Releasing…" : extension ? "Discard extension" : "Release my space"}</Button>{!release.ok && <p role="alert" className="mt-2 text-sm text-destructive">{release.error}</p>}</form></div>;
}
