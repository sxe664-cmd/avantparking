import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { VehicleUpdateInput } from "@/lib/types";

export const selectClass = "h-9 w-full rounded-md border bg-background px-2 text-sm focus-visible:ring-2 focus-visible:ring-ring";

export function usdToCents(value: FormDataEntryValue | null) {
  if (typeof value !== "string" || !/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(value)) return NaN;
  const [dollars, cents = ""] = value.split(".");
  return Number(dollars) * 100 + Number(cents.padEnd(2, "0"));
}

export function VehicleFields({ vehicle }: { vehicle?: VehicleUpdateInput }) {
  return (
    <>
      <Label className="grid gap-1.5">License plate
        <Input name="plate" required maxLength={30} autoCapitalize="characters" defaultValue={vehicle?.plate} />
      </Label>
      <div className="grid grid-cols-2 gap-2">
        <Label className="grid gap-1.5">Make (optional)<Input name="make" maxLength={80} defaultValue={vehicle?.make} /></Label>
        <Label className="grid gap-1.5">Color (optional)<Input name="color" maxLength={80} defaultValue={vehicle?.color} /></Label>
      </div>
    </>
  );
}

export function AmountField({ defaultValue, min = "0", max }: { defaultValue?: string; min?: string; max?: string }) {
  return (
    <Label className="grid gap-1.5">
      {min === "0" ? "Amount collected (USD)" : "Refund amount (USD)"}
      <Input type="number" inputMode="decimal" name="amount" min={min} max={max} step="0.01" defaultValue={defaultValue} placeholder="0.00" required />
    </Label>
  );
}
