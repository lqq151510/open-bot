import type { SkillFeedback, SkillUsage } from "./skill-insights.ts";
import type { TrialReport } from "./skill-trial.ts";

export type CheckStatus = "pass" | "fail" | "unknown" | "incomplete";

export function lastCheck(reports: TrialReport[], revision?: string, stage?: string): CheckStatus {
  for (const report of reports) {
    const candidate = report.candidate === revision || report.candidate === stage;
    if (!candidate && (!revision || report.baseline !== revision)) continue;
    if (report.failed) return "incomplete";
    const results = report.results.map(row => candidate ? row.candidate : row.baseline);
    if (results.includes("fail")) return "fail";
    if (results.length && results.every(v => v === "pass")) return "pass";
  }
  return "unknown";
}

export const observationMinimum = 5;
export const rollbackDrop = 20;

export function observeUpdate(current: SkillUsage | undefined, previous: SkillUsage | undefined, target: string, pending: boolean) {
  if (!current || !previous) return;
  const count = current.completed + current.incomplete;
  const prior = previous.completed + previous.incomplete;
  const ready = count >= observationMinimum && prior >= observationMinimum;
  const decline = previous.completed * count - current.completed * prior;
  return {
    target, count, prior,
    before: prior ? Math.round(previous.completed * 100 / prior) : undefined,
    after: count ? Math.round(current.completed * 100 / count) : undefined,
    rollback: !pending && ready && decline * 100 >= rollbackDrop * count * prior,
  };
}

export type SkillObservation = NonNullable<ReturnType<typeof observeUpdate>>;

export function healthIssue(skill: {
  observation?: SkillObservation;
  enabled: boolean; feedback?: SkillFeedback; usage?: SkillUsage; checkStatus?: CheckStatus;
}) {
  if (!skill.enabled) return;
  if (skill.observation?.rollback) return "rollback";
  if (skill.checkStatus === "fail") return "regression";
  if (skill.feedback && skill.feedback.rating !== "helpful") return "negative";
  const { completed, incomplete } = skill.usage ?? { completed: 0, incomplete: 0 };
  if (completed + incomplete >= 3 && incomplete >= completed) return "unfinished";
}

export interface SkillAlert {
  name: string;
  revision: string;
  issue: NonNullable<ReturnType<typeof healthIssue>>;
}

export const idleDays = 30;

export function skillRecommendation(skill: {
  enabled: boolean; importedAt?: string; reactivatedAt?: number; usage?: SkillUsage; feedback?: SkillFeedback;
  checkStatus?: CheckStatus; observation?: SkillObservation; warnings?: string[];
}, now = Date.now()) {
  const usage = skill.usage;
  if (!skill.enabled || !usage || !skill.importedAt) return;
  const total = usage.completed + usage.incomplete;
  const since = Math.max(Date.parse(skill.importedAt), skill.reactivatedAt ?? 0, usage.lastUsedAt ?? 0);
  if ((!total || usage.lastUsedAt) && now - since >= idleDays * 86400000) return "archive";
  if (total >= 5 && usage.completed * 5 >= total * 4 && !healthIssue(skill) &&
      !skill.warnings?.length && skill.checkStatus !== "incomplete" &&
      (skill.feedback?.rating === "helpful" || skill.checkStatus === "pass")) return "reuse";
}
