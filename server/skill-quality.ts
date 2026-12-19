import type { SkillQuality } from "../shared/skill-insights.ts";
import { parseSkillMd, scanSkillText } from "../shared/skill-md.ts";
import { memoryBodyRefused } from "./memory-secret.ts";
import { redactSecretsInText } from "./redact.ts";

export function assessSkill(text: string, gist = "") {
  const parsed = parseSkillMd(text);
  const body = "error" in parsed ? "" : parsed.body;
  const sections = new Map<string, string>();
  let heading = "";
  let fence = "";
  for (const line of body.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
      continue;
    }
    if (fence) continue;
    const title = /^#{1,6}\s+(.+)/.exec(line);
    if (title) heading = title[1]!.trim().toLowerCase();
    else if (heading && line.trim()) sections.set(heading, (sections.get(heading) ?? "") + "\n" + line.trim());
  }
  const section = (...names: string[]) => names.map(name => sections.get(name)).find(Boolean)?.trim() ?? "";
  const procedure = section("procedure", "steps", "操作步骤", "步骤", "操作步驟", "步驟");
  const content = text + "\n" + gist;
  const meaningful = (value: string) => {
    const plain = value.replace(/^(?:[-*]|\d+[.)、])\s*/, "").trim();
    return /[\p{L}]{2}/u.test(plain) && !/^(?:todo|tbd|n\/a|待补充|待補充)[.!。]?$/i.test(plain);
  };
  const quality: SkillQuality = {
    trigger: meaningful(section("when to use", "适用场景", "使用场景", "適用場景", "使用場景", "何时使用", "何時使用")),
    procedure: meaningful(procedure) && /^\d+[.)、]\s*\S/m.test(procedure),
    verification: meaningful(section("verification", "验证", "验证方法", "驗證", "驗證方法")),
    safeToSave: !("error" in parsed) && !memoryBodyRefused(content) && redactSecretsInText(content) === content && !scanSkillText(content).length,
  };
  return { quality, procedure: procedure.normalize("NFKC").toLowerCase().replace(/\s+/g, " ") };
}
