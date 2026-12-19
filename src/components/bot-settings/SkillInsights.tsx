import { intlLocale, t } from "@/lib/i18n";
import type { SkillQuality, SkillUsage } from "../../../shared/skill-insights";

export function SkillConflicts({ issues }: { issues?: import("../../../shared/skill-insights").SkillConflict[] }) {
  return <>{issues?.map(issue => <p key={issue.name} className="mt-1 break-words text-xs text-warning">
    {t(issue.kind === "duplicate" ? "skills.trace.duplicate" : "skills.trace.overlap", { name: issue.name })}
  </p>)}</>;
}

export function SkillInsights({ quality, usage }: { quality?: SkillQuality; usage?: SkillUsage }) {
  if (!quality && !usage) return null;
  const checks = quality ? [
    [quality.trigger, t("skills.check.trigger")],
    [quality.procedure, t("skills.check.procedure")],
    [quality.verification, t("skills.check.verification")],
    [quality.safeToSave, t("skills.check.scan")],
  ] as const : [];
  return (
    <div className="mt-1.5 space-y-1 text-[12px] leading-relaxed text-ink-secondary">
      {quality && <ul className="flex flex-wrap gap-x-3 gap-y-1">
        {checks.map(([passed, label]) => <li key={label} className={passed ? undefined : "text-warning"}>
          {passed ? "✓" : "⚠"} {label}
        </li>)}
      </ul>}
      {usage && <p>{t(usage.implicit ? "skills.usage.split" : "skills.usage.summary", { count: usage.completed + usage.incomplete - (usage.implicit ?? 0), implicit: usage.implicit ?? 0, completed: usage.completed, incomplete: usage.incomplete })}</p>}
      {usage?.lastUsedAt !== undefined && <p>{t("skills.usage.last", {
        time: new Date(usage.lastUsedAt).toLocaleString(intlLocale(), { dateStyle: "short", timeStyle: "short" }),
      })}</p>}
    </div>
  );
}
