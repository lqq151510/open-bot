import { createHash } from "node:crypto";
import type { InvokedSkill } from "./skill-usage.ts";

export type IndexedSkill = InvokedSkill & { description: string; pathId: string; matching?: "manual" | "prefer" };
export const pathId = (file: string) => createHash("sha256").update(file).digest("hex");

const stop = new Set("帮我 请帮 请你 需要 一个 可以 进行 the and for from with help please make write this that can you want need how use using into about your create".split(" "));
const normalize = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[-_]/g, " ");
function terms(text: string) {
  const result = new Set<string>();
  if (/周报|週報|(?:本周|这周|這週|本週).{0,10}(?:进展|进度|進度|進展|总结|總結)/u.test(text)) {
    result.add("weekly");
    result.add("report");
  }
  if (/月报|月報/u.test(text)) {
    result.add("monthly");
    result.add("report");
  }
  for (const word of normalize(text).match(/[a-z0-9]{3,}|\p{Script=Han}{2,}/gu) ?? []) {
    if (/^[a-z0-9]/.test(word)) {
      if (!stop.has(word)) result.add(word);
    } else {
      for (let i = 1; i < word.length; i++) {
        const pair = word.slice(i - 1, i + 1);
        if (!stop.has(pair)) result.add(pair);
      }
    }
  }
  return result;
}

export function matchSkill(text: string, skills: readonly IndexedSkill[]) {
  return explainMatch(text, skills)?.name;
}

export function explainMatch(text: string, skills: readonly IndexedSkill[]) {
  if (!text.trim() || text.length > 2000 || /https?:|\x60|(?:^|\s)\/|不要|别用|不用|禁用|关闭|避免|不使用|不需要|忽略|別用|停用|\b(?:no|not|never|without|disable|ignore|don['’]t)\b/i.test(text)) return;
  const query = terms(text);
  const normalized = normalize(text);
  let best = 0;
  let selected: { name: string; nameHits: number; descriptionHits: number } | undefined;
  for (const skill of skills) {
    if (skill.matching === "manual") continue;
    const name = terms(skill.name);
    const description = terms(skill.description);
    const hits = [...query].filter(term => name.has(term) || description.has(term));
    const exact = name.size >= 2 && [...name].every(term => query.has(term));
    const named = name.size === 1 && skill.name.length >= 5 && query.has(skill.name);
    const shortTitle = /^\p{Script=Han}{2,4}$/u.test(skill.description) && normalized.includes(skill.description);
    if (!exact && !named && !shortTitle && hits.length < 2) continue;
    const score = (skill.matching === "prefer" ? 0.5 : 0) + (exact || named || shortTitle ? 5 : 0) + hits.reduce((n, term) => n + (name.has(term) ? 2 : 1), 0);
    if (score > best) {
      const nameHits = hits.filter(term => name.has(term)).length;
      selected = { name: skill.name, nameHits, descriptionHits: hits.length - nameHits };
      best = score;
    } else if (score === best) selected = undefined;
  }
  return selected;
}

type SkillLabel = { name: string; description: string };
const label = (skill: SkillLabel) => ({
  name: skill.name,
  title: [...terms(skill.name)].sort().join(" "),
  description: normalize(skill.description).replace(/[^\p{L}\p{N}]+/gu, " ").trim(),
  triggers: terms(skill.description.slice(0, 512)),
});

export function skillConflicts(skills: readonly SkillLabel[]) {
  const labels = skills.map(label);
  return (skill: SkillLabel) => {
    const current = label(skill);
    const issues: import("../shared/skill-insights.ts").SkillConflict[] = [];
    for (const other of labels) {
      if (other.name === current.name) continue;
      if (current.description && current.description === other.description) {
        issues.push({ name: other.name, kind: "duplicate" });
        continue;
      }
      const sameTitle = current.title.includes(" ") && current.title === other.title;
      const largest = Math.max(current.triggers.size, other.triggers.size);
      const smallest = Math.min(current.triggers.size, other.triggers.size);
      if (!sameTitle && (smallest < 3 || smallest < largest * 0.8)) continue;
      const common = [...current.triggers].filter(term => other.triggers.has(term)).length;
      if (sameTitle || common >= largest * 0.8) issues.push({ name: other.name, kind: "overlap" });
    }
    return issues.sort((a, b) => a.kind.localeCompare(b.kind)).slice(0, 3);
  };
}
