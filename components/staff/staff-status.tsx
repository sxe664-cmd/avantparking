import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export function StaffStatus({ status }: { status: string }) {
  return (
    <Badge variant="outline" className={cn(
      "capitalize",
      ["active", "paid", "sent", "succeeded"].includes(status) && "border-green-200 bg-green-50 text-success",
      ["pending", "sending"].includes(status) && "border-amber-200 bg-amber-50 text-warning",
      ["refund_due", "failed", "cancelled"].includes(status) && "border-red-200 bg-red-50 text-destructive",
    )}>{status.replaceAll("_", " ")}</Badge>
  );
}
