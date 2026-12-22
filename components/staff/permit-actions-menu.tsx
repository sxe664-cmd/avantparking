"use client";

import { useRouter } from "next/navigation";
import { MoreHorizontal } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { Button } from "@/components/ui/button";
import type { PermitAction, PermitListItem } from "@/lib/types";

const labels: Record<PermitAction, string> = { extend: "Extend", refund: "Refund", cancel: "Cancel permit" };

/** The same rules the permit panel uses to offer each action. */
export function availableActions(permit: Pick<PermitListItem, "status" | "refundableCents">): PermitAction[] {
  return [
    permit.status === "active" && "extend" as const,
    permit.refundableCents > 0 && "refund" as const,
    (permit.status === "active" || permit.status === "pending") && "cancel" as const,
  ].filter((action): action is PermitAction => Boolean(action));
}

/** Each item opens the permit panel at that step, so every action has one flow and one confirmation. */
export function PermitActionsMenu({ permit, href }: { permit: PermitListItem; href: (action: PermitAction) => string }) {
  const router = useRouter();
  const actions = availableActions(permit);
  if (!actions.length) return null;
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <Button type="button" variant="ghost" size="icon" className="text-muted-foreground" aria-label={`Actions for ${permit.plate}`}>
          <MoreHorizontal aria-hidden="true" />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" sideOffset={4}
          className="z-50 min-w-40 rounded-md border bg-popover p-1 text-sm text-popover-foreground shadow-md data-[state=open]:animate-in data-[state=open]:fade-in-0">
          {actions.map(action => (
            // onSelect fires for a click, a tap and Enter alike; a link inside the item would only follow the click.
            <DropdownMenu.Item key={action} onSelect={() => router.push(href(action), { scroll: false })}
              className={`flex cursor-pointer select-none items-center rounded-sm px-2.5 py-2 outline-none data-highlighted:bg-accent ${action === "cancel" ? "text-destructive data-highlighted:text-destructive" : ""}`}>
              {labels[action]}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
