import { SkillTrial } from "./SkillTrial";
import { useRef, useState } from "react";
import type { LearnedSkillHistory, LearnedSkillVersion } from "../../../shared/skill-insights";
import { intlLocale, t } from "@/lib/i18n";
import { useShowThreads } from "@/lib/thread-preferences";
import { openThread } from "@/state/thread-navigation";
import { api, useStore } from "@/state/store";

function date(value: string) {
  return new Date(value).toLocaleString(intlLocale(), { dateStyle: "short", timeStyle: "medium" });
}

function SkillSource({ botId, name, revision }: { botId: string; name: string; revision: string }) {
  const { state, dispatch } = useStore();
  const threads = useShowThreads();
  const [status, setStatus] = useState<"idle" | "loading" | "missing">("idle");
  const button = useRef<HTMLButtonElement>(null);
  async function jump() {
    setStatus("loading");
    try {
      const { threadId, messageId } = await api<{ threadId: string; messageId: string }>(
        `/api/bots/${botId}/skills/${name}/origin?revision=${revision}`);
      if (!button.current) return;
      if (openThread(dispatch, { botId, threadId }, state, threads)) {
        dispatch({ type: "toggleSettings", open: false });
        dispatch({ type: "focusMessage", threadId, messageId });
        setStatus("idle");
        return;
      }
    } catch {
      setStatus("missing");
      return;
    }
    setStatus("missing");
  }
  return <div>
    <button type="button" ref={button} className="underline" disabled={status === "loading"} onClick={() => void jump()}>
      {status === "loading" ? "…" : t("skills.trace.source")}
    </button>
    {status === "missing" && <span role="status" className="ml-2">{t("skills.trace.missing")}</span>}
  </div>;
}

function RevisionSummary({ version }: { version: LearnedSkillVersion }) {
  const usage = version.usage;
  return <>
    <p className="break-words text-ink">{version.gist}</p>
    {version.restoredFrom && <p>{t("skills.history.restored", { time: date(version.restoredFrom) })}</p>}
    {usage && <p>{t("skills.history.turns", { completed: usage.completed, incomplete: usage.incomplete })}</p>}
  </>;
}

function Performance({ current, target }: { current: LearnedSkillVersion; target: LearnedSkillVersion }) {
  const metrics = (version: LearnedSkillVersion) => {
    const usage = version.usage;
    const calls = usage ? usage.completed + usage.incomplete : undefined;
    const rate = usage && calls ? usage.completed / calls : undefined;
    return { rate, values: [calls, usage?.completed, usage?.incomplete, usage ? usage.implicit ?? 0 : undefined,
      rate === undefined ? undefined : Math.round(rate * 100) + "%",
      version.rating ? t(`skills.feedback.${version.rating.rating}`) : undefined] };
  };
  const a = metrics(current), b = metrics(target);
  const delta = a.rate !== undefined && b.rate !== undefined ? Math.round((a.rate - b.rate) * 100) : undefined;
  return <section data-version-performance className="rounded-lg bg-inset p-2.5">
    <table className="w-full table-fixed text-right tabular-nums">
      <caption className="mb-2 text-left font-medium text-ink">{t("skills.stats.compare")}</caption>
      <thead><tr><td /><th>{t("skills.stats.current")}</th><th>{t("skills.stats.selected")}</th></tr></thead>
      <tbody>{(["calls", "done", "incomplete", "implicit", "rate", "rating"] as const).map((key, i) =>
        <tr key={key} className="border-t border-hairline/40">
          <th scope="row" className="py-1 text-left font-normal">{t(`skills.stats.${key}`)}</th>
          <td className="text-ink">{a.values[i] ?? "—"}</td><td>{b.values[i] ?? "—"}</td>
        </tr>)}</tbody>
    </table>
    <p className="mt-1">{delta === undefined ? t("skills.stats.insufficient") :
      t("skills.stats.delta", { value: (delta > 0 ? "+" : "") + delta })}</p>
    <p className="mt-1 text-[11px]">{t("skills.stats.caveat")}</p>
  </section>;
}

