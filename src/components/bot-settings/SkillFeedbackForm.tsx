import { useRef, useState } from "react";
import type { SkillFeedback } from "../../../shared/skill-insights";
import { t } from "@/lib/i18n";
import { api } from "@/state/store";

export function SkillFeedbackForm({ botId, name, revision, feedback, refresh }: {
  botId: string; name: string; revision: string; feedback?: SkillFeedback; refresh: () => Promise<void>;
}) {
  const [rating, setRating] = useState(feedback?.rating);
  const [reason, setReason] = useState(feedback?.reason ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const pending = useRef(false);
  const changed = rating !== feedback?.rating || reason.trim() !== (feedback?.reason ?? "");
  async function save(value: SkillFeedback | null) {
    if (pending.current) return;
    pending.current = true;
    setSaving(true);
    setError(false);
    try {
      await api(`/api/bots/${botId}/skills/${name}/feedback`, {
        method: "POST", body: JSON.stringify({ revision, feedback: value }),
      });
      await refresh();
    } catch {
      setError(true);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }
  return (
    <fieldset disabled={saving} data-skill-feedback className="mt-3 min-w-0 space-y-2 text-[12px] text-ink-secondary">
      <legend>{t("skills.feedback.title")}</legend>
      <div className="flex flex-wrap gap-1.5">
        {(["helpful", "improve", "unhelpful"] as const).map(value => (
          <button type="button" key={value} aria-pressed={rating === value} onClick={() => setRating(value)}
            className="rounded-full bg-inset px-2.5 py-1.5 text-ink aria-pressed:bg-ink aria-pressed:text-canvas">
            {t(`skills.feedback.${value}`)}
          </button>
        ))}
      </div>
      {rating && <>
        <textarea rows={2} maxLength={240} value={reason} aria-label={t("skills.feedback.reason")} placeholder={t("skills.feedback.reason")}
          className="w-full resize-y rounded-lg bg-inset p-2 text-ink" onChange={event => setReason(event.target.value)} />
        <p>{t("skills.feedback.hint")}</p>
        <div className="flex items-center gap-3">
          {changed ? <button type="button" className="rounded-lg bg-ink px-3 py-1.5 text-canvas"
            onClick={() => void save({ rating, reason: reason.trim() })}>{t("common.save")}</button>
            : <span role="status">{t("skills.feedback.saved")}</span>}
          {feedback && <button type="button" className="underline" onClick={() => void save(null)}>{t("skills.feedback.clear")}</button>}
        </div>
      </>}
      {error && <p role="alert" className="text-danger">{t("skills.feedback.error")}</p>}
    </fieldset>
  );
}
