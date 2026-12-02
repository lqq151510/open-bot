const FORMAT = "openbot.rain.v1";
const MAX_TEXT = 2000;
const MAX_FORECAST = 12_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const HOUR = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::00)?(?:Z|[+-]\d{2}:\d{2})$/u;
const textOnly = (text) => text.length > 0 && text.length <= MAX_TEXT ? { status: "ready", text } : { status: "unavailable" };
const amount = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;

function validDate(value) {
  if (typeof value !== "string" || !DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

function parseForecast(value) {
  const { place, timeZone, unit, daily, hourly = [] } = value;
  if (typeof place !== "string" || !place.trim() || place.length > 120 || /\p{Cc}/u.test(place) || typeof timeZone !== "string" || !/^[A-Za-z][A-Za-z0-9_+/-]{0,79}$/u.test(timeZone)) return null;
  if (unit !== "mm" && unit !== "in") return null;
  if (!Array.isArray(daily) || daily.length < 1 || daily.length > 7 || !Array.isArray(hourly) || hourly.length > 175) return null;
  const local = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const dates = new Map();
  for (const pair of daily) {
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    const [date, rainfall] = pair;
    if (!validDate(date) || dates.has(date) || (rainfall !== null && !amount(rainfall))) return null;
    dates.set(date, { date, rainfall });
  }
  const hours = new Map();
  for (const pair of hourly) {
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    const [when, chance] = pair;
    if (typeof when !== "string" || !HOUR.test(when) || !validDate(when.slice(0, 10)) || (chance !== null && (!amount(chance) || chance > 100))) return null;
    const at = Date.parse(when);
    if (!Number.isFinite(at) || hours.has(at)) return null;
    const parts = Object.fromEntries(local.formatToParts(at).map(({ type, value }) => [type, value]));
    const date = `${parts.year}-${parts.month}-${parts.day}`;
    if (!dates.has(date) || parts.minute !== "00") return null;
    hours.set(at, { at, date, chance });
  }
  return { place: place.trim(), timeZone: local.resolvedOptions().timeZone, unit,
    daily: [...dates.values()].sort((left, right) => left.date.localeCompare(right.date)), hourly: [...hours.values()].sort((left, right) => left.at - right.at) };
}

export function weatherOutput(stdout) {
  const text = stdout.trim();
  if (text.length > MAX_FORECAST) return { status: "unavailable" };
  let parsed;
  try { parsed = JSON.parse(text); } catch { return textOnly(text); }
  if (parsed?.format !== FORMAT) return textOnly(text);
  try {
    const forecast = parseForecast(parsed);
    return forecast ? { status: "ready", text: forecast.place, forecast } : { status: "unavailable" };
  } catch { return { status: "unavailable" }; }
}
