import { useEffect, useState } from "react";
import type { LearningEvent } from "../../../shared/skill-insights";
import { intlLocale, t } from "@/lib/i18n";
import { api } from "@/state/store";

const dayKey = (at: number) => new Date(at).toISOString().slice(0, 10);

export function trendDays(events: LearningEvent[], span: number, now = Date.now()) {
  return Array.from({ length: span }, (_, i) => {
    const date = dayKey(now - (span - i - 1) * 86400000);
    let completed = 0, incomplete = 0, implicit = 0, helpful = 0, negative = 0;
    for (const event of events) {
      const usage = event.daily?.[date];
      completed += usage?.completed ?? 0;
      incomplete += usage?.incomplete ?? 0;
      implicit += usage?.implicit ?? 0;
      if (event.rating?.at && dayKey(event.rating.at) === date) {
        if (event.rating.rating === "helpful") helpful++;
        else negative++;
      }
    }
    return { date, completed, incomplete, implicit, total: completed + incomplete, helpful, negative };
  });
}

export function weeklySummary(events: LearningEvent[], now = Date.now()) {
  const days = trendDays(events, 7, now);
  const start = days[0]!.date, end = days[6]!.date;
  const recent = events.filter(event => {
    const time = Date.parse(event.importedAt);
    return Number.isFinite(time) && time <= now && dayKey(time) >= start;
  });
  const count = (action: LearningEvent["action"]) => recent.filter(e => e.action === action).length;
  const uses = new Map<string, number>();
  for (const event of events) {
    for (const { date } of days) {
      const usage = event.daily?.[date];
      if (usage) uses.set(event.name, (uses.get(event.name) ?? 0) + usage.completed + usage.incomplete);
    }
  }
  return {
    start, end, created: count("created"), updated: count("updated"), restored: count("restored"),
    total: days.reduce((sum, d) => sum + d.total, 0), completed: days.reduce((sum, d) => sum + d.completed, 0),
    positive: days.reduce((sum, d) => sum + d.helpful, 0), negative: days.reduce((sum, d) => sum + d.negative, 0),
    top: [...uses].sort((a, b) => b[1] - a[1]).slice(0, 3),
  };
}

function WeeklyReport({ events }: { events: LearningEvent[] }) {
  const w = weeklySummary(events);
  return <section data-weekly-report className="mt-2 rounded-xl bg-inset p-3 tabular-nums">
    <h4 className="font-medium text-ink">{t("skills.digest.title")}</h4>
    <p>{w.start} – {w.end} UTC</p>
    <p className="mt-2">{t("skills.digest.changes", { created: w.created, updated: w.updated, restored: w.restored })}</p>
    <p>{w.total ? t("skills.health.completed", { completed: w.completed, total: w.total }) : t("skills.stats.noCalls")}</p>
    <p>{t("skills.stats.reviews", { positive: w.positive, negative: w.negative })}</p>
    {!!w.top.length && <p className="mt-2 break-words">{t("skills.digest.top")} · {w.top.map(([name, n]) => name + " × " + n).join(" · ")}</p>}
  </section>;
}

