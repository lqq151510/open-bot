// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { weeklySummary } from "./LearningTimeline";
import { skillRecommendation, healthIssue, lastCheck, observeUpdate } from "../../../shared/skill-health";
import { SkillReminder } from "./SkillHealth";

const api = vi.hoisted(() => vi.fn());
vi.mock("@/state/store", () => ({ api }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));

it("separates installed versions, failed drafts, and insufficient evidence", () => {
  const reports = [{ at: 10, automatic: true, failed: false, candidate: "draft", baseline: "current",
    results: [{ check: "contains", candidate: "fail", baseline: "pass" } as const] }];
  expect(lastCheck(reports, "current")).toBe("pass");
  expect(lastCheck(reports, undefined, "draft")).toBe("fail");
  expect(lastCheck(reports, "other")).toBe("unknown");
  expect(lastCheck([{ ...reports[0]!, failed: true }], "current")).toBe("incomplete");
  expect(healthIssue({ enabled: true, usage: { completed: 0, incomplete: 2 } })).toBeUndefined();
  expect(healthIssue({ enabled: true, usage: { completed: 2, incomplete: 2 } })).toBe("unfinished");
  expect(healthIssue({ enabled: false, checkStatus: "fail" })).toBeUndefined();
});

it("requires both samples and an unrounded 20 point decline, and waits for pending proposals", () => {
  const observe = (done: number, total: number, prior: number, pending = false) =>
    observeUpdate({ completed: done, incomplete: total - done }, { completed: prior, incomplete: 0 }, "previous", pending)?.rollback;
  expect(observe(0, 4, 5)).toBe(false);
  expect(observe(0, 5, 4)).toBe(false);
  expect(observe(4, 5, 5)).toBe(true);
  expect(observe(4, 5, 5, true)).toBe(false);
  expect(observe(81, 101, 5)).toBe(false);
  expect(observe(5, 6, 5)).toBe(false);
});

it("keeps dismissal specific to the used skill version and issue", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = async (key: string, revision: string) => {
    api.mockResolvedValue({ alerts: ["other", "weekly"].map(name => ({ name, revision, issue: "regression" })) });
    await act(async () => root.render(createElement(SkillReminder, { key, botId: "alpha", names: ["weekly"] })));
  };
  try {
    await render("1", "v1");
    expect(host.textContent).toContain("weekly");
    await act(async () => host.querySelector("button")!.click());
    await render("2", "v1");
    expect(host.textContent).toBe("");
    await render("3", "v2");
    expect(host.textContent).toContain("weekly");
  } finally {
    await act(async () => root.unmount());
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});

it("bounds weekly totals to seven UTC dates while merging uses across revisions", () => {
  const now = Date.parse("2026-12-15T01:00Z");
  const event = { name: "notes", revision: "a", gist: "Notes", action: "created" as const, importedAt: "2026-12-08T23:59Z" };
  const uses = { completed: 2, incomplete: 1 };
  expect(weeklySummary([
    { ...event, daily: { "2026-12-08": uses, "2026-12-09": uses } },
    { ...event, revision: "b", action: "updated", importedAt: "2026-12-15T00:30Z", daily: { "2026-12-15": uses } },
  ], now)).toMatchObject({ created: 0, updated: 1, completed: 4, total: 6, top: [["notes", 6]] });
});

it("recommends idle skills only with reliable usage and requires evidence for reuse", () => {
  const now = Date.parse("2026-12-01T00:00Z");
  const base = { enabled: true, importedAt: "2026-11-01T00:00Z" };
  const usage = { completed: 4, incomplete: 1, lastUsedAt: now };
  expect(skillRecommendation(base, now)).toBeUndefined();
  expect(skillRecommendation({ ...base, usage: { completed: 0, incomplete: 0 } }, now)).toBe("archive");
  expect(skillRecommendation({ ...base, usage }, now)).toBeUndefined();
  expect(skillRecommendation({ ...base, usage, checkStatus: "pass" }, now)).toBe("reuse");
  expect(skillRecommendation({ ...base, usage, checkStatus: "fail" }, now)).toBeUndefined();
});
