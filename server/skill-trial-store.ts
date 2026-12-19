import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { TrialLibrary, TrialRow, TrialCase } from "../shared/skill-trial.ts";
import { isSkillName, scanSkillText } from "../shared/skill-md.ts";
import { DATA_DIR } from "./config.ts";
import { memoryBodyRefused } from "./memory-secret.ts";
import { redactSecretsInText } from "./redact.ts";
import { writeFileAtomic } from "./atomic.ts";

const safe = (text: string) => !memoryBodyRefused(text) && !scanSkillText(text).length && redactSecretsInText(text) === text;
export const trialCase = z.object({
  input: z.string().trim().min(1).max(1200).refine(safe),
  check: z.enum(["contains", "excludes", "maxLines", "manual"]),
  expected: z.string().trim().max(160).refine(safe),
}).strict().refine(c => c.check === "manual" ? !c.expected :
  c.check === "maxLines" ? /^[1-9]\d?$/.test(c.expected) : Boolean(c.expected));

export const trialLocks = new Set<string>();
export const suiteInput = z.object({
  etag: z.string().max(36), cases: z.array(trialCase).max(3), automatic: z.boolean(), repair: z.boolean().optional(),
}).strict().refine(s => !s.repair || s.automatic).refine(s => !s.automatic || (s.cases.length > 0 && s.cases.every(c => c.check !== "manual")));
const verdict = z.enum(["pass", "fail", "manual"]);
const report = z.object({
  at: z.number(), candidate: z.string(), baseline: z.string().optional(), automatic: z.boolean(), failed: z.boolean(), repair: z.boolean().optional(),
  results: z.array(z.object({ check: z.enum(["contains", "excludes", "maxLines", "manual"]), candidate: verdict, baseline: verdict.optional() })).max(3),
});
const limit = 20;
function path(botId: string, name: string) {
  if (!isSkillName(name)) throw new Error("Invalid skill");
  return join(DATA_DIR, "skill-state", botId, "trials-" + name + ".json");
}

export function readLibrary(botId: string, name: string): TrialLibrary {
  try {
    const { reports, ...suite } = JSON.parse(readFileSync(path(botId, name), "utf8"));
    return { ...suiteInput.parse(suite), reports: z.array(report).max(limit).parse(reports) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { etag: "", cases: [], automatic: false, reports: [] };
  }
}

function write(botId: string, name: string, data: TrialLibrary) {
  writeFileAtomic(path(botId, name), JSON.stringify(data), { mode: 0o600 });
  return data;
}

export function saveSuite(botId: string, name: string, input: z.infer<typeof suiteInput>) {
  const current = readLibrary(botId, name);
  if (current.etag !== input.etag) return;
  return write(botId, name, { reports: current.reports, ...input, etag: randomUUID() });
}

export function saveReport(botId: string, name: string, candidate: string, baseline: string | undefined,
  cases: TrialCase[], rows: TrialRow[] | undefined, automatic: boolean, repair?: boolean) {
  const data = readLibrary(botId, name);
  const results = (rows ?? []).map((row, i) => ({
    check: cases[i]!.check, candidate: row.candidate.verdict, baseline: row.baseline?.verdict,
  }));
  data.reports.unshift({ at: Date.now(), candidate, baseline, automatic, repair, failed: !rows, results });
  data.reports.length = Math.min(data.reports.length, limit);
  return write(botId, name, data);
}

export function removeTrials(botId: string, name: string) {
  rmSync(path(botId, name), { force: true });
}
