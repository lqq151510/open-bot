import { Recommendations } from "./Recommendations";
import { Observation, SkillHealth } from "./SkillHealth";
import { SkillTrial } from "../bot-settings/SkillTrial";
import { LearningTimeline } from "./LearningTimeline";
import { SkillActions } from "../bot-settings/SkillActions";
import { SkillFeedbackForm } from "../bot-settings/SkillFeedbackForm";
import { SkillHistory } from "../bot-settings/SkillHistory";
import type { LearningProgress } from "../../../shared/skill-insights";
import { useEffect, useState } from "react";
import { AUTOMATIC_REVIEW_SOURCE } from "../../../shared/learn-request";
import { MAX_SKILL_REVIEW_STEPS, MIN_SKILL_REVIEW_STEPS, parseSkillReviewSteps, skillReviewEnabled, skillReviewSteps } from "@/lib/feature-flags";
import { intlLocale, t } from "@/lib/i18n";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { api, useStore, type Bot } from "@/state/store";
import { SkillConflicts, SkillInsights } from "../bot-settings/SkillInsights";
import type { useManagedSkills } from "../bot-settings/SkillsSection";

type Policy = NonNullable<Bot["skillLearning"]>;

function ReviewProgress({ bot, expected }: { bot: Bot; expected: number }) {
  const [progress, setProgress] = useState<LearningProgress | null>();
  const { id, threadId, busy } = bot;
  const last = bot.messages?.at(-1)?.id;
  useEffect(() => {
    if (!threadId) return;
    let cancelled = false;
    let checks = 0;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const data = await api<LearningProgress>(`/api/bots/${id}/skill-learning/progress?threadId=${encodeURIComponent(threadId)}`);
        if (cancelled) return;
        if (data.threshold !== expected && checks < 3) {
          timer = setTimeout(load, 500 * ++checks);
          return;
        }
        setProgress(data);
        if (data.reviewing || data.waiting || data.steps >= data.threshold) {
          timer = setTimeout(load, Math.min(30000, 2000 * ++checks));
        }
      } catch {
        if (!cancelled) setProgress(null);
      }
    }
    void load();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [id, threadId, busy, last, expected]);
  if (!progress) return progress === null ? <p className="text-xs">{t("skills.trace.unavailable")}</p> : null;
  const { steps, threshold, reviewing, waiting } = progress;
  return <div className="mt-3 text-xs text-ink-secondary">
    <div className="flex flex-wrap justify-between gap-1">
      <span>{t("skills.trace.steps", { steps, threshold })}</span>
      <span role="status">{reviewing ? t("skills.trace.reviewing") : waiting || steps >= threshold
        ? t("skills.trace.waiting") : t("skills.trace.remaining", { count: threshold - steps })}</span>
    </div>
    <progress aria-label={t("skills.trace.steps", { steps, threshold })} className="mt-1 h-1.5 w-full accent-current"
      value={Math.min(steps, threshold)} max={threshold} />
  </div>;
}

function LearningControls({ bot }: { bot: Bot }) {
  const { state, dispatch } = useStore();
  const enabled = skillReviewEnabled(state.config);
  const policy = bot.skillLearning;
  const [mode, setMode] = useState<Policy["mode"]>(policy?.mode ?? "inherit");
  const [steps, setSteps] = useState(String(policy?.steps ?? ""));
  const count = steps === "" ? undefined : parseSkillReviewSteps(steps);
  const dirty = mode !== (policy?.mode ?? "inherit") || count !== policy?.steps;
  const account = !enabled ? t("botPanel.learning.inherit") : state.config?.features?.skillReviewConfirm
    ? t("botPanel.learning.ask") : t("botPanel.learning.auto");
  const input = "min-w-0 rounded-lg border border-hairline/50 bg-inset px-2 py-1.5 text-[13px] text-ink";
  return (
    <div className="grid gap-2 text-[12px] text-ink-secondary">
      {!enabled && <p>{t("botPanel.learning.master")}</p>}
      <label className="flex flex-wrap items-center justify-between gap-1">
        {t("botPanel.learning.mode")}
        <select className={input} value={mode} onChange={(event) => setMode(event.target.value as Policy["mode"])}>
          <option value="inherit">{account}</option>
          <option value="confirm">{t("botPanel.learning.confirm")}</option>
          <option value="off">{t("botPanel.learning.off")}</option>
        </select>
      </label>
      {mode !== "off" && <label className="flex flex-wrap items-center justify-between gap-1">
        {t("botPanel.learning.steps")}
        <input className={input + " w-32"} type="number" min={MIN_SKILL_REVIEW_STEPS} max={MAX_SKILL_REVIEW_STEPS}
          placeholder={t("botPanel.learning.account", { count: skillReviewSteps(state.config) })}
          value={steps} aria-invalid={count === null} onChange={(event) => setSteps(event.target.value)} />
      </label>}
      {mode !== "off" && count === null && <p role="alert" className="text-danger">{t("settings.experimental.skillReviewStepsRange", { min: MIN_SKILL_REVIEW_STEPS, max: MAX_SKILL_REVIEW_STEPS })}</p>}
      {dirty && <button type="button" className="justify-self-end rounded-lg bg-ink px-3 py-1.5 text-canvas disabled:opacity-50"
        disabled={mode !== "off" && count === null}
        onClick={() => dispatch({ type: "updateBot", botId: bot.id, patch: { skillLearning: { mode, ...(mode !== "off" && count ? { steps: count } : {}) } } })}>
        {t("common.save")}
      </button>}
    </div>
  );
}

