import { useId, useRef, useState, type KeyboardEvent, type MouseEvent, type Ref } from "react";
import { Clock, Ellipsis, MessageSquare, Pause, Play, Trash2 } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { latestRoutineRun, routineHeldNote, routineNextLabel, routineRunLabel, routineRunText, routineRunTone } from "@/lib/routine-display";
import type { Routine } from "@/lib/routines";
import { scheduleLabel } from "@/lib/schedule-label";
import { useShowThreads } from "@/lib/thread-preferences";
import { existingThreadTarget } from "@/lib/thread-target";
import { useStore } from "@/state/store";
import { openThread } from "@/state/thread-navigation";
import { ConfirmDialog } from "../ConfirmDialog";
import { Switch } from "../SettingsPrimitives";
import { SidebarPopoverMenu, type SidebarMenuItem } from "../SidebarPopoverMenu";
import { RowIcon, rowCls } from "./rows";

export function RoutineRow({ routine, onEditInChat, linked, titleRef }: {
  routine: Routine;
  onEditInChat?: (routine: Routine) => void;
  linked?: boolean;
  titleRef?: Ref<HTMLButtonElement>;
}) {
  const { state, dispatch } = useStore();
  const showThreads = useShowThreads();
  const [expanded, setExpanded] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pending, setPending] = useState<"toggle" | "delete" | "test" | null>(null);
  const [failure, setFailure] = useState("");
  const [testRunId, setTestRunId] = useState<string | null>();
  const sending = useRef(false);
  const row = useRef<HTMLDivElement>(null);
  const detailsId = useId();
  const next = routineNextLabel(routine);
  const held = routineHeldNote(routine);
  const schedule = routine.enabled ? scheduleLabel(routine.schedule) : next;
  const elapsed = routine.schedule.type === "once" && routine.schedule.at <= Date.now();
  const running = state.routineRuns.some((run) => run.routineId === routine.id && ["queued", "running", "waiting"].includes(run.status));
  const run = testRunId === undefined ? latestRoutineRun(routine.id, state.routineRuns)
    : state.routineRuns.find((candidate) => candidate.id === testRunId && candidate.routineId === routine.id);
  const runStatus = run ? routineRunLabel(run) : pending === "test" ? t("routines.starting") : null;
  const runLine = run && (run.error ? routineRunText(run, "error")
    : run.attention ? routineRunText(run, "attention")
    : run.report?.state !== "quiet" ? routineRunText(run, "output") : "");
  const report = run?.report?.state === "posted" ? run.report : undefined;
  const reportTarget = run && report ? existingThreadTarget({ botId: run.botId, threadId: report.threadId }, state) : undefined;
  const openReport = () => {
    if (!report || !reportTarget || !openThread(dispatch, reportTarget, state, showThreads)) return;
    dispatch({ type: "toggleSettings", open: false });
    dispatch({ type: "focusMessage", threadId: report.threadId, messageId: report.messageId });
  };
  const begin = (operation: NonNullable<typeof pending>) => {
    if (sending.current) return false;
    sending.current = true;
    setFailure("");
    setPending(operation);
    return true;
  };
  const settle = () => { sending.current = false; setPending(null); };
  const onError = (error: unknown) => setFailure(error instanceof Error ? error.message : String(error));
  const toggle = () => {
    if (!begin("toggle")) return;
    dispatch({ type: "updateRoutine", routineId: routine.id, patch: { enabled: !routine.enabled }, onError, onSettled: settle });
  };
  const test = () => {
    if (running || !begin("test")) return;
    setExpanded(true);
    setTestRunId(null);
    dispatch({ type: "runRoutine", routineId: routine.id,
      onStarted: (run) => {
        dispatch({ type: "routineRunsLoaded", runs: [run] });
        setTestRunId(run.id);
      }, onError, onSettled: settle,
    });
  };
  const remove = () => {
    if (!begin("delete")) return;
    dispatch({ type: "deleteRoutine", routineId: routine.id, onError,
      onSettled: () => { settle(); setConfirmDelete(false); },
    });
  };
  const actions: SidebarMenuItem[] = onEditInChat ? [
    { key: "toggle", label: t(routine.enabled ? "routines.pause" : "routines.resume"), disabled: !!pending, icon: routine.enabled ? <Pause size={14} /> : <Play size={14} />, onSelect: toggle },
    { key: "test", label: t(pending === "test" ? "routines.starting" : running ? "routines.status.running" : "botPanel.routines.test"), icon: <Play size={14} />, disabled: !!pending || running, onSelect: test },
    { key: "edit", label: t("routines.editInChat"), disabled: !!pending, icon: <MessageSquare size={14} />, onSelect: () => onEditInChat(routine) },
    { key: "delete", label: t("routines.delete"), disabled: !!pending, icon: <Trash2 size={14} />, onSelect: () => setConfirmDelete(true) },
  ].filter((action) => action.key !== "toggle" || !elapsed) : [];

  const openMenu = (event: MouseEvent | KeyboardEvent) => {
    const trigger = row.current?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
    if (!trigger) return;
    event.preventDefault();
    event.stopPropagation();
    if (trigger.getAttribute("aria-expanded") !== "true") trigger.click();
  };

  return (
    <div ref={row} data-panel-routine={routine.id}>
      <div className={cn(rowCls, "min-w-0", linked && "bg-ink/[0.06]")} onContextMenu={openMenu}
        onKeyDown={(event) => { if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) openMenu(event); }}>
        <RowIcon icon={Clock} />
        <button type="button" data-panel-routine-title ref={titleRef} aria-label={`${routine.name}, ${schedule}`} aria-expanded={expanded}
          aria-controls={expanded ? detailsId : undefined} onClick={() => setExpanded(!expanded)}
          className="min-w-0 flex-1 scroll-mt-12 rounded-sm text-left hover:text-accent-text focus-visible:outline-2 focus-visible:outline-focus">
          <span className="block truncate text-[14px] font-medium">{routine.name}</span>
          <span className="block truncate text-[12px] text-ink-secondary" title={next}>{schedule}</span>
        </button>
        {onEditInChat && <>
          {!elapsed && <Switch disabled={!!pending} checked={routine.enabled} aria-label={t("routines.toggle", { name: routine.name })} onClick={toggle} />}
          <SidebarPopoverMenu placement="above" align="end" items={actions} ariaLabel={t("botPanel.routines.actions", { name: routine.name })}
            triggerClassName="flex size-7 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink"
            renderTrigger={() => <Ellipsis size={16} />} />
        </>}
      </div>
      {expanded && <div id={detailsId} data-panel-routine-details={routine.id} className="space-y-2 px-3 pb-3 text-[13px]">
        {held && <p role="status" className="text-ink-secondary">{held}</p>}
        <dl className="space-y-2">
          <div><dt className="text-ink-secondary">{t("routines.drawer.what")}</dt><dd className="whitespace-pre-wrap break-words">{routine.prompt}</dd></div>
          <div><dt className="text-ink-secondary">{t("routines.drawer.schedule")}</dt><dd>{routine.pageWatch ? (
            <ul className="space-y-1 break-all">{routine.pageWatch.sources.map((source) => <li key={source.url}>
              {source.url}{source.pausedAt !== undefined && <> · {t("routines.pausedSchedule")}</>}
            </li>)}</ul>
          ) : scheduleLabel(routine.schedule)}</dd></div>
        </dl>
        {runStatus && <div data-routine-run-feedback className="space-y-1 rounded-lg bg-inset px-2.5 py-2 text-[12px]">
          <div role="status" className="space-y-1">
            <p className={cn("font-medium", run && routineRunTone(run))}>
              {t(testRunId === undefined ? "routines.latestRun" : "botPanel.routines.testStatus", { status: runStatus })}
            </p>
            {runLine && <p className="whitespace-pre-wrap break-words text-ink-secondary">{runLine}</p>}
            {run?.report?.state === "quiet" && <p className="text-ink-secondary">{t("automations.run.nothingNew")}</p>}
            {run?.report?.state === "pending" && <p className="text-ink-secondary">{t("routines.results.pending")}</p>}
          </div>
          {reportTarget && <button type="button" onClick={openReport} className="rounded-sm text-accent-text hover:underline">{t("routines.results.showReport")}</button>}
        </div>}
        {actions.length > 0 && <div className="flex flex-wrap gap-1">{actions.map((action) => (
          <button type="button" key={action.key} data-routine-action={action.key} disabled={action.disabled} onClick={action.onSelect}
            className={cn("rounded-md px-2 py-1 hover:bg-raised disabled:opacity-45", action.key === "delete" && "text-danger")}>{action.label}</button>
        ))}</div>}
      </div>}
      {failure && <p role="alert" className="px-3 pb-2 text-[13px] text-danger">{failure}</p>}
      {confirmDelete && onEditInChat && <ConfirmDialog open title={t("routines.delete")} body={t("routines.event.deleteConfirm", { title: routine.name })}
        confirmLabel={t("routines.delete")} pending={pending === "delete"} onCancel={() => { if (!sending.current) setConfirmDelete(false); }} onConfirm={remove} />}
    </div>
  );
}
