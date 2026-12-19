import { expect, it } from "vitest";
import { matchSkill, skillConflicts, explainMatch } from "./skill-match.ts";

const base = { name: "weekly-report", description: "Writes the weekly status report.", pathId: "a", importedAt: "today", sha256: "v1" };

it("matches task words in Chinese and English, skipping ambiguous and negated requests", () => {
  const skills = [base, { ...base, name: "monthly-report", description: "整理月报" }];
  expect(matchSkill("帮我整理这周的项目进度", skills)).toBe("weekly-report");
  expect(matchSkill("Write the weekly report", skills)).toBe("weekly-report");
  expect(matchSkill("帮我整理月报", skills)).toBe("monthly-report");
  expect(matchSkill("帮我清洗销售表格", [{ ...base, name: "sales", description: "清洗销售表格" }])).toBe("sales");
  expect(matchSkill("weekly report", [base, { ...base, name: "report-weekly" }])).toBeUndefined();
  for (const text of ["不要写周报", "don't use the weekly report", "/weekly-report", "https://example.org/weekly-report", "report", "你好"]) {
    expect(matchSkill(text, skills)).toBeUndefined();
  }
});

it("explains only a unique match without persisting the typed words", () => {
  expect(explainMatch("Write weekly report for secret-client", [base])).toEqual({
    name: "weekly-report", nameHits: 2, descriptionHits: 0,
  });
  expect(explainMatch("weekly report", [base, { ...base, name: "report-weekly" }])).toBeUndefined();
});

it("distinguishes identical descriptions from overlapping triggers and skips self", () => {
  const check = skillConflicts([base, { name: "sales", description: "整理销售月报" }]);
  expect(check(base)).toEqual([]);
  expect(check({ name: "weekly", description: "WRITES the weekly status report!" })).toEqual([{ name: base.name, kind: "duplicate" }]);
  expect(check({ name: "report-weekly", description: "Prepare progress notes" })).toEqual([{ name: base.name, kind: "overlap" }]);
  expect(check({ name: "revenue", description: "整理销售月报表" })).toEqual([{ name: "sales", kind: "overlap" }]);
  expect(check({ name: "docs", description: "Read status" })).toEqual([]);
});

it("honors opt-outs and breaks ties without bypassing relevance or negation", () => {
  const other = { ...base, name: "report-weekly", matching: "prefer" as const };
  expect(matchSkill("weekly report", [{ ...base, matching: "manual" }])).toBeUndefined();
  expect(matchSkill("weekly report", [base, other])).toBe(other.name);
  expect(matchSkill("weekly report", [{ ...base, matching: "prefer" }, other])).toBeUndefined();
  expect(matchSkill("不要写周报", [other])).toBeUndefined();
  expect(matchSkill("weather forecast", [other])).toBeUndefined();
});
