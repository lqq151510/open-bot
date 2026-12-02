import { useRef, useState } from "react";
import { LIVE_SPEED_MAX, LIVE_SPEED_MIN, LIVE_SPEED_STEP } from "../../shared/live-call";
import { t } from "@/lib/i18n";

export function LiveSpeedSlider({ value, disabled, onCommit }: {
  value: number; disabled: boolean; onCommit(speed: number): void;
}) {
  const dragging = useRef(false);
  const [preview, setPreview] = useState<number | null>(null);
  const speed = preview ?? value;
  return (
    <span className="inline-flex items-center gap-2">
      <input type="range" min={LIVE_SPEED_MIN} max={LIVE_SPEED_MAX} step={LIVE_SPEED_STEP}
        aria-label={t("call.live.speed")} aria-valuetext={`${speed}×`} value={speed} disabled={disabled}
        className="w-24 max-w-full accent-accent"
        onPointerDown={(event) => { dragging.current = true; event.currentTarget.setPointerCapture(event.pointerId); }}
        onChange={(event) => {
          const next = event.currentTarget.valueAsNumber;
          if (dragging.current) setPreview(next);
          else if (next !== value) onCommit(next);
        }}
        onPointerUp={(event) => {
          if (!dragging.current) return;
          dragging.current = false;
          const next = event.currentTarget.valueAsNumber;
          setPreview(null);
          if (next !== value) onCommit(next);
        }}
        onLostPointerCapture={() => { dragging.current = false; setPreview(null); }}
      />
      <span aria-hidden="true" className="w-10 text-end tabular-nums text-ink-secondary">{speed}×</span>
    </span>
  );
}
