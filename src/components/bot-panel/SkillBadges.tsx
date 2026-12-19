import { t } from "@/lib/i18n";
import type { Message } from "@/state/store";
import { SkillReminder } from "./SkillHealth";

export function SkillBadges({ botId, message, busy, onRegenerate }: {
  botId: string; message: Message; busy?: boolean; onRegenerate?: (skipSkill?: string) => void;
}) {
  if (!message.skillUses?.length) return null;
  return <>
    <div className="mt-2 flex flex-wrap gap-1">
      {message.skillUses.map(use => <details key={use.name} data-skill-use={use.via}
        className="max-w-full break-words rounded-xl bg-ink/[0.06] px-2 py-1 text-[11px] text-ink-secondary">
        <summary className="cursor-pointer break-all">{t(use.via === "command" ? "skills.trace.command" : "skills.trace.read", { name: use.name })}</summary>
        <p className="mt-1">{use.via === "command" ? t("skills.trace.explicit") : use.match
          ? t("skills.trace.match", { names: use.match.nameHits, descriptions: use.match.descriptionHits })
          : t("skills.trace.observed")}</p>
        {onRegenerate && !busy && <button type="button" className="mt-1 text-accent hover:underline"
          onClick={() => onRegenerate(use.name)}>{t("skills.trace.retry", { name: use.name })}</button>}
      </details>)}
    </div>
    {onRegenerate && !busy &&
      <SkillReminder key={botId + message.id} botId={botId} names={message.skillUses.map(use => use.name)} />}
  </>;
}