function Trend({ events }: { events: LearningEvent[] }) {
  const [span, setSpan] = useState(7);
  const [selected, select] = useState("");
  const days = trendDays(events, span);
  const peak = Math.max(1, ...days.map(day => day.total));
  const active = days.find(day => day.date === selected) ??
    days.findLast(day => day.total || day.helpful || day.negative) ?? days[span - 1]!;
  const total = days.reduce((sum, day) => sum + day.total, 0);
  const completed = days.reduce((sum, day) => sum + day.completed, 0);
  const summary = (day: typeof active) => [
    day.date, day.total ? t("skills.history.turns", { completed: day.completed, incomplete: day.incomplete }) : t("skills.stats.noCalls"),
    t("skills.stats.reviews", { positive: day.helpful, negative: day.negative }),
  ].join(" · ");
  return <div className="mt-3 rounded-xl bg-inset p-3" data-skill-trend>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="font-medium text-ink">{t("skills.stats.trend")}</span>
      <div className="flex gap-1">{[7, 30].map(n => <button type="button" key={n} aria-pressed={span === n}
        onClick={() => { setSpan(n); select(""); }} className="rounded-full px-2 py-1 aria-pressed:bg-ink aria-pressed:text-canvas">
        {t("skills.stats.days", { count: n })}
      </button>)}</div>
    </div>
    <p className="mt-2 text-ink tabular-nums">{total ? t("skills.stats.total", { total, rate: Math.round(completed * 100 / total) }) : t("skills.stats.noCalls")}</p>
    <div className="mt-3 flex h-24 items-stretch gap-px border-b border-hairline/50">
      {days.map(day => <button type="button" key={day.date} aria-label={summary(day)} title={summary(day)}
        aria-pressed={active.date === day.date} onClick={() => select(day.date)}
        className="relative flex min-w-0 flex-1 flex-col items-center justify-end rounded-t hover:bg-ink/5 aria-pressed:bg-ink/10">
        {(day.helpful + day.negative > 0) && <span className="absolute top-0 text-ink">•</span>}
        <span className="w-3/4 max-w-6 rounded-t-sm bg-warning" style={{ height: (day.incomplete / peak * 80) + "%" }} />
        <span className="w-3/4 max-w-6 bg-accent" style={{ height: (day.completed / peak * 80) + "%" }} />
      </button>)}
    </div>
    <div className="mt-1 flex justify-between tabular-nums"><span>{days[0]!.date.slice(5)}</span><span>UTC</span><span>{days[span - 1]!.date.slice(5)}</span></div>
    <p className="my-2 flex flex-wrap items-center gap-1.5">
      <span className="size-2 rounded-sm bg-accent" />{t("skills.stats.done")}
      <span className="ml-1 size-2 rounded-sm bg-warning" />{t("skills.stats.incomplete")}
      <span className="ml-1">• {t("skills.stats.rating")}</span>
    </p>
    <p role="status" className="tabular-nums text-ink">{summary(active)}</p>
    {active.total > 0 && <p>{t("skills.stats.split", { explicit: active.total - active.implicit, implicit: active.implicit })}</p>}
    <p className="mt-2 text-[11px]">{t("skills.stats.scope")}</p>
  </div>;
}

function TimelineBody({ botId, stamp }: { botId: string; stamp: string }) {
  const [events, setEvents] = useState<LearningEvent[] | null>();
  const [name, filter] = useState("");
  const [retry, reload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setEvents(undefined);
    void api<{ events: LearningEvent[] }>(`/api/bots/${botId}/skill-learning/insights`, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setEvents(result.events); })
      .catch(() => { if (!controller.signal.aborted) setEvents(null); });
    return () => controller.abort();
  }, [botId, stamp, retry]);
  if (!events) return events === null ? <p role="alert">{t("skills.trace.unavailable")} <button type="button" className="underline"
    onClick={() => reload(n => n + 1)}>{t("skills.history.reload")}</button></p> : <p role="status">…</p>;
  if (!events.length) return <p>{t("botPanel.learning.empty")}</p>;
  const names = [...new Set(events.map(event => event.name))];
  const current = names.includes(name) ? name : "";
  const visible = events.filter(event => !current || event.name === current);
  return <>
    <select className="mt-2 w-full rounded-lg bg-inset p-2 text-ink" value={current} onChange={event => filter(event.target.value)}
      aria-label={t("skills.stats.all")}>
      <option value="">{t("skills.stats.all")}</option>
      {names.map(skill => <option key={skill}>{skill}</option>)}
    </select>
    <WeeklyReport events={visible} />
    <Trend key={current} events={visible} />
    <h4 className="my-3 font-medium text-ink">{t("skills.stats.timeline")}</h4>
    <ol data-learning-events className="max-h-64 overflow-auto">
      {visible.map(event => <li key={event.revision} className="relative ml-1.5 border-l border-hairline pl-3 pb-3">
        <span className="absolute -left-1 top-1 size-2 rounded-full bg-accent" />
        <time dateTime={event.importedAt}>{new Date(event.importedAt).toLocaleString(intlLocale(), { dateStyle: "short", timeStyle: "short" })}</time>
        <p className="break-all font-medium text-ink">{t(`skills.stats.${event.action}`)} · {event.name}</p>
        <p className="break-words">{event.gist}</p>
        {event.rating && <p>{t("skills.stats.rating")} · {t(`skills.feedback.${event.rating.rating}`)}</p>}
      </li>)}
    </ol>
  </>;
}

export function LearningTimeline({ botId, stamp }: { botId: string; stamp: string }) {
  const [open, toggle] = useState(false);
  return <div className="mt-3 text-xs leading-relaxed text-ink-secondary">
    <button type="button" className="flex w-full items-center justify-between font-medium text-ink" data-learning-timeline
      aria-expanded={open} onClick={() => toggle(!open)}>{t("skills.digest.title")} · {t("skills.stats.title")}<span aria-hidden>{open ? "−" : "+"}</span></button>
    {open && <TimelineBody botId={botId} stamp={stamp} />}
  </div>;
}
