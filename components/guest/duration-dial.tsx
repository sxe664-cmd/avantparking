import { useId, useRef, type PointerEvent } from "react";
import { formatDuration } from "@/lib/format";
import { HOURLY_MIN_MINUTES, HOURLY_STEP_MINUTES } from "@/lib/pricing";
import styles from "./duration-dial.module.css";

const startAngle = 210;
const sweep = 300;

function pointerAngle(event: PointerEvent<HTMLDivElement>) {
  const bounds = event.currentTarget.getBoundingClientRect();
  const x = event.clientX - (bounds.left + bounds.width / 2);
  const y = event.clientY - (bounds.top + bounds.height / 2);
  if (Math.hypot(x, y) < bounds.width / 8) return null;
  return (Math.atan2(x, -y) * 180 / Math.PI + 360) % 360;
}

export function DurationDial({ quantity, maxMinutes, disabled, onChange }: {
  quantity: number;
  maxMinutes: number;
  disabled: boolean;
  onChange: (quantity: number) => void;
}) {
  const hintId = useId();
  const range = useRef<HTMLInputElement>(null);
  const drag = useRef<{ id: number; angle: number; rotation: number; quantity: number; moved: boolean } | null>(null);
  const steps = (maxMinutes - HOURLY_MIN_MINUTES) / HOURLY_STEP_MINUTES;
  const label = formatDuration(quantity);

  if (steps <= 0) return <p className="font-semibold">{label}</p>;

  const selectedNotch = (quantity - HOURLY_MIN_MINUTES) / HOURLY_STEP_MINUTES;
  const progress = sweep * selectedNotch / steps;

  function update(rotation: number, previous: number) {
    const next = HOURLY_MIN_MINUTES + Math.round(rotation / sweep * steps) * HOURLY_STEP_MINUTES;
    if (next !== previous) {
      onChange(next);
      navigator.vibrate?.(8);
    }
    return next;
  }

  return <div className="grid justify-items-center gap-2">
    <div
      className="relative aspect-square w-full max-w-60 cursor-grab touch-none select-none rounded-full text-[#02254a] active:cursor-grabbing aria-disabled:cursor-default"
      aria-disabled={disabled || undefined}
      onPointerDown={(event) => {
        if (disabled || !event.isPrimary || event.button !== 0) return;
        const angle = pointerAngle(event);
        if (angle === null) return;
        drag.current = { id: event.pointerId, angle, rotation: progress, quantity, moved: false };
        event.currentTarget.setPointerCapture(event.pointerId);
        range.current?.focus({ preventScroll: true });
      }}
      onPointerMove={(event) => {
        const active = drag.current;
        if (disabled || active?.id !== event.pointerId) return;
        const angle = pointerAngle(event);
        if (angle === null) return;
        // Unwrap the angle so crossing twelve o'clock doesn't jump between durations.
        const delta = (angle - active.angle + 540) % 360 - 180;
        if (!active.moved && Math.abs(delta) < 2) return;
        active.moved = true;
        active.angle = angle;
        active.rotation = Math.min(sweep, Math.max(0, active.rotation + delta));
        active.quantity = update(active.rotation, active.quantity);
      }}
      onPointerUp={(event) => {
        const active = drag.current;
        if (disabled || active?.id !== event.pointerId || active.moved) return;
        const angle = pointerAngle(event);
        if (angle === null) return;
        const rotation = (angle - startAngle + 360) % 360;
        update(rotation <= sweep ? rotation : rotation < (sweep + 360) / 2 ? sweep : 0, active.quantity);
      }}
      onLostPointerCapture={() => { drag.current = null; }}
    >
      <input ref={range} type="range" className="peer pointer-events-none absolute inset-0 h-full w-full opacity-0"
        aria-label="Parking duration" aria-valuetext={label} aria-describedby={hintId}
        min={HOURLY_MIN_MINUTES} max={maxMinutes} step={HOURLY_STEP_MINUTES} value={quantity} disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.valueAsNumber)} />
      <svg aria-hidden="true" viewBox="0 0 240 240" className="pointer-events-none block w-full" fill="none">
        <g transform={`rotate(${startAngle - 90} 120 120)`} strokeWidth="12" strokeLinecap="round">
          <circle cx="120" cy="120" r="106" pathLength="360" stroke="#e2e8f0" strokeDasharray={`${sweep} 360`} />
          {progress > 0 && <circle cx="120" cy="120" r="106" pathLength="360" stroke="currentColor" strokeDasharray={`${progress} 360`} />}
        </g>
        {Array.from({ length: steps + 1 }, (_, index) => {
          const hour = (index * HOURLY_STEP_MINUTES) % 60 === 0;
          const selected = index === selectedNotch;
          const angle = startAngle + sweep * index / steps;
          return <line key={index} x1="120" x2="120" y1="29" y2={selected ? 44 : hour ? 39 : 35}
            transform={`rotate(${angle} 120 120)`} stroke={selected || hour ? "currentColor" : "#8798aa"} strokeWidth={selected ? 3 : hour ? 2 : 1.5} strokeLinecap="round" />;
        })}
        <g transform={`rotate(${startAngle + progress} 120 120)`}>
          <circle key={quantity} className={styles.snap} cx="120" cy="14" r="10" stroke="currentColor" strokeWidth="2" />
          <circle cx="120" cy="14" r="9" fill="currentColor" stroke="white" strokeWidth="2" />
        </g>
      </svg>
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 grid place-content-center text-center peer-focus-visible:[&>span:first-child]:underline peer-focus-visible:[&>span:first-child]:underline-offset-4">
        <span className="text-4xl font-semibold tracking-tight tabular-nums">{Math.floor(quantity / 60)}h{quantity % 60 > 0 && ` ${quantity % 60}m`}</span>
        <span className="mt-1 text-xs text-muted-foreground">Parking time</span>
      </div>
    </div>
    <p id={hintId} className="text-center text-xs leading-5 text-muted-foreground">Drag or tap the dial to adjust by {HOURLY_STEP_MINUTES} minutes.</p>
  </div>;
}
