import { useEffect, useRef, useState } from "react";
import { intlLocale, t } from "@/lib/i18n";
import { api } from "@/state/store";
import type { TrialCase, TrialOutput, TrialRow, TrialLibrary } from "../../../shared/skill-trial";

const blank = (): TrialCase => ({ input: "", check: "manual", expected: "" });
const field = "min-w-0 w-full rounded-lg bg-composer p-2 text-ink ring-1 ring-inset ring-hairline/40";
const button = "rounded-lg bg-composer px-2.5 py-1.5 text-ink disabled:opacity-50";

function Result({ label, value }: { label: string; value: TrialOutput }) {
  return <div className="min-w-0 rounded-lg bg-composer p-2">
    <p className="font-medium">{label} · <span className={value.verdict === "fail" ? "text-danger" : "text-ink"}>
      {t(`skills.trial.${value.verdict}`)}
    </span></p>
    <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words font-sans text-ink">{value.text}</pre>
  </div>;
}

function Results({ rows, cases, staged }: { rows: TrialRow[]; cases: TrialCase[]; staged: boolean }) {
  const candidate = t(staged ? "skills.trial.draft" : "skills.stats.current");
  const baseline = t(staged ? "skills.stats.current" : "skills.stats.selected");
  const scored = rows.filter(row => row.candidate.verdict !== "manual");
  const score = (side: keyof TrialRow) => t("skills.trial.score", {
    count: scored.filter(row => row[side]?.verdict === "pass").length, total: scored.length,
  });
  return <div data-trial-results className="space-y-3">
    {!!scored.length && <div className="font-medium text-ink">
      <p>{candidate} · {score("candidate")}</p>
      {rows[0]?.baseline && <p>{baseline} · {score("baseline")}</p>}
    </div>}
    {rows.map((row, index) => <div className="space-y-1" key={index}>
      <p className="break-words">{index + 1}. {cases[index]?.input}</p>
      {row.baseline && row.candidate.verdict !== row.baseline.verdict &&
        <strong className={row.candidate.verdict === "fail" ? "text-danger" : "text-accent"}>
          {t(row.candidate.verdict === "fail" ? "skills.trial.regressed" : "skills.trial.improved")}
        </strong>}
      <Result label={candidate} value={row.candidate} />
      {row.baseline && <Result label={baseline} value={row.baseline} />}
    </div>)}
  </div>;
}

function Reports({ library }: { library: TrialLibrary }) {
  return <details data-trial-reports className="border-t border-hairline/50 pt-2">
    <summary className="cursor-pointer font-medium text-ink">{t("skills.suite.history", { count: library.reports.length })}</summary>
    <p className="my-1">{t("skills.suite.retention")}</p>
    <ol className="max-h-64 space-y-2 overflow-y-auto">
      {library.reports.map((report, i) => {
        const scored = report.results.filter(row => row.candidate !== "manual");
        const score = (side: "candidate" | "baseline") =>
          scored.filter(row => row[side] === "pass").length + "/" + scored.length;
        return <li key={i} className="rounded-lg bg-composer p-2">
          <p className="font-medium text-ink">{new Date(report.at).toLocaleString(intlLocale())} · {t(report.repair ? "skills.health.retest" : report.automatic ? "skills.suite.auto" : "skills.suite.user")}</p>
          <p className="font-mono">{report.baseline && report.baseline.slice(0, 8) + " → "}{report.candidate.slice(0, 8)}</p>
          {report.failed ? <p className="text-danger">{t("skills.suite.blocked")}</p> :
            scored.length > 0 && <p>{t("skills.suite.passed")} · {report.baseline && score("baseline") + " → "}{score("candidate")}</p>}
          {report.results.map((row, j) => <p key={j} className={row.candidate === "fail" ? "text-danger" : ""}>
            {j + 1}. {t(`skills.trial.${row.check}`)} · {row.baseline && t(`skills.trial.${row.baseline}`) + " → "}
            {t(`skills.trial.${row.candidate}`)}
            {row.baseline === "pass" && row.candidate === "fail" && " · " + t("skills.trial.regressed")}
            {row.baseline === "fail" && row.candidate === "pass" && " · " + t("skills.trial.improved")}
          </p>)}
        </li>;
      })}
    </ol>
  </details>;
}

