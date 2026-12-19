import { useRef, useState } from "react";
import { t } from "@/lib/i18n";
import { skillReviewEnabled } from "@/lib/feature-flags";
import { api, useStore, type Bot } from "@/state/store";
import type { ManagedSkill } from "./SkillsSection";

export function SkillActions({ bot, skill, skills, pending, refresh }: {
  bot: Bot; skill: ManagedSkill; skills: ManagedSkill[]; pending: boolean; refresh: () => Promise<void>;
}) {
  const { state } = useStore();
  const [status, setStatus] = useState<"saving" | "generating" | "pending" | "nothing" | "error">();
  const lock = useRef(false);
  if (!skill.matchRevision || state.config?.team) return null;
  const busy = status === "saving" || status === "generating";
  const base = `/api/bots/${bot.id}/skills/${skill.name}`;
  const sources = (skill.conflicts ?? []).flatMap(issue =>
    skills.filter(s => s.name === issue.name && s.enabled && s.matchRevision));
  const negative = skill.feedback && skill.feedback.rating !== "helpful";
  const canPropose = skill.feedbackRevision && (negative || sources.length > 0) && !pending &&
    skillReviewEnabled(state.config) && bot.skillLearning?.mode !== "off";
  async function submit(matching?: string, source?: ManagedSkill) {
    if (lock.current) return;
    lock.current = true;
    setStatus(matching ? "saving" : "generating");
    try {
      if (matching) {
        await api(base + "/matching", { method: "POST", body: JSON.stringify({ matching, revision: skill.matchRevision }) });
        setStatus(undefined);
      } else {
        const result = await api<{ pending: boolean }>(base + "/proposal", {
          method: "POST", timeoutMs: 190000, body: JSON.stringify({
            threadId: bot.threadId, revision: skill.feedbackRevision,
            merge: source ? { name: source.name, revision: source.matchRevision } : undefined,
          }),
        });
        setStatus(result.pending ? "pending" : "nothing");
      }
      await refresh();
    } catch {
      setStatus("error");
    } finally {
      lock.current = false;
    }
  }
  return <div data-skill-actions className="mt-2 space-y-1.5 text-xs text-ink-secondary">
    <label className="flex flex-wrap items-center gap-2">
      {t("skills.evolve.matching")}
      <select className="rounded-lg bg-inset px-2 py-1 text-ink" disabled={busy} value={skill.matching ?? "auto"}
        onChange={event => void submit(event.target.value)}>
        <option value="auto">{t("skills.evolve.auto")}</option>
        <option value="prefer">{t("skills.evolve.prefer")}</option>
        <option value="manual">{t("skills.evolve.manual")}</option>
      </select>
    </label>
    {canPropose && <fieldset disabled={busy || bot.busy} className="min-w-0 space-y-1.5">
      {negative && <button type="button" className="block text-accent disabled:opacity-50"
        onClick={() => void submit()}>{t("skills.evolve.improve")}</button>}
      {sources.map(source => <button type="button" key={source.name} className="block break-all text-left text-accent disabled:opacity-50"
        onClick={() => void submit(undefined, source)}>{t("skills.evolve.merge", { source: source.name, target: skill.name })}</button>)}
      <p>{t("skills.evolve.hint")}</p>
    </fieldset>}
    {pending ? <p role="status">{t("skills.evolve.pending")}</p> : status && status !== "saving" &&
      <p role="status">{t(`skills.evolve.${status}`)}</p>}
  </div>;
}
