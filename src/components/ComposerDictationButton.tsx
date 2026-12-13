import { useEffect, useState } from "react";
import { Mic, Square, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { useComposerDictation } from "@/lib/use-composer-dictation";

type Dictation = ReturnType<typeof useComposerDictation>;

function DictationMeter({ subscribe }: { subscribe: Dictation["subscribeLevel"] }) {
  const [seconds, setSeconds] = useState(0);
  const [levels, setLevels] = useState([0, 0, 0, 0, 0]);
  useEffect(() => {
    const since = performance.now();
    const timer = setInterval(() => setSeconds(Math.floor((performance.now() - since) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => subscribe(level => {
    const height = Math.min(1, level * 8);
    setLevels(previous => previous.every(value => value === height) ? previous : [...previous.slice(1), height]);
  }), [subscribe]);

  return <>
    <span data-dictation-timer dir="ltr" aria-hidden="true" className="whitespace-nowrap text-[11px] tabular-nums">
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </span>
    <span data-dictation-waveform aria-hidden="true" className="hidden h-3 items-center gap-0.5 @min-[22rem]/composer:flex">
      {levels.map((level, index) => (
        <span key={index} className="h-full w-0.5 rounded-full bg-current motion-safe:transition-transform"
          style={{ transform: `scaleY(${0.17 + level * 0.83})` }} />
      ))}
    </span>
  </>;
}

export function ComposerDictationButton({ dictation, compact, idleClassName }: {
  dictation: Dictation;
  compact: boolean;
  idleClassName?: string;
}) {
  const { ready, recording, transcribing, toggle, stop, subscribeLevel } = dictation;
  const label = t(transcribing ? "composer.dictation.cancelTranscription" : recording ? "composer.dictation.stop" : "composer.dictation.start");

  return <button
    type="button"
    disabled={!recording && !ready}
    onClick={toggle}
    onKeyDown={event => {
      if (recording && event.key === "Escape" && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        stop();
      }
    }}
    aria-label={label}
    aria-keyshortcuts={recording ? "Escape" : undefined}
    title={transcribing ? label : recording ? t("composer.dictation.stopHint") : t(ready ? "composer.dictation.hint" : "composer.dictation.unavailable")}
    className={cn(
      "flex shrink-0 items-center justify-center gap-1.5 rounded-full motion-safe:transition-[width,background-color] motion-safe:duration-150",
      "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
      compact ? "h-7" : "h-8",
      transcribing ? "max-w-[8rem] bg-raised px-2.5 text-ink-secondary hover:text-ink"
        : recording ? "w-[3.75rem] bg-danger/15 text-danger hover:bg-danger/25 @min-[22rem]/composer:w-[5.5rem]"
          : cn(compact ? "w-7" : "w-8", idleClassName, !ready && "cursor-not-allowed opacity-40"),
    )}
  >
    {transcribing ? <>
      <X size={12} className="shrink-0" />
      <span className="truncate text-[11px]">{t("composer.dictation.transcribing")}</span>
    </> : recording ? <>
      <Square size={10} className="shrink-0 fill-current" />
      <DictationMeter subscribe={subscribeLevel} />
    </> : <Mic size={16} strokeWidth={1.75} absoluteStrokeWidth className="[&_rect]:fill-current" />}
  </button>;
}
