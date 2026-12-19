import { useRef, useState } from "react";
import { idleDays, skillRecommendation } from "../../../shared/skill-health";
import { api, useStore, type Bot } from "@/state/store";
import { t } from "@/lib/i18n";
import type { ManagedSkill } from "../bot-settings/SkillsSection";

function Suggestion({ bot, skill, action, refresh }: {
  bot: Bot; skill: ManagedSkill; action: "reuse" | "archive"; refresh: () => Promise<void>;
}) {
  const { state } = useStore();
  const peers = (state.bots ?? []).filter(b => b.id !== bot.id && !b.hidden && b.threadId);
  const [target, choose] = useState("");
  const [status, set] = useState<"confirm" | "saving" | "pending" | "failed">();
  const lock = useRef(false);
  const reuse = action === "reuse";
  if (reuse && (!peers.length || state.config?.features?.skillAuthoring === false)) return null;
  async function submit() {
    if (lock.current) return;
    lock.current = true;
    set("saving");
    try {
      await api("/api/bots/" + bot.id + "/skills/" + skill.name + "/recommendation", {
        method: "POST", body: JSON.stringify({ revision: skill.matchRevision, action, target: reuse ? target : undefined }),
      });
      set("pending");
      await refresh();
    } catch {
      set("failed");
    } finally {
      lock.current = false;
    }
  }
  const disabled = bot.busy || status === "saving" || status === "pending";
  return <div data-recommendation={action} className="mt-2 space-y-1.5 rounded-xl bg-inset p-3 text-xs text-ink-secondary">
    <p className="break-words font-medium text-ink">{skill.name} · {reuse ? t("skills.digest.reuse") : t("skills.digest.idle", { days: idleDays })}</p>
    <p>{t(reuse ? "skills.digest.copyHint" : "skills.digest.keep")}</p>
    {reuse && <select className="w-full rounded-lg bg-composer p-2" aria-label={t("skills.digest.choose")} value={target}
      disabled={status === "saving"} onChange={e => { choose(e.target.value); set(undefined); }}>
      <option value="">{t("skills.digest.choose")}</option>
      {peers.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
    </select>}
    {status === "pending" ? <p role="status">{t(reuse ? "skills.digest.pending" : "skills.digest.archived")}</p> :
      <button type="button" disabled={disabled || (reuse && !peers.some(b => b.id === target))}
        className="rounded-lg bg-ink px-3 py-1.5 text-canvas disabled:opacity-50"
        onClick={() => !reuse && status !== "confirm" ? set("confirm") : void submit()}>
        {status === "saving" ? "…" : t(reuse ? "skills.digest.send" : status === "confirm" ? "skills.digest.confirm" : "skills.digest.archive")}
      </button>}
    {status === "confirm" && <button type="button" className="ml-2 underline" onClick={() => set(undefined)}>{t("common.cancel")}</button>}
    {status === "failed" && <p role="alert">{t("skills.digest.error")}</p>}
  </div>;
}

export function Recommendations({ bot, skills, pending, refresh }: {
  bot: Bot; skills: ManagedSkill[]; pending: { name: string }[]; refresh: () => Promise<void>;
}) {
  return <>{skills.map(skill => {
    const action = skillRecommendation(skill);
    return action && skill.matchRevision && !pending.some(item => item.name === skill.name)
      ? <Suggestion key={bot.id + skill.matchRevision + action} bot={bot} skill={skill} action={action} refresh={refresh} /> : null;
  })}</>;
}
