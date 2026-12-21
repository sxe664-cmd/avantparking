"use client";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { removeStaffMember } from "@/app/staff/(app)/settings/actions";
import type { StaffMember } from "@/lib/server/staff";

export function StaffList({ members, currentUserId }: { members: StaffMember[]; currentUserId: string }) {
  const [removed, setRemoved] = useState<string[]>([]);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [pending, startTransition] = useTransition();
  return <section aria-labelledby="staff-heading" className="space-y-4 rounded-xl border bg-card p-5 sm:p-6">
    <h2 id="staff-heading" className="text-lg font-semibold">Staff</h2>
    <p className="text-sm text-muted-foreground">These people have access to this property.</p>
    {error && <p role="alert">{error}</p>}
    <ul className="divide-y">{members.filter(member => !removed.includes(member.userId)).map(member => <li key={member.userId} className="space-y-3 py-3">
      <div className="flex items-center justify-between gap-3"><div><p className="font-medium">{member.name || member.email}{member.userId === currentUserId ? " (you)" : ""}</p><p className="text-sm text-muted-foreground">{member.email}</p></div>
        {member.userId !== currentUserId && confirm !== member.userId && <Button variant="outline" disabled={pending} onClick={() => { setConfirm(member.userId); setError(""); }}>Remove</Button>}
      </div>
      {confirm === member.userId && <div className="space-y-2"><p>Remove {member.name || member.email}? They will lose access to this property.</p><div className="flex gap-2">
        <Button disabled={pending} onClick={() => startTransition(async () => {
          const result = await removeStaffMember(member.userId);
          if (result.ok) { setRemoved(previous => [...previous, member.userId]); setConfirm(null); }
          else setError(result.error);
        })}>{pending ? "Removing..." : "Remove access"}</Button>
        <Button variant="outline" disabled={pending} onClick={() => setConfirm(null)}>Cancel</Button>
      </div></div>}
    </li>)}</ul>
  </section>;
}
