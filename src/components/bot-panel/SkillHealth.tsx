import { useEffect, useState } from "react";
import { observationMinimum, rollbackDrop, type SkillObservation, healthIssue, type CheckStatus, type SkillAlert } from "../../../shared/skill-health";
import { t } from "@/lib/i18n";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { api } from "@/state/store";
import type { ManagedSkill } from "../bot-settings/SkillsSection";

function issueLabel(issue: NonNullable<ReturnType<typeof healthIssue>>) {
  if (issue === "rollback") return t("skills.watch.rollback");
  return t(issue === "regression" ? "skills.health.regression" :
    issue === "negative" ? "skills.health.negative" : "skills.health.unfinished");
}

function checkLabel(status?: CheckStatus) {
  return t(status === "pass" ? "skills.health.pass" : status === "fail" ? "skills.health.regression" :
    status === "incomplete" ? "skills.suite.blocked" : "skills.health.unknown");
}

function dismissed(key: string) {
  try { return Boolean(localStorage.getItem(key)); } catch { return false; }
}

export function SkillReminder({ botId, names }: { botId: string; names: string[] }) {
  const owner = useOwnerOrAdmin();
  const [notice, setNotice] = useState<{ key: string; text: string }>();
  const used = JSON.stringify(names);
  useEffect(() => {
    if (!owner) return;
    const controller = new AbortController();
    const selected = new Set<string>(JSON.parse(used));
    void api<{ alerts: SkillAlert[] }>("/api/bots/" + botId + "/skills?health=1", { signal: controller.signal })
      .then(({ alerts }) => {
        if (controller.signal.aborted) return;
        for (const { name, revision, issue } of alerts) {
          if (!selected.has(name)) continue;
          const key = ["skill-alert", botId, revision, issue].join(".");
          if (!dismissed(key)) {
            setNotice({ key, text: name + " · " + issueLabel(issue) });
            break;
          }
        }
      }).catch(() => undefined);
    return () => controller.abort();
  }, [botId, used, owner]);
  if (!owner || !notice) return null;
  return <div role="status" data-skill-reminder className="mt-2 flex items-start gap-2 rounded-lg bg-warning/10 p-2 text-xs">
    <span className="break-words">{notice.text} · {t("skills.health.hint")}</span>
    <button type="button" className="ml-auto shrink-0 underline" onClick={() => {
      try { localStorage.setItem(notice.key, "1"); } catch { /* Storage may be disabled by the browser. */ }
      setNotice(undefined);
    }}>{t("common.close")}</button>
  </div>;
}

export function Observation({ value }: { value: SkillObservation }) {
  const { count, prior, before, after, rollback } = value;
  return <span data-observation className="mt-1 block">
    {count < observationMinimum
      ? t("skills.watch.collect", { count, min: observationMinimum })
      : prior < observationMinimum ? t("skills.watch.short", { prior, min: observationMinimum })
      : t("skills.watch.compare", { before: before!, after: after!, prior, count })}
    {rollback && <span data-rollback-advice className="block text-warning">
      {t("skills.watch.advice", { drop: rollbackDrop })}
    </span>}
  </span>;
}

export function SkillHealth({ skills, showAll }: { skills: ManagedSkill[]; showAll: () => void }) {
  const [opened, toggle] = useState(false);
  const active = skills.filter(skill => skill.enabled);
  if (!active.length) return null;
  const flagged = active.filter(healthIssue);
  const tested = active.filter(s => s.checkStatus === "pass" || s.checkStatus === "fail");
  const other = active.filter(s => !healthIssue(s));
  const watching = other.filter(s => s.observation && s.observation.count < observationMinimum);
  const rows = opened ? [...flagged, ...other] : [...flagged, ...watching].slice(0, 2);
  return <section data-skill-health className="mt-3 rounded-xl bg-inset p-3 text-xs text-ink-secondary">
    <button type="button" className="flex w-full items-center justify-between text-ink" aria-expanded={opened} onClick={() => toggle(!opened)}>
      <strong>{t("skills.health.title")}</strong><span>{opened ? t("attach.showLess") : t("skills.health.details")}</span>
    </button>
    <div className="my-2 grid grid-cols-3 gap-1">
      {[[t("skills.health.active"), active.length], [t("skills.health.attention"), flagged.length],
        [t("skills.health.tested"), tested.length]].map(([label, count]) =>
          <div key={label}><strong className="block text-base tabular-nums text-ink">{count}</strong>{label}</div>)}
    </div>
    {!!flagged.length && <p role="status" className="text-warning">{t("skills.health.hint")}</p>}
    {rows.map(skill => {
      const issue = healthIssue(skill);
      const { completed, incomplete } = skill.usage ?? { completed: 0, incomplete: 0 };
      return <button type="button" key={skill.name} className="mt-2 block w-full break-words border-t border-hairline/40 pt-2 text-left" onClick={event => {
        const panel = event.currentTarget.closest("[data-bot-learning]");
        showAll();
        requestAnimationFrame(() => {
          const detail = Array.from(panel?.querySelectorAll<HTMLDetailsElement>("[data-health-target]") ?? [])
            .find(el => el.dataset.healthTarget === skill.name);
          if (detail) {
            detail.open = true;
            const history = detail.querySelector<HTMLDetailsElement>("[data-skill-history]");
            if (skill.observation?.rollback && history) {
              history.open = true;
              history.querySelector("summary")?.focus();
            } else detail.querySelector("summary")?.focus();
          }
        });
      }}>
        <strong className="text-ink">{skill.name}</strong>{issue && <span className="text-warning"> · {issueLabel(issue)}</span>}
        <span className="block">{t("skills.health.completed", { completed, total: completed + incomplete })} · {checkLabel(skill.checkStatus)}</span>
        {skill.observation && <Observation value={skill.observation} />}
        {skill.draftStatus && <span className="block">{t("botPanel.learning.pending")} · {checkLabel(skill.draftStatus)}</span>}
      </button>;
    })}
  </section>;
}
