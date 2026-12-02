import type { BriefingInterval, LocalCalendarPreview, LocalRainForecast } from "../../shared/local-briefing";
import { intlLocale, t } from "./i18n";

const HALF_HOUR = 30 * 60_000;

export function calendarFreeTimes(preview: LocalCalendarPreview): BriefingInterval[] | null {
  if (preview.truncated) return null;
  const busy = preview.events.filter(event => event.busy).map(event => event.time).sort((a, b) => a.start - b.start);
  const free: BriefingInterval[] = [];
  for (const hours of preview.workingHours) {
    let cursor = hours.start;
    for (const event of busy) {
      if (event.end <= cursor) continue;
      if (event.start >= hours.end) break;
      if (event.start - cursor >= HALF_HOUR) free.push({ start: cursor, end: event.start });
      cursor = Math.max(cursor, event.end);
    }
    if (hours.end - cursor >= HALF_HOUR) free.push({ start: cursor, end: hours.end });
  }
  return free;
}

export function calendarBriefing(preview: LocalCalendarPreview) {
  const timeZone = preview.timeZone;
  const locale = intlLocale();
  const date = new Intl.DateTimeFormat(locale, { timeZone, weekday: "short", month: "short", day: "numeric" });
  const time = new Intl.DateTimeFormat(locale, { timeZone, hour: "numeric", minute: "2-digit" });
  const dateTime = new Intl.DateTimeFormat(locale, { timeZone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const timedRange = ({ start, end }: BriefingInterval) => date.format(start) === date.format(end)
    ? t("localBrief.range", { date: date.format(start), time: start === end ? time.format(start) : time.formatRange(start, end) })
    : dateTime.formatRange(start, end);
  const allDayRange = ({ start, end }: BriefingInterval) => {
    const last = Math.max(start, end - 1);
    const days = date.format(start) === date.format(last) ? date.format(start) : date.formatRange(start, last);
    return t("localBrief.allDayOn", { date: days });
  };
  const rows = preview.events.map(event => ({
    title: event.title.replace(/\s+/gu, " ").trim() || t("localBrief.untitled"),
    time: event.allDay ? allDayRange(event.time) : timedRange(event.time),
    calendar: event.calendar.replace(/\s+/gu, " ").trim(),
  }));
  const free = calendarFreeTimes(preview)?.map(timedRange) ?? null;
  const period = preview.period;
  const last = period.end - 1;
  const dates = date.format(period.start) === date.format(last) ? date.format(period.start) : date.formatRange(period.start, last);
  return { dates, rows, free, timeZone };
}

export function localBriefingText(calendar: ReturnType<typeof calendarBriefing> | null, weather: string | null): string {
  const lines: string[] = [];
  if (calendar) {
    lines.push(t("localBrief.scheduleFor", { dates: calendar.dates, zone: calendar.timeZone }));
    lines.push(...(calendar.rows.length ? calendar.rows.map(event => `- ${event.time} · ${event.title} (${event.calendar})`) : [t("localBrief.noEvents")]));
    if (calendar.free?.length) lines.push("", t("localBrief.freeTimes"), ...calendar.free.map(time => `- ${time}`));
    else lines.push("", t(calendar.free === null ? "localBrief.truncated" : "localBrief.noFreeTimes"));
  }
  if (weather) lines.push(...(lines.length ? [""] : []), t("localBrief.weather"), weather);
  return lines.join("\n").replaceAll("<", "&lt;");
}

export const rainForecastExample = '{"format":"openbot.rain.v1","place":"Zhengzhou","timeZone":"Asia/Shanghai","unit":"mm","daily":[["2026-12-02",4.1]],"hourly":[["2026-12-02T09:00:00+08:00",60]]}';

export function rainForecastLabels(forecast: LocalRainForecast) {
  const locale = intlLocale();
  const date = new Intl.DateTimeFormat(locale, { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
  const rain = new Intl.NumberFormat(locale, { style: "unit", unit: forecast.unit === "mm" ? "millimeter" : "inch", maximumFractionDigits: 2 });
  const chance = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  const hours = { timeZone: forecast.timeZone, hour: "numeric", minute: "2-digit" } as const;
  const hour = new Intl.DateTimeFormat(locale, hours);
  const exactHour = new Intl.DateTimeFormat(locale, { ...hours, timeZoneName: "shortOffset" });
  return {
    date: (day: string) => date.format(new Date(`${day}T00:00:00Z`)),
    rain: (value: number | null) => value === null ? t("localBrief.rainUnavailable") : rain.format(value),
    chance: (value: number | null) => value === null ? t("localBrief.rainUnavailable") : chance.format(value / 100),
    hour: (at: number) => hour.format(at),
    exactHour: (at: number) => exactHour.format(at),
  };
}

export function rainForecastText(forecast: LocalRainForecast): string {
  const labels = rainForecastLabels(forecast);
  return [`${forecast.place} · ${forecast.timeZone}`, ...forecast.daily.flatMap(({ date, rainfall }) => {
    const hours = forecast.hourly.filter((hour) => hour.date === date && hour.chance !== null);
    const day = `${labels.date(date)} · ${t("localBrief.dailyRain")} · ${labels.rain(rainfall)}`;
    return hours.length ? [day, `${t("localBrief.hourlyRain")} · ${hours.map(({ at, chance }) => `${labels.exactHour(at)} ${labels.chance(chance)}`).join(", ")}`] : [day];
  })].join("\n");
}