export function BotLearning({ bot, listing, onManage }: {
  bot: Bot; listing: ReturnType<typeof useManagedSkills>; onManage: () => void;
}) {
  const { state } = useStore();
  const owner = useOwnerOrAdmin();
  const [expanded, setExpanded] = useState(false);
  if (state.config?.team || !owner) return null;
  const own = listing.skills.filter(skill => (!skill.origin || skill.origin === "private") && skill.source === AUTOMATIC_REVIEW_SOURCE)
    .sort((a, b) => (b.importedAt ?? "").localeCompare(a.importedAt ?? ""));
  const pending = (listing.staged ?? []).filter(item => item.source === AUTOMATIC_REVIEW_SOURCE);
  return (
    <section data-bot-learning className="mt-4 rounded-xl bg-composer p-3.5 ring-1 ring-inset ring-ink/[0.06]">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="text-[14px] font-medium text-ink">{t("botPanel.learning.title")}</h3>
        <button type="button" onClick={onManage} className="text-[12px] text-ink-secondary hover:text-ink">{t("botPanel.learning.manage")}</button>
      </div>
      <LearningControls key={JSON.stringify(bot.skillLearning)} bot={bot} />
      {skillReviewEnabled(state.config) && bot.skillLearning?.mode !== "off" &&
        <ReviewProgress expected={bot.skillLearning?.steps ?? skillReviewSteps(state.config)} key={JSON.stringify([bot.id, bot.threadId, bot.skillLearning, skillReviewSteps(state.config)])} bot={bot} />}
      {own.length > 0 && !listing.error && <SkillHealth skills={own} showAll={() => setExpanded(true)} />}
      {!listing.error && <Recommendations bot={bot} skills={own} pending={listing.staged ?? []} refresh={listing.refresh} />}
      {own.length > 0 && <LearningTimeline key={bot.id} botId={bot.id}
        stamp={JSON.stringify(own.map(skill => [skill.importedAt, skill.usage?.lastUsedAt, skill.feedback?.rating]))} />}
      <div className="mt-3 divide-y divide-hairline/40 border-t border-hairline/40 text-[12px] text-ink-secondary">
        {listing.loading ? <p className="pt-2">…</p> : listing.error ? <p role="alert" className="pt-2">{listing.error}</p> : <>
          {!pending.length && !own.length && <p className="pt-2">{t("botPanel.learning.empty")}</p>}
          {pending.map(item => <div key={item.id} className="break-words py-2">
            <strong className="text-ink">{item.name}</strong> · {t("botPanel.learning.pending")}
            <p>{item.gist}</p>
            <SkillConflicts issues={item.conflicts} />
            <SkillTrial refresh={listing.refresh} botId={bot.id} name={item.name} stagedId={item.id} busy={bot.busy}
              baseline={own.find(skill => skill.name === item.name)?.matchRevision} />
          </div>)}
          {(expanded ? own : own.slice(0, 10)).map(skill => (
            <details data-health-target={skill.name} key={skill.name} className="break-words py-2">
              <summary className="cursor-pointer">
                <span className="font-medium text-ink">{skill.name}</span> · {t(skill.archivedAt ? "skills.digest.archived" : skill.enabled ? "botPanel.learning.active" : "botPanel.learning.inactive")}
                {skill.importedAt && Number.isFinite(Date.parse(skill.importedAt)) && <time className="ml-2" dateTime={skill.importedAt}>{new Date(skill.importedAt).toLocaleDateString(intlLocale())}</time>}
              </summary>
              <p className="mt-1">{skill.description}</p>
              {skill.archivedAt && <button type="button" className="text-accent underline" onClick={onManage}>{t("skills.digest.restore")}</button>}
              <SkillConflicts issues={skill.conflicts} />
              {skill.observation && <Observation value={skill.observation} />}
              <SkillInsights quality={skill.quality} usage={skill.usage} />
              {skill.feedbackRevision && <SkillFeedbackForm key={JSON.stringify([bot.id, skill.feedbackRevision, skill.feedback])} botId={bot.id} name={skill.name}
                  revision={skill.feedbackRevision} feedback={skill.feedback} refresh={listing.refresh} />}
              <SkillActions key={JSON.stringify([bot.id, bot.threadId, skill.name, skill.matchRevision, skill.feedback, listing.staged?.length])}
                  bot={bot} skill={skill} skills={listing.skills} pending={Boolean(listing.staged?.some(item => item.name === skill.name))} refresh={listing.refresh} />
              {skill.historyAvailable && <SkillHistory recommended={skill.observation?.rollback ? skill.observation.target : undefined} key={bot.id + skill.name} botId={bot.id} name={skill.name} busy={bot.busy} refresh={listing.refresh} />}
            </details>
          ))}
          {own.length > 10 && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)} className="w-full pt-2">
            {expanded ? t("attach.showLess") : t("attach.showMore", { count: own.length - 10 })}
          </button>}
        </>}
      </div>
    </section>
  );
}
