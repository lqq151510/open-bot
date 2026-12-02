import { isRoutineCheckPause, type RoutineCheckPauseCode } from "../../shared/routine-check-pause.ts";
import { commandReceipt } from "../commands.ts";
import type { Routine } from "../routines.ts";
import { conversationLanguage, serverLine, type ServerLineKey } from "../server-lines.ts";
import type { Store } from "../store.ts";

const lines: Record<RoutineCheckPauseCode, ServerLineKey> = {
  "routines.server.checkSetupIncomplete": "server.runs.checkSetupIncomplete",
  "routines.server.checkUnreadDay": "server.runs.checkUnreadDay",
};

interface NoticeHost {
  store: Pick<Store, "bot" | "taskByThread" | "appendMessage" | "patchTask">;
  teamId?: string;
  binding(id: string): { teamId: string; personKey: string; threadId: string; membershipId: string } | undefined;
  memberCurrent(person: string, membershipId: string): boolean;
  privateTo(id: string): string | null;
  personal(): boolean;
  privateChat(botId: string, threadId: string): boolean;
  main(botId: string): string | undefined;
}

export function createRoutineCheckNotice(deps: NoticeHost) {
  return (routine: Routine): void => {
    const code = routine.checkTroubleCode;
    if (routine.enabled || routine.checkPausedAt === undefined || !isRoutineCheckPause(code)) return;
    const bot = deps.store.bot(routine.botId);
    if (!bot || bot.hidden) return;
    const ownChat = (threadId?: string): threadId is string => {
      const task = threadId && deps.store.taskByThread(bot.id, threadId);
      return Boolean(task && !task.outside && !task.routineRunId && deps.privateChat(bot.id, task.threadId));
    };
    let threadId: string | undefined;
    if (deps.teamId) {
      const binding = deps.binding(routine.id);
      if (!binding || binding.teamId !== deps.teamId || !deps.memberCurrent(binding.personKey, binding.membershipId) ||
          !ownChat(binding.threadId) || deps.privateTo(binding.threadId) !== binding.personKey) return;
      threadId = binding.threadId;
    } else if (deps.personal()) {
      threadId = [routine.sourceThreadId, routine.resultsThreadId, deps.main(bot.id)].find(ownChat);
    }
    if (!threadId) return;
    const command = { kind: "routine.check-paused", key: JSON.stringify([routine.id, routine.checkPausedAt]) };
    if (commandReceipt(command.kind, command.key)) return;
    const text = serverLine(conversationLanguage(threadId), lines[code], { name: routine.name });
    deps.store.appendMessage(threadId, { role: "bot", kind: "text", text }, command);
    deps.store.patchTask(bot.id, threadId, { unread: true });
  };
}

export function replayCheckNotices(routines: readonly Routine[], notify: (routine: Routine) => void): void {
  for (const routine of routines) {
    if (routine.enabled || !isRoutineCheckPause(routine.checkTroubleCode)) continue;
    try { notify(routine); }
    catch { console.warn("routines: could not deliver a pending connected-app pause notice"); }
  }
}

export function createPageWatchHost(store: NoticeHost["store"], host: {
  privateChat(botId: string, threadId: string): boolean;
  routines(): readonly Routine[];
}) {
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryMs = 5_000;
  function mayRun(routine: Pick<Routine, "botId" | "sourceThreadId">): boolean {
    return Boolean(routine.sourceThreadId && host.privateChat(routine.botId, routine.sourceThreadId));
  }
  function deliver(routine: Routine): void {
    const threadId = routine.sourceThreadId;
    if (!threadId || !mayRun(routine)) return;
    const batches = new Map<string, Set<string>>();
    for (const source of routine.pageWatch?.sources ?? []) {
      if (source.pausedAt === undefined || !source.pauseNoticeId) continue;
      const sites = batches.get(source.pauseNoticeId) ?? new Set<string>();
      sites.add(new URL(source.url).host);
      batches.set(source.pauseNoticeId, sites);
    }
    for (const [id, sites] of batches) {
      const command = { kind: "routine.page-paused", key: JSON.stringify([routine.id, threadId, id]) };
      if (commandReceipt(command.kind, command.key)) continue;
      const text = serverLine(conversationLanguage(threadId), "server.runs.pageWatchPaused", { name: routine.name, sites: [...sites].join(", ") });
      store.appendMessage(threadId, { role: "bot", kind: "text", text }, command);
      store.patchTask(routine.botId, threadId, { unread: true });
    }
  }
  function notice(routine: Routine): void {
    try { deliver(routine); } catch {
      if (retry) return;
      console.warn("routines: will retry a pending page watch pause notice");
      retry = setTimeout(recover, retryMs);
      retry.unref();
      retryMs = Math.min(5 * 60_000, retryMs * 2);
    }
  }
  function recover(): void {
    clearTimeout(retry);
    retry = undefined;
    for (const routine of host.routines()) {
      if (routine.pageWatch?.sources.some(source => source.pauseNoticeId)) notice(routine);
    }
    if (!retry) retryMs = 5_000;
  }
  return { mayRun, notice, recover, close() {
    clearTimeout(retry);
    retry = undefined;
  } };
}
