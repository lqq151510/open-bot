import { findCallTranscriptPages, readCallTranscriptPage, readMessageText, recallMessages, recentMessages } from "../message-db.ts";
import { claimRecallCrossings, recallCrossingLabel } from "../recall-disclosure.ts";
import { parseSince, parseUntil } from "../recent-work.ts";
import type { BotRecord, GroupRecord, Store } from "../store.ts";
import type { TeamMemory } from "../team-memory.ts";
import { searchMemoryFiles } from "../workspace.ts";
import { PASS, type RouteHandler } from "./table.ts";

const SESSION_READ_MAX_CHARS = 8_000;

/** Dispatch inside the internal capability gate after it checks the sender and source conversation claims. */
export function createInternalSessionRecallRoutes(deps: {
  store: Pick<Store, "bot" | "groupByThread" | "taskByThread" | "appendMessage">;
  fromThreadId: string;
  ownsThread(botId: string, threadId: string): boolean;
  recallThreads(bot: BotRecord): { roomByThread: Map<string, GroupRecord>; ownThreads: string[] };
  privateTranscript(botId: string, threadId: string): boolean;
  memoryIds(botId: string, threadId: string): readonly string[];
  teamMemory: Pick<TeamMemory, "search">;
  language(threadId: string): string | undefined;
}): RouteHandler {
  const { store, fromThreadId } = deps;
  const disclose = (bot: BotRecord, sources: readonly string[]) => {
    const crossing = claimRecallCrossings(fromThreadId, sources);
    if (!crossing.count) return;
    store.appendMessage(fromThreadId, {
      role: "bot",
      kind: "activity",
      from: { botId: bot.id, name: bot.name, color: bot.color },
      tool: { name: recallCrossingLabel(bot.name, crossing.count, deps.language(fromThreadId)), ok: true },
    });
  };
  return async ({ res, url, path, method, json }) => {
    if (method !== "GET" || (path !== "/api/internal/session-search" && path !== "/api/internal/session-read")) return PASS;
    const from = store.bot(url.searchParams.get("fromBotId") ?? "");
    if (!from) return json(res, 403, { error: "unknown sender" });
    if (!deps.ownsThread(from.id, fromThreadId)) return json(res, 403, { error: "source conversation does not belong to sender" });

    if (path === "/api/internal/session-read") {
      const threadId = (url.searchParams.get("threadId") ?? "").trim();
      const messageId = (url.searchParams.get("messageId") ?? "").trim();
      if (!threadId || !messageId) return json(res, 400, { error: "threadId and messageId are required" });
      const { ownThreads, roomByThread } = deps.recallThreads(from);
      const message = ownThreads.includes(threadId) ? (readMessageText(threadId, messageId)
        ?? (threadId === fromThreadId && deps.privateTranscript(from.id, fromThreadId) ? readCallTranscriptPage(threadId, messageId) : null)) : null;
      // A message from an unauthorized thread looks missing, so its id cannot be probed.
      if (!message) return json(res, 404, { error: "no such message in your conversations" });
      const crossed = Boolean(store.groupByThread(fromThreadId)) && threadId !== fromThreadId && !roomByThread.has(threadId);
      if (crossed) disclose(from, [threadId]);
      return json(res, 200, {
        ...message,
        crossed,
        text: message.text.length > SESSION_READ_MAX_CHARS ? `${message.text.slice(0, SESSION_READ_MAX_CHARS)}…` : message.text,
        task: store.taskByThread(from.id, threadId)?.title,
      });
    }

    const q = (url.searchParams.get("q") ?? "").trim();
    const now = Date.now();
    const sinceRaw = url.searchParams.get("since");
    const untilRaw = url.searchParams.get("until");
    const since = sinceRaw ? parseSince(sinceRaw, now) : null;
    const until = untilRaw ? parseUntil(untilRaw, now) : null;
    if (sinceRaw && since === null) return json(res, 400, { error: "since must be a date, or a span like 24h, 3d, today, yesterday" });
    if (untilRaw && until === null) return json(res, 400, { error: "until must be a date, or a span like 24h, 3d, today, yesterday" });
    if (!q && since === null) return json(res, 400, { error: "q or since is required" });
    const range = since !== null || until !== null
      ? { ...(since !== null ? { since } : {}), ...(until !== null ? { until } : {}) }
      : undefined;
    const rawLimit = Number(url.searchParams.get("limit"));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.trunc(rawLimit), 25) : 12;
    const scope = url.searchParams.get("scope") ?? "all";
    if (scope !== "all" && scope !== "conversations" && scope !== "memory" && scope !== "team") {
      return json(res, 400, { error: "scope must be all, conversations, memory, or team" });
    }
    const memoryHits = scope === "conversations" || scope === "team" || !q || from.memoryEnabled === false
      ? [] : deps.memoryIds(from.id, fromThreadId).flatMap((id) => searchMemoryFiles(id, q, limit)).slice(0, limit);
    if (scope === "memory" || scope === "team") return json(res, 200, { hits: [], memoryHits, teamHits: scope === "team" ? deps.teamMemory.search(from.section, q, limit, range) : [] });
    const { roomByThread, ownThreads } = deps.recallThreads(from);
    const inRoom = Boolean(store.groupByThread(fromThreadId));
    const regularHits = q ? recallMessages(q, ownThreads, limit, range) : recentMessages(ownThreads, range ?? {}, limit);
    const callPages = ownThreads.includes(fromThreadId) && deps.privateTranscript(from.id, fromThreadId) ? findCallTranscriptPages(fromThreadId, q, limit, range) : [];
    const found = callPages.length ? [...callPages, ...regularHits].sort((a, b) => b.at - a.at).slice(0, limit) : regularHits;
    const hits = found.map((hit) => {
      const room = roomByThread.get(hit.threadId);
      return {
        ...hit,
        task: room ? (room.tasks ?? []).find((task) => task.threadId === hit.threadId)?.title : store.taskByThread(from.id, hit.threadId)?.title,
        ...(room ? { room: room.name } : {}),
        current: hit.threadId === fromThreadId,
        crossed: inRoom && !room && hit.threadId !== fromThreadId,
      };
    });
    if (inRoom) disclose(from, hits.filter((hit) => hit.crossed).map((hit) => hit.threadId));
    return json(res, 200, { hits, memoryHits, teamHits: scope === "conversations" ? [] : deps.teamMemory.search(from.section, q, limit, range) });
  };
}
