import assert from "node:assert/strict";
import { test } from "node:test";
import { runWeatherShortcut } from "./local-calendar.mjs";

const sample = {
  format: "openbot.rain.v1", place: "New York", timeZone: "America/New_York", unit: "in",
  daily: [["2026-11-02", null], ["2026-11-01", 0.25]],
  hourly: [["2026-11-01T01:00:00-05:00", 60], ["2026-11-01T01:00:00-04:00", 0], ["2026-11-02T08:00:00-05:00", null]],
};
const run = (value) => runWeatherShortcut(async () => ({ stdout: JSON.stringify(value) }));

test("reads forecast fields from the same opted-in native Shortcut, distinguishing repeated local hours and missing values", async () => {
  const result = await runWeatherShortcut(async (program, args, options) => {
    assert.equal(program, "/usr/bin/shortcuts");
    assert.deepEqual(args, ["run", "OpenBot Weather", "--output-type", "public.plain-text"]);
    assert.equal(options.timeout, 30_000);
    return { stdout: JSON.stringify(sample) };
  });
  assert.deepEqual(result, {
    status: "ready", text: "New York", forecast: { place: "New York", timeZone: "America/New_York", unit: "in",
      daily: [{ date: "2026-11-01", rainfall: 0.25 }, { date: "2026-11-02", rainfall: null }],
      hourly: [
        { at: Date.parse("2026-11-01T05:00:00Z"), date: "2026-11-01", chance: 0 },
        { at: Date.parse("2026-11-01T06:00:00Z"), date: "2026-11-01", chance: 60 },
        { at: Date.parse("2026-11-02T13:00:00Z"), date: "2026-11-02", chance: null },
      ] },
  });
});

test("accepts plain weather prose and keeps forecast gaps instead of filling them", async () => {
  assert.deepEqual(await runWeatherShortcut(async () => ({ stdout: "\nCloudy, occasional showers.\n" })), { status: "ready", text: "Cloudy, occasional showers." });
  assert.deepEqual((await run({ ...sample, hourly: undefined })).forecast.hourly, []);
  for (const fields of [
    { timeZone: "Spider/Invalid" }, { unit: "percent" },
    { daily: [["2026-02-30", 1]] }, { daily: [["2026-11-01", -1]] },
    { hourly: [["2026-11-01T13:00:00-05:00", 101]] },
    { hourly: [["2026-11-01T13:00:00", 10]] },
    { hourly: [["2026-11-08T13:00:00-05:00", 10]] },
  ]) assert.deepEqual(await run({ ...sample, ...fields }), { status: "unavailable" });
});
