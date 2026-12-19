import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { readLibrary, removeTrials, saveReport, saveSuite, suiteInput } from "./skill-trial-store.ts";

const fixture = vi.hoisted(() => ({ dir: "" }));
vi.mock("./config.ts", () => ({ get DATA_DIR() { return fixture.dir; } }));

it("keeps the latest 20 summaries across case changes without persisting outputs or mixing bots", () => {
  fixture.dir = mkdtempSync(join(tmpdir(), "omb-trial-library-"));
  try {
    const dir = join(fixture.dir, "skill-state", "alpha");
    mkdirSync(dir, { recursive: true });
    const cases = [{ input: "sample request", check: "contains" as const, expected: "done" }];
    const suite = saveSuite("alpha", "weekly", { cases, etag: "", automatic: true })!;
    for (let i = 0; i < 21; i++) {
      saveReport("alpha", "weekly", String(i), "base", cases, i === 20 ? undefined : [
        { candidate: { text: "private answer", verdict: "fail" }, baseline: { text: "previous", verdict: "pass" } },
      ], true);
    }
    expect(readLibrary("beta", "weekly").reports).toHaveLength(0);
    expect(readLibrary("alpha", "other").cases).toHaveLength(0);
    expect(saveSuite("alpha", "weekly", { etag: "", cases: [], automatic: false })).toBeUndefined();
    const data = saveSuite("alpha", "weekly", { etag: suite.etag, cases: [], automatic: false })!;
    expect(data.reports).toHaveLength(20);
    expect(data.reports.at(-1)?.candidate).toBe("1");
    expect(data.reports[0]).toMatchObject({ failed: true, results: [] });
    expect(data.reports[1]!.results[0]).toMatchObject({ candidate: "fail", baseline: "pass" });
    const file = join(dir, "trials-weekly.json");
    expect(readFileSync(file, "utf8")).not.toMatch(/sample request|private answer|previous/);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    removeTrials("alpha", "weekly");
    expect(readLibrary("alpha", "weekly")).toEqual({ etag: "", automatic: false, cases: [], reports: [] });
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

it("requires at least one automatic criterion for every gated case", () => {
  const manual = { input: "Example", check: "manual", expected: "" };
  expect(suiteInput.safeParse({ etag: "", automatic: false, repair: true, cases: [manual] }).success).toBe(false);
  expect(suiteInput.safeParse({ etag: "", automatic: true, cases: [] }).success).toBe(false);
  expect(suiteInput.safeParse({ etag: "", automatic: true, cases: [manual] }).success).toBe(false);
  expect(suiteInput.safeParse({ etag: "", automatic: false, cases: [manual] }).success).toBe(true);
});
