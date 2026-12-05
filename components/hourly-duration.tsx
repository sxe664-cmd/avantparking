import { Button } from "@/components/ui/button";
import { formatDuration } from "@/lib/format";
import { HOURLY_STEP_MINUTES } from "@/lib/pricing";

export function HourlyDuration({ quantity, quickPickHours, onChange }: {
  quantity: number;
  quickPickHours: number[];
  onChange: (quantity: number) => void;
}) {
  const maxHours = Math.max(0, ...quickPickHours);
  if (!maxHours) return null;

  const hours = Math.floor(quantity / 60);
  const minutes = quantity % 60;
  const selectClass = "h-12 w-full rounded-md border bg-background px-3 text-base focus-visible:ring-2 focus-visible:ring-ring";
  return <>
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
      {quickPickHours.map((hour) => {
        const value = hour * 60;
        return <Button key={hour} type="button" variant={value === quantity ? "default" : "outline"}
          className="h-12" aria-pressed={value === quantity} onClick={() => onChange(value)}>
          {formatDuration(value, "hourly")}
        </Button>;
      })}
    </div>
    <div className="mt-3 grid grid-cols-2 gap-3">
      <label className="grid gap-2 text-sm font-medium">Hours
        <select aria-label="Hours" className={selectClass} value={hours} onChange={(event) => {
          const next = Number(event.target.value);
          onChange(next * 60 + (next === maxHours ? 0 : minutes));
        }}>
          {Array.from({ length: maxHours }, (_, index) => index + 1).map((hour) => <option key={hour} value={hour}>{hour}</option>)}
        </select>
      </label>
      <label className="grid gap-2 text-sm font-medium">Minutes
        <select aria-label="Minutes" className={selectClass} value={minutes} onChange={(event) => onChange(hours * 60 + Number(event.target.value))}>
          {Array.from({ length: 60 / HOURLY_STEP_MINUTES }, (_, index) => index * HOURLY_STEP_MINUTES).map((minute) => <option key={minute} value={minute} disabled={hours === maxHours && minute !== 0}>{minute}</option>)}
        </select>
      </label>
    </div>
  </>;
}
