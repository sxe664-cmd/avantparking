import type { ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";

/** One button row for every setup step: Back on the left, the main action on the right. On a phone the main action comes first. */
export function SetupActions({ back, children }: { back?: ReactNode; children: ReactNode }) {
  return <div className="mt-2 flex flex-col-reverse gap-3 print:hidden sm:flex-row sm:items-center sm:justify-between">
    {back ?? <span className="hidden sm:block" />}
    <div className="flex flex-col-reverse gap-3 sm:flex-row sm:items-center">{children}</div>
  </div>;
}

export function SetupBack({ href }: { href: string }) {
  return <Button asChild variant="ghost" className="sm:-ml-3"><a href={href}><ArrowLeft aria-hidden="true" />Back</a></Button>;
}