function Changes({ current, target }: { current: LearnedSkillVersion; target: LearnedSkillVersion }) {
  const before = new Map(current.files.map(file => [file.path, file.content]));
  const after = new Map(target.files.map(file => [file.path, file.content]));
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(path => before.get(path) !== after.get(path));
  if (!changed.length) return <p>{t("skills.history.same")}</p>;
  return <>{changed.map(path => {
    const from = before.get(path)?.split("\n") ?? [];
    const to = after.get(path)?.split("\n") ?? [];
    let start = 0;
    while (start < from.length && from[start] === to[start]) start++;
    let end = 0;
    while (end < Math.min(from.length, to.length) - start && from[from.length - end - 1] === to[to.length - end - 1]) end++;
    return <div key={path} className="my-2">
      <p className="break-all font-mono">{path}</p>
      <pre dir="auto" className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-inset p-2 text-[11px]">
        <span className="text-danger">{from.slice(start, from.length - end).map(line => `− ${line}\n`).join("")}</span>
        <span className="text-ink">{to.slice(start, to.length - end).map(line => `+ ${line}\n`).join("")}</span>
      </pre>
    </div>;
  })}</>;
}

export function SkillHistory({ botId, name, busy, refresh, recommended }: {
  recommended?: string;
  botId: string; name: string; busy?: boolean; refresh: () => Promise<void>;
}) {
  const [versions, setVersions] = useState<LearnedSkillHistory>();
  const [selected, setSelected] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [restored, setRestored] = useState(false);
  const inFlight = useRef(false);
  const target = versions?.previous.find(item => item.revision === selected);
  async function load(restore = false) {
    if (inFlight.current || (restore && (!versions || !target || busy))) return;
    inFlight.current = true;
    setLoading(true);
    setError(false);
    setRestored(false);
    try {
      const data = await api<LearnedSkillHistory>(`/api/bots/${botId}/skills/${name}/history`, restore ? {
        method: "POST", body: JSON.stringify({ expected: versions!.current.revision, target: target!.revision }),
      } : {});
      setVersions(data);
      setSelected(data.previous[0]?.revision ?? "");
      if (restore) {
        setRestored(true);
        await refresh();
      }
    } catch {
      setError(true);
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }
  return (
    <details data-skill-history className="mt-2 min-w-0 text-[12px] text-ink-secondary" onToggle={event => {
      if (event.currentTarget.open) void load();
    }}>
      <summary className="cursor-pointer font-medium text-ink">{t("skills.history.title")}</summary>
      {loading && <p role="status">…</p>}
      {error && <p role="alert" className="text-danger">{t("skills.history.error")} <button type="button" className="underline" onClick={() => void load()}>{t("skills.history.reload")}</button></p>}
      {restored && <p role="status">{t("skills.history.done")}</p>}
      {versions && <div className="mt-2 space-y-1.5">
        <p>{t("skills.history.current", { time: date(versions.current.importedAt) })}</p>
        <RevisionSummary version={versions.current} />
        <SkillSource key={versions.current.revision} botId={botId} name={name} revision={versions.current.revision} />
        {!target ? <p>{t("skills.history.empty")}</p> : <>
          <select aria-label={t("skills.history.compare")} className="w-full min-w-0 rounded-lg bg-inset p-2 text-ink"
            value={selected} disabled={loading} onChange={event => { setSelected(event.target.value); setRestored(false); }}>
            {versions.previous.map((item, index) => <option key={item.revision} value={item.revision}>
              {item.revision === recommended && !restored ? t("skills.watch.target") + " · " : ""}{index + 1} · {date(item.importedAt)} · {item.gist.slice(0, 40)}
            </option>)}
          </select>
          {recommended && !restored && target.revision !== recommended && versions.previous.some(v => v.revision === recommended) &&
            <button type="button" className="text-accent underline" disabled={loading} onClick={() => setSelected(recommended)}>
              {t("skills.watch.target")}
            </button>}
          <Performance current={versions.current} target={target} />
          <RevisionSummary version={target} />
          <SkillSource key={target.revision} botId={botId} name={name} revision={target.revision} />
          <p>{t("skills.history.compare")}</p>
          <Changes current={versions.current} target={target} />
          <button type="button" data-restore-skill disabled={busy || loading || error} className="rounded-lg bg-ink px-3 py-1.5 text-canvas disabled:opacity-50"
            onClick={() => void load(true)}>{t("skills.history.restore")}</button>
          <p>{t(busy ? "skills.history.busy" : "skills.history.keep")}</p>
        </>}
        <SkillTrial refresh={refresh} key={JSON.stringify([botId, name, versions.current.revision, target?.revision])} botId={botId} name={name}
          revision={versions.current.revision} baseline={target?.revision} busy={busy || loading || error} />
      </div>}
    </details>
  );
}
