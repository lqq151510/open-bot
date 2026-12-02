import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { Routine, RoutineRun } from "../shared/routines.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { launchRestartableServer } from "./testing/restartable-server.ts";

type BotReply = { bot: { id: string; threadId: string } };
type TaskReply = { task: { threadId: string } };
type Message = { role: string; kind: string; text: string };

it("recovers private page pause notices once after a failed chat write and suppresses stale deliveries", async () => {
  const server = await launchRestartableServer();
  const sql = (statement: string) => {
    const database = new DatabaseSync(join(server.dataDir, "messages.db"));
    try { database.exec(statement); } finally { database.close(); }
  };
  async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(server.url + path, { method, headers: { origin: server.url, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json();
    expect(response.ok, JSON.stringify(result)).toBe(true);
    return result as T;
  }
  const lines = async (thread: string): Promise<string[]> => (await api<{ messages: Message[] }>("GET", `/api/threads/${thread}/messages?limit=150`))
    .messages.filter(message => message.role === "bot" && message.kind === "text").map(message => message.text);
  try {
    const { bot } = await api<BotReply>("POST", "/api/bots", { name: "Page owner" });
    const { bot: other } = await api<BotReply>("POST", "/api/bots", { name: "Other bot" });
    const { bot: hidden } = await api<BotReply>("POST", "/api/bots", { name: "Hidden bot" });
    const { task } = await api<TaskReply>("POST", `/api/bots/${bot.id}/tasks`, { title: "Original page chat" });
    const { task: outside } = await api<TaskReply>("POST", `/api/bots/${bot.id}/tasks`, { title: "Outside task" });
    const { group } = await api<{ group: { threadId: string } }>("POST", "/api/groups", { name: "Fixture room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
    const at = Date.now();
    const { routine: template } = await api<{ routine: Routine }>("POST", "/api/routines", { name: "Fixture watch", prompt: "Report page changes", botId: bot.id,
      schedule: { type: "interval", everyMinutes: 15, anchorAt: at + 86_400_000 }, resultsThreadId: task.threadId });
    await server.stop();
    const registry = join(server.dataDir, "bots.json");
    const bots = JSON.parse(readFileSync(registry, "utf8")) as Array<{ id: string; hidden?: boolean; tasks: Array<{ threadId: string; outside?: true; botApi?: true }> }>;
    bots.find(b => b.id === hidden.id)!.hidden = true;
    Object.assign(bots.find(b => b.id === bot.id)!.tasks.find(t => t.threadId === outside.threadId)!, { outside: true, botApi: true });
    writeFileSync(registry, JSON.stringify(bots));
    const saved = join(server.dataDir, "routines.json");
    const state = JSON.parse(readFileSync(saved, "utf8")) as { routines: Routine[]; runs: RoutineRun[] };
    const paused = (host: string, pauseNoticeId = randomUUID()) => ({ url: `https://${host}/private-path`, fingerprint: "a".repeat(64), readAt: at, pausedAt: at, pauseNoticeId });
    const batch = randomUUID();
    const watch: Routine = { ...template, name: "Partially blocked watch", sourceThreadId: task.threadId, pageWatch: { cooldownMinutes: 30, sources: [
      paused("first.invalid", batch), paused("second.invalid", batch), { url: "https://working.invalid/", readAt: at, fingerprint: "b".repeat(64) }] } };
    const closed = (host: string, thread: string): Routine => ({ ...watch, id: randomUUID(), name: host, enabled: false, nextRunAt: null,
      sourceThreadId: thread, pageWatch: { cooldownMinutes: 30, sources: [paused(host)] } });
    const resumed = closed("resolved.invalid", task.threadId);
    const removed = closed("removed.invalid", task.threadId);
    const legacy = closed("old-notice.invalid", task.threadId);
    delete legacy.pageWatch!.sources[0]!.pauseNoticeId;
    const excluded = [closed("another-bot.invalid", other.threadId), closed("public-group.invalid", group.threadId),
      closed("external-caller.invalid", outside.threadId), { ...closed("hidden-bot.invalid", hidden.threadId), botId: hidden.id }];
    state.routines = [watch, resumed, removed, legacy, ...excluded];
    const orphanId = randomUUID();
    state.runs.push({ id: orphanId, routineId: randomUUID(), routineName: "Deleted private page watch", prompt: "Obsolete private page",
      botId: bot.id, checkKey: `page-watch:${randomUUID()}`, runOn: "maus", target: "bot", status: "queued", triggerSource: "schedule", manual: false,
      resultsThreadId: task.threadId, scheduledFor: at, createdAt: at });
    writeFileSync(saved, JSON.stringify(state));
    sql("CREATE TRIGGER refuse_page_notice BEFORE INSERT ON command_receipts WHEN NEW.kind = 'routine.page-paused' BEGIN SELECT RAISE(ABORT, 'fixture rejects notice'); END;");
    await server.start();
    expect(readFileSync(server.logPath, "utf8")).toContain("will retry a pending page watch pause notice");
    const hasPage = (messages: string[]) => messages.filter(text => text.includes(".invalid"));
    expect(hasPage(await lines(task.threadId))).toEqual([]);
    await api("PATCH", `/api/routines/${resumed.id}`, { enabled: true });
    await api("DELETE", `/api/routines/${removed.id}`);
    sql("DROP TRIGGER refuse_page_notice");
    await expect.poll(async () => hasPage(await lines(task.threadId)), { timeout: hostTimeout(18_000) })
      .toEqual([expect.stringContaining("first.invalid, second.invalid")]);
    const { routines, runs } = await api<{ routines: Routine[]; runs: RoutineRun[] }>("GET", "/api/routines");
    expect(routines.find(row => row.id === watch.id)).toMatchObject({ enabled: true });
    expect(runs.find(row => row.id === orphanId)).toMatchObject({ status: "cancelled" });
    expect(hasPage(await lines(other.threadId))).toEqual([]);
    const before = hasPage(await lines(task.threadId));
    expect(before.join(" ")).not.toMatch(/private-path|working|another-bot|resolved|removed|old-notice/);
    await server.stop();
    await server.start();
    expect(hasPage(await lines(task.threadId))).toEqual(before);
    expect(hasPage(await lines(other.threadId))).toEqual([]);
    const database = new DatabaseSync(join(server.dataDir, "messages.db"), { readOnly: true });
    try {
      expect(database.prepare("SELECT COUNT(*) AS notices FROM command_receipts WHERE kind = 'routine.page-paused'").get())
        .toMatchObject({ notices: 1 });
    } finally { database.close(); }
  } finally { await server.close(); }
}, hostTimeout(90_000));
