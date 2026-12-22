"use client";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { removeStaffMember, restoreStaffMember } from "@/app/staff/(app)/settings/actions";
import type { StaffMember } from "@/lib/server/staff";

export function StaffList({ members, removedMembers, currentUserId }: { members: StaffMember[]; removedMembers: StaffMember[]; currentUserId: string }) {
  const [active, setActive] = useState(members);
  const [removed, setRemoved] = useState(removedMembers);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [pending, startTransition] = useTransition();
  return <section aria-labelledby="staff-heading" className="space-y-4 rounded-xl border bg-card p-5 sm:p-6">
    <h2 id="staff-heading" className="text-lg font-semibold">Staff</h2>
    <p className="text-sm text-muted-foreground">These people have access to this property.</p>
    {error && <p role="alert">{error}</p>}
    <ul className="divide-y">{active.map(member => <li key={member.userId} className="space-y-3 py-3">
      <div className="flex items-center justify-between gap-3"><div className="min-w-0 break-words"><p className="font-medium">{member.name || member.email}{member.userId === currentUserId ? " (you)" : ""}</p>{member.name && member.name !== member.email && <p className="text-sm text-muted-foreground">{member.email}</p>}</div>
        {member.userId !== currentUserId && confirm !== member.userId && <Button variant="outline" disabled={pending} onClick={() => { setConfirm(member.userId); setError(""); }}>Remove</Button>}
      </div>
      {confirm === member.userId && <div className="space-y-2"><p>Remove {member.name || member.email}? They will lose access to this property.</p><div className="flex gap-2">
        <Button disabled={pending} onClick={() => startTransition(async () => {
          const result = await removeStaffMember(member.userId);
          if (result.ok) { setActive(previous => previous.filter(item => item.userId !== member.userId)); setRemoved(previous => [...previous, member]); setConfirm(null); }
          else setError(result.error);
        })}>{pending ? "Removing..." : "Remove access"}</Button>
        <Button variant="outline" disabled={pending} onClick={() => setConfirm(null)}>Cancel</Button>
      </div></div>}
    </li>)}</ul>
    {removed.length > 0 && <div><h3 className="font-medium">Removed staff</h3>
      <ul className="divide-y">{removed.map(member => <li key={member.userId} className="flex items-center justify-between gap-3 py-3">
        <div className="min-w-0 break-words"><p>{member.name || member.email}</p>{member.name && member.name !== member.email && <p className="text-sm text-muted-foreground">{member.email}</p>}</div>
        <Button variant="outline" disabled={pending} onClick={() => startTransition(async () => {
          setError("");
          const result = await restoreStaffMember(member.userId);
          if (result.ok) { setRemoved(previous => previous.filter(item => item.userId !== member.userId)); setActive(previous => [...previous, member]); }
          else setError(result.error);
        })}>Restore access</Button>
      </li>)}</ul></div>}
  </section>;
}