export function SkillTrial({ botId, name, revision, stagedId, baseline, busy, refresh }: {
  botId: string; name: string; revision?: string; stagedId?: string; baseline?: string; busy?: boolean; refresh?: () => Promise<void>;
}) {
  const [open, toggle] = useState(false);
  const [cases, setCases] = useState<TrialCase[]>([blank()]);
  const [rows, setRows] = useState<TrialRow[]>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const libraryUrl = `/api/bots/${botId}/skills/${name}/trials`;
  const [library, setLibrary] = useState<TrialLibrary>();
  const [repair, setRepair] = useState(false);
  const [automatic, setAutomatic] = useState(false);
  const [saving, setSaving] = useState(false);
  const [clear, confirmClear] = useState(false);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLibrary(undefined);
    setSaved(false);
    setError("");
    confirmClear(false);
    void api<TrialLibrary>(libraryUrl, { signal: controller.signal }).then(data => {
      if (controller.signal.aborted) return;
      setLibrary(data);
      setAutomatic(data.automatic);
      setRepair(Boolean(data.repair));
    }).catch(() => { if (!controller.signal.aborted) setError(t("skills.suite.error")); });
    return () => controller.abort();
  }, [open, libraryUrl]);
  async function save(remove = false) {
    if (!library || saving || working) return;
    setSaving(true);
    setError("");
    try {
      const data = await api<TrialLibrary>(libraryUrl, { method: "POST", body: JSON.stringify({
        etag: library.etag, cases: remove ? [] : cases, automatic: !remove && automatic, repair: !remove && automatic && repair,
      }) });
      setLibrary(data);
      setAutomatic(data.automatic);
      setRepair(Boolean(data.repair));
      setSaved(true);
      confirmClear(false);
    } catch {
      setError(t("skills.suite.error"));
    } finally {
      setSaving(false);
    }
  }
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => { active.current?.abort(); }, []);
  function update(next: TrialCase[]) {
    setCases(next);
    setSaved(false);
    confirmClear(false);
    setRows(undefined);
    setError("");
  }
  const valid = cases.every(c => c.input.trim() && (c.check === "manual" || (c.check === "maxLines"
    ? /^[1-9]\d?$/.test(c.expected.trim()) : c.expected.trim())));
  async function run(action: "generate" | "run", compare = false) {
    if (active.current || busy) return;
    const controller = new AbortController();
    active.current = controller;
    setWorking(true);
    setError("");
    setRows(undefined);
    try {
      const data = await api<{ cases?: TrialCase[]; rows?: TrialRow[] }>(`/api/bots/${botId}/skills/${name}/trial`, {
        method: "POST", timeoutMs: 190000, signal: controller.signal,
        body: JSON.stringify({ action, revision, stagedId, baseline: compare ? baseline : undefined, cases: action === "run" ? cases : undefined }),
      });
      if (controller.signal.aborted) return;
      if (data.cases) update(data.cases);
      else if (data.rows) {
        setRows(data.rows);
      }
    } catch (cause) {
      const status = (cause as { status?: number })?.status;
      if (!controller.signal.aborted) setError(t(status === 409 ? "skills.trial.stale" : status === 400 ? "skills.trial.invalid" :
        status === 503 ? "skills.trial.engine" : "skills.trial.error"));
    } finally {
      if (!controller.signal.aborted && action === "run") {
        try {
          const latest = await api<TrialLibrary>(libraryUrl, { signal: controller.signal, timeoutMs: 10000 });
          if (!controller.signal.aborted) void refresh?.();
          setLibrary(old => old ? { ...old, reports: latest.reports } : latest);
        } catch {
          if (!controller.signal.aborted) setError(t("skills.suite.error"));
        }
      }
      active.current = null;
      setWorking(false);
    }
  }
  return <div className="mt-2 min-w-0 text-xs leading-relaxed text-ink-secondary" data-skill-trial>
    <button type="button" className="font-medium text-accent" aria-expanded={open} disabled={saving || working} onClick={() => toggle(!open)}>
      {t("skills.trial.title")} {open ? "−" : "+"}
    </button>
    {open && <div className="mt-2 space-y-2 rounded-xl bg-inset p-2.5">
      <p>{t("skills.trial.hint")}</p>
      <fieldset className="min-w-0 space-y-2" disabled={working || saving || busy}>
        <button type="button" className={button} onClick={() => void run("generate", Boolean(baseline))}>{t("skills.trial.generate")}</button>
        {cases.map((item, index) => {
          const edit = (patch: Partial<TrialCase>) => update(cases.map((c, i) => i === index ? { ...c, ...patch } : c));
          return <div key={index} className="space-y-1.5 border-t border-hairline/50 pt-2">
            <div className="flex justify-between"><span>{t("skills.trial.case", { count: index + 1 })}</span>
              {cases.length > 1 && <button type="button" onClick={() => update(cases.filter((_, i) => i !== index))}>{t("skills.trial.remove")}</button>}
            </div>
            <textarea className={field} rows={3} value={item.input} maxLength={1200} aria-label={t("skills.trial.input")}
              placeholder={t("skills.trial.input")} onChange={e => edit({ input: e.target.value })} />
            <select className={field} value={item.check} aria-label={t("skills.trial.check")}
              onChange={e => edit({ check: e.target.value as TrialCase["check"], expected: "" })}>
              {(["manual", "contains", "excludes", "maxLines"] as const).map(key => <option key={key} value={key}>{t(`skills.trial.${key}`)}</option>)}
            </select>
            {item.check !== "manual" && <input className={field} value={item.expected} maxLength={160}
              aria-label={t("skills.trial.expected")} placeholder={item.check === "maxLines" ? "1–99" : t("skills.trial.expected")}
              onChange={e => edit({ expected: e.target.value })} />}
          </div>;
        })}
        {cases.length < 3 && <button type="button" className="text-accent" onClick={() => update([...cases, blank()])}>{t("skills.trial.add")}</button>}
        {library && <div className="space-y-2 border-y border-hairline/50 py-2" data-trial-library>
          <p className="font-medium text-ink">{t("skills.suite.title", { count: library.cases.length })}</p>
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={automatic} className="mt-1" onChange={e => { setAutomatic(e.target.checked); setSaved(false); }} />
            {t("skills.suite.gate")}
          </label>
          {automatic && <label className="flex items-start gap-2">
            <input type="checkbox" data-repair checked={repair} className="mt-1" onChange={e => { setRepair(e.target.checked); setSaved(false); }} />
            {t("skills.health.repair")}
          </label>}
          {automatic && cases.some(c => c.check === "manual") && <p className="text-warning">{t("skills.suite.manual")}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" data-save-suite className={button} disabled={!valid || (automatic && cases.some(c => c.check === "manual"))}
              onClick={() => void save()}>{t(library.cases.length ? "skills.suite.replace" : "skills.suite.save")}</button>
            {!!library.cases.length && <>
              <button type="button" data-load-suite className={button} onClick={() => { update(library.cases); setAutomatic(library.automatic); setRepair(Boolean(library.repair)); }}>{t("skills.suite.load")}</button>
              <button type="button" className="underline" onClick={() => clear ? void save(true) : confirmClear(true)}>
                {t(clear ? "skills.suite.confirm" : "skills.suite.clear")}
              </button>
              {clear && <button type="button" onClick={() => confirmClear(false)}>{t("common.cancel")}</button>}
            </>}
          </div>
          {saved && <p role="status">{t("skills.suite.saved")}</p>}
        </div>}
        <div className="flex flex-wrap gap-2">
          <button type="button" className={button} disabled={!valid} onClick={() => void run("run")}>{t("skills.trial.run", { count: cases.length })}</button>
          {baseline && <button type="button" className="rounded-lg bg-ink px-2.5 py-1.5 text-canvas disabled:opacity-50" disabled={!valid}
            onClick={() => void run("run", true)}>{t("skills.trial.compare", { count: cases.length * 2 })}</button>}
        </div>
      </fieldset>
      {working && <p role="status">{t("skills.trial.running")} <button type="button" className="underline" onClick={() => active.current?.abort()}>{t("common.cancel")}</button></p>}
      {error && <p role="alert" className="text-danger">{error}</p>}
      {library && <Reports library={library} />}
      {rows && <Results rows={rows} cases={cases} staged={Boolean(stagedId)} />}
    </div>}
  </div>;
}
