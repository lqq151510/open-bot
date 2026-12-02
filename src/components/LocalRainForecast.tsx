import { useId, useState } from "react";
import type { LocalRainForecast as Forecast } from "../../shared/local-briefing";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { rainForecastLabels } from "@/lib/local-briefing";

const HOUR_MS = 3_600_000;

export function LocalRainForecast({ forecast }: { forecast: Forecast }) {
  const [activeDate, setActiveDate] = useState(forecast.daily[0]?.date);
  const chartId = useId();
  const headingId = useId();
  const labels = rainForecastLabels(forecast);
  const hasHourly = forecast.hourly.some((hour) => hour.chance !== null);
  const hours = forecast.hourly.filter((hour) => hour.date === activeDate);
  const canChart = hours.some((hour) => hour.chance !== null);
  const start = hours[0]?.at ?? 0;
  const end = hours.at(-1)?.at ?? start;
  const width = end - start + HOUR_MS;
  const center = (at: number) => `${((at - start + HOUR_MS / 2) / width) * 100}%`;
  return (
    <div className="space-y-3 rounded-xl bg-inset p-3 text-[13px]">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2" dir="auto">
        <span className="font-medium">{forecast.place}</span><span className="text-[11px] text-ink-secondary">{forecast.timeZone}</span>
      </div>
      <ul className="space-y-0.5" aria-label={t("localBrief.dailyRain")}>
        {forecast.daily.map(({ date, rainfall }) => {
          const line = <><time dateTime={date} className="min-w-0 truncate">{labels.date(date)}</time><span className="shrink-0 tabular-nums">{labels.rain(rainfall)}</span></>;
          const style = "flex w-full items-center justify-between gap-3 whitespace-nowrap rounded-lg px-2 py-1 text-start";
          return <li key={date}>{hasHourly ? <button type="button" className={cn(style, "hover:bg-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent",
            date === activeDate && "bg-raised font-medium")} aria-pressed={date === activeDate} aria-controls={chartId} onClick={() => setActiveDate(date)}>{line}</button>
            : <div className={style}>{line}</div>}</li>;
        })}
      </ul>
      <div id={chartId} className="border-t border-hairline px-2 pt-2.5">
        {canChart ? <figure aria-labelledby={headingId}>
          <figcaption className="mb-2 text-[12px] font-medium" id={headingId}>{t("localBrief.hourlyRain")}</figcaption>
          <div aria-hidden="true" className="flex items-stretch gap-2" dir="ltr">
            <div className="flex h-20 shrink-0 flex-col justify-between text-[10px] tabular-nums text-ink-secondary"><span>{labels.chance(100)}</span><span>{labels.chance(0)}</span></div>
            <div className="min-w-0 flex-1">
              <div className="relative h-20 border-y border-hairline">
                <div className="absolute inset-x-0 top-1/2 border-t border-dashed border-hairline" />
                {hours.map(({ at, chance }) => chance !== null && <span key={at} className="absolute bottom-0 min-h-px -translate-x-1/2 rounded-t-sm bg-accent"
                  style={{ left: center(at), height: `${chance}%`, width: `min(16px, ${75 * HOUR_MS / width}%)` }} title={`${labels.exactHour(at)} · ${labels.chance(chance)}`} />)}
              </div>
              <div className="mt-0.5 flex justify-between gap-1 whitespace-nowrap text-[10px] tabular-nums text-ink-secondary">
                <span>{labels.hour(start)}</span>{end !== start && <span>{labels.hour(end)}</span>}
              </div>
            </div>
          </div>
          <ul className="sr-only">{hours.map(({ at, chance }) => <li key={at}>{labels.exactHour(at)} · {labels.chance(chance)}</li>)}</ul>
        </figure> : <p className="text-[12px] text-ink-secondary">{t("localBrief.hourlyRainUnavailable")}</p>}
      </div>
    </div>
  );
}
