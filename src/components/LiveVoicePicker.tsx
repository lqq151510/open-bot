import { useId } from "react";
import { Check, ChevronDown } from "lucide-react";
import { LIVE_VOICE_OPTIONS } from "../../shared/live-call";
import { t } from "@/lib/i18n";

export function LiveVoicePicker({ value, disabled, onSelect }: {
  value: string; disabled: boolean; onSelect(voice: string): void;
}) {
  const name = useId();
  const voice = value || "marin";
  const current = LIVE_VOICE_OPTIONS.find((option) => option.id === voice);
  const options = current ? LIVE_VOICE_OPTIONS : [{ id: voice, label: voice }, ...LIVE_VOICE_OPTIONS];
  return (
    <details className="group min-w-0 text-[13px]">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-2 font-medium text-ink [&::-webkit-details-marker]:hidden">
        <span>{t("call.live.voice")}</span>
        <span className="ml-auto min-w-0 truncate text-ink-secondary">{current?.label ?? voice}</span>
        <ChevronDown aria-hidden="true" size={14} className="shrink-0 text-ink-tertiary group-open:rotate-180" />
      </summary>
      <div role="radiogroup" aria-label={t("call.live.voice")} className="grid max-h-48 grid-cols-2 gap-1.5 overflow-y-auto overscroll-contain px-0.5 pb-2">
        {options.map((option) => <label key={option.id}
          className="flex cursor-pointer items-center gap-1 rounded-lg border border-hairline/25 px-2 py-1.5 text-[12px] text-ink-secondary has-checked:border-accent has-checked:text-ink has-focus-visible:outline-2 has-focus-visible:outline-focus">
          <input className="sr-only" type="radio" name={name} value={option.id} checked={option.id === voice}
            disabled={disabled} onChange={() => onSelect(option.id)} />
          <span>{option.label}</span>
          {option.id === voice && <Check size={13} aria-hidden="true" className="ml-auto shrink-0 text-accent" />}
        </label>)}
      </div>
    </details>
  );
}
