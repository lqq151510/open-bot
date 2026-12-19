import { writeFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathId } from "./skill-match.ts";
import { expect, it, vi } from "vitest";
import { createSkillUsageTracker, dailyUsageForBot, usageForBot } from "./skill-usage.ts";

const fixture = vi.hoisted(() => ({ dir: "" }));
vi.mock("./config.ts", () => ({ get DATA_DIR() { return fixture.dir; } }));

it("counts settled private commands once per version, including failed and early completions", () => {
  fixture.dir = mkdtempSync(join(tmpdir(), "omb-usage-"));
  try {
    const dir = join(fixture.dir, "skill-state", "first");
    mkdirSync(dir, { recursive: true });
    const skill = { name: "weekly-report", importedAt: "2026-12-14", sha256: "v1" };
    const other = { ...skill, name: "other" };
    const call = { botId: "first", skills: [skill, skill, other], at: 100 };
    const tracker = createSkillUsageTracker();
    tracker.complete("chat", "early", false);
    tracker.bind("chat", "early", call);
    tracker.complete("chat", "early", true);
    tracker.bind("chat", "late", { ...call, at: 200, skills: [skill] });
    tracker.complete("different", "late", false);
    expect(usageForBot("first")(skill)).toEqual({ completed: 0, incomplete: 1, lastUsedAt: 100 });
    tracker.complete("chat", "late", true);
    tracker.complete("chat", "late", true);
    expect(usageForBot("first")(skill)).toEqual({ completed: 1, incomplete: 1, lastUsedAt: 200 });
    expect(usageForBot("first")(other)).toEqual({ completed: 0, incomplete: 1, lastUsedAt: 100 });
    expect(usageForBot("first")({ ...skill, sha256: "v2" })?.completed).toBe(0);
    expect(usageForBot("first")({ ...skill, importedAt: "2026-12-15" })?.completed).toBe(0);
    expect(usageForBot("second")(skill)?.completed).toBe(0);
    expect(dailyUsageForBot("first")(skill)).toEqual({ "1970-01-01": { completed: 1, incomplete: 1 } });
    tracker.bind("chat", "last", { ...call, at: 30 * 86400000 });
    tracker.complete("chat", "last", true);
    expect(dailyUsageForBot("first")(skill)).toEqual({ "1970-01-31": { completed: 1, incomplete: 0 } });
    expect(usageForBot("first")(skill)?.completed).toBe(2);
    expect(readFileSync(join(dir, "usage.json"), "utf8")).not.toMatch(/weekly-report|chat|early|late/);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

it("keeps legacy totals out of dated buckets and attributes implicit reads to their UTC day", () => {
  fixture.dir = mkdtempSync(join(tmpdir(), "omb-legacy-usage-"));
  try {
    const dir = join(fixture.dir, "skill-state", "bot");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "usage.json");
    const skill = { name: "reports", importedAt: "2026-01-01", sha256: "v1" };
    const tracker = createSkillUsageTracker();
    tracker.bind("chat", "past", { botId: "bot", skills: [skill], at: 100 });
    tracker.complete("chat", "past", true);
    const legacy = JSON.parse(readFileSync(file, "utf8"));
    delete legacy[Object.keys(legacy)[0]!].daily;
    writeFileSync(file, JSON.stringify(legacy));
    expect(dailyUsageForBot("bot")(skill)).toBeUndefined();
    const path = "/private/reports/SKILL.md";
    tracker.bind("chat", "new", { botId: "bot", skills: [], indexed: [{ ...skill, description: "report", pathId: pathId(path) }],
      at: Date.parse("2026-04-02T02:00:00+08:00") });
    const tool = { eventId: "test", provider: "fake", createdAt: "2026-04-01T18:00:00Z", threadId: "chat", turnId: "new", itemId: "1", itemType: "tool" as const };
    tracker.observe({ ...tool, type: "item.started", title: "Read", input: JSON.stringify({ path }) });
    tracker.observe({ ...tool, type: "item.completed", ok: true });
    tracker.complete("chat", "new", false);
    expect(dailyUsageForBot("bot")(skill)).toEqual({ "2026-04-01": { completed: 0, incomplete: 1, implicit: 1 } });
    expect(usageForBot("bot")(skill)).toMatchObject({ completed: 1, incomplete: 1, implicit: 1 });
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});
