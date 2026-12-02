import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { launchCloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import type { Routine, RoutineRun } from "../shared/routines.ts";
import { startFakeConnectedApps } from "./testing/fake-connected-apps.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { startRoutineMailboxes } from "./testing/routine-team-mailboxes.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { serverLine } from "./server-lines.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const UNREAD = "routines.server.checkUnreadDay";
const SETUP = "routines.server.checkSetupIncomplete";
type Row = { role: string; kind: string; text?: string };
function notice(rows: Row[], name: string, key: "server.runs.checkUnreadDay" | "server.runs.checkSetupIncomplete") {
  const text = serverLine("en", key, { name });
  return rows.filter(row => row.role === "bot" && row.kind === "text" && row.text === text);
}

it("pauses an unreadable personal app watch after a day, tells its owner once, and resumes on a successful empty read", async () => {
  const provider = await startFakeConnectedApps();
  try {
    const controls = {
      OMB_TEST_RESUME_CLOCK: "1", OMB_COMPOSIO_BROKER_URL: provider.url, OMB_COMPOSIO_BROKER_TOKEN: provider.token,
    };
    let restarted: ChildProcess | undefined;
    const server = await launchVerificationServer(controls, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, true);
    try {
      async function api<T>(method: string, path: string, body?: unknown, status = 200): Promise<T> {
        const res = await fetch(server.info.url + path, { method, headers: { origin: server.info.url, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        const result = await res.json();
        expect(res.status, JSON.stringify(result)).toBe(status);
        return result as T;
      }
      const state = () => api<{ routines: Routine[]; runs: RoutineRun[] }>("GET", "/api/routines");
      const { bot } = await api<{ bot: { id: string; threadId: string } }>("POST", "/api/bots", { name: "Personal mail watches", composio: true }, 201);
      const { task } = await api<{ task: { threadId: string } }>("POST", `/api/bots/${bot.id}/tasks`, { title: "Owner's app checks" }, 201);
      const messages = () => api<{ messages: Row[] }>("GET", `/api/threads/${task.threadId}/messages?limit=200`);
      async function create(name: string, anchorAt = Date.now() + 7 * DAY) {
        return (await api<{ routine: Routine }>("POST", "/api/routines", { botId: bot.id, name, prompt: "Check new mail.",
          resultsThreadId: task.threadId, checks: ["mail"], schedule: { type: "interval", everyMinutes: 15, anchorAt } }, 201)).routine;
      }
      async function check(id: string) {
        const { run } = await api<{ run: RoutineRun }>("POST", `/api/routines/${id}/run`, undefined, 201);
        await expect.poll(async () => (await state()).runs.find(one => one.id === run.id)?.status, { timeout: hostTimeout(10_000) }).toMatch(/^(completed|failed)$/);
        return (await state()).routines.find(one => one.id === id)!;
      }
      async function at(offset: number) {
        writeFileSync(join(server.info.dataDir, "resume-clock-ms"), String(offset));
        const real = Date.now();
        await expect.poll(async () => {
          const { routine } = await api<{ routine: Routine }>("PATCH", `/api/routines/${clock.id}`, { name: clock.name });
          return routine.updatedAt;
        }, { timeout: 4_000, interval: 40 }).toBeGreaterThanOrEqual(real + offset);
      }
      const clock = (await api<{ routine: Routine }>("POST", "/api/routines", { name: "Fixture clock", botId: bot.id, prompt: "Clock",
        enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 7 * DAY } }, 201)).routine;
      const watch = await create("Unreachable private inbox", Date.now() + 3 * DAY + 2 * HOUR);
      expect(await check(watch.id)).toMatchObject({ enabled: true });
      expect(provider.calls.map(call => call.tool)).toContain("GMAIL_FETCH_EMAILS");
      await at(2 * DAY);
      const empty = await check(watch.id);
      expect(empty).toMatchObject({ enabled: true });
      expect(empty.checkTroubleCode).toBeUndefined();

      provider.gmailError = "Gmail is temporarily unavailable (503)";
      expect(await check(watch.id)).toMatchObject({ enabled: true, checkTrouble: expect.any(String) });
      await at(3 * DAY - 5 * 60_000);
      expect(await check(watch.id)).toMatchObject({ enabled: true });
      const beforeScheduled = (await state()).runs.filter(run => run.routineId === watch.id).length;
      await at(3 * DAY + 2 * HOUR + 60_000);
      await expect.poll(async () => (await state()).routines.find(one => one.id === watch.id), { timeout: hostTimeout(10_000) })
        .toMatchObject({ enabled: false, nextRunAt: null, checkTroubleCode: UNREAD });
      expect((await state()).runs.filter(run => run.routineId === watch.id)).toHaveLength(beforeScheduled);
      const notices = async () => notice((await messages()).messages, watch.name, "server.runs.checkUnreadDay");
      expect(await notices()).toHaveLength(1);
      await waitForExit(server.child, { signal: "SIGTERM" });
      const env = verificationServerEnvironment(controls, server.info.dataDir, Number(new URL(server.info.url).port));
      const log = openSync(server.info.logPath, "a", 0o600);
      try {
        restarted = spawn(process.execPath, ["--import", new URL("./testing/loopback-fetch.mjs", import.meta.url).href, ...verificationServerArgs(env)], { env, stdio: ["ignore", log, log] });
      } finally { closeSync(log); }
      await expect.poll(async () => {
        try { return (await fetch(server.info.url + "/api/health")).ok; } catch { return false; }
      }, { timeout: hostTimeout(20_000) }).toBe(true);
      expect(await check(watch.id)).toMatchObject({ enabled: false });
      expect(await notices()).toHaveLength(1);

      delete provider.gmailError;
      const start = provider.calls.length;
      await api("PATCH", `/api/routines/${watch.id}`, { enabled: true });
      const resumed = await check(watch.id);
      expect(resumed.enabled).toBe(true);
      expect(resumed.checkTroubleCode).toBeUndefined();
      expect(provider.calls.slice(start).map(call => call.tool)).toContain("GMAIL_FETCH_EMAILS");

      provider.connected.gmail = false;
      const unfinished = await create("Mail without a connection");
      expect(await check(unfinished.id)).toMatchObject({ enabled: false, nextRunAt: null, checkTroubleCode: SETUP });
      expect(notice((await messages()).messages, unfinished.name, "server.runs.checkSetupIncomplete")).toHaveLength(1);
    } finally {
      await waitForExit(restarted, { signal: "SIGTERM" });
      await server.close();
    }
  } finally { await provider.close(); }
}, hostTimeout(90_000));

it("a team personal Bot reads only its saving member's connected mailbox, even after a restart or a scope change", async () => {
  const broker = await startRoutineMailboxes();
  try {
    const fx = await launchCloudSendFixture({ onePasswordToken: "fixture-ops-unused", team: { id: "mail-watch-team", name: "Test mail team",
      env: { OMB_BOT_BOX: "0", OMB_COMPOSIO_BROKER_URL: broker.url },
      engine: `process.env.FAKE_CLAUDE_MARKER_REPLIES = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/watch-replies.json";
process.env.FAKE_CLAUDE_TOOL_CALLS_FILE = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/watch-tools.json";
process.env.FAKE_CLAUDE_DUMP = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/watch-turn.json";` } });
    try {
      const team = fx.team!;
      const subject = "Ada mailbox only - move Wednesday's sketch review";
      const report = "Your private sketch review moved to Wednesday.";
      const saveFromChat = "Set up a private check for mail in this chat.";
      const deleteFromChat = "Delete this private check:";
      const afterSave = "Finished the private mail watch request.";
      writeFileSync(join(team.home, "watch-replies.json"), JSON.stringify({ [subject]: report, [saveFromChat]: afterSave, [deleteFromChat]: "I deleted the private check." }));
      const adaEmail = "ada@watch.example", benEmail = "ben@watch.example";
      async function pair(email: string, role: "member" | "admin") {
        const { token } = await team.pair({ email, role });
        assert(token, "The test member must be paired");
        return token;
      }
      const ada = await pair(adaEmail, "member");
      const ben = await pair(benEmail, "admin");
      async function api(token: string, method: string, path: string, body?: unknown, status = 200) {
        const response = await team.as(token, method, path, body);
        expect(response.status, JSON.stringify(response.body)).toBe(status);
        return response.body;
      }
      const scope = (value: string) => api(ben, "PUT", "/api/team/connection-scopes", { kind: "app", id: "gmail", scope: value });
      await scope("person");
      await api(ada, "POST", "/api/team/my-connections/apps/gmail/connect", {});
      await api(ben, "POST", "/api/team/my-connections/apps/gmail/connect", {});
      const [adas, bens] = broker.authorized;
      assert(adas && bens, "Both test members must have authorized their own mailbox");
      const workspace = [...broker.mailboxes.values()].find(box => box.id !== adas.id && box.id !== bens.id);
      assert(workspace, "A separate workspace installation is required");
      expect(new Set([adas.id, bens.id, workspace.id]).size).toBe(3);

      const { bot } = await api(ben, "POST", "/api/bots", { name: "Ada's private watch", reportsTo: adaEmail }, 201);
      await api(ben, "PUT", `/api/bots/${bot.id}/access`, { everyone: "none", people: {} });
      await api(ben, "PATCH", `/api/bots/${bot.id}`, { composio: true });
      const { task } = await api(ada, "POST", `/api/bots/${bot.id}/tasks`, { title: "Ada's inbox checks", select: false }, 201);
      const create = async (name: string): Promise<Routine> => (await api(ada, "POST", "/api/routines", {
        name, prompt: "Check recent mail.", botId: bot.id, resultsThreadId: task.threadId,
        checks: ["mail"], schedule: { type: "interval", everyMinutes: 15, anchorAt: Date.now() + DAY },
      }, 201)).routine;
      const routine = await create("Team personal mailbox");
      expect(routine).not.toHaveProperty("checkTeamBinding");
      async function check(id = routine.id) {
        const { run } = await api(ada, "POST", `/api/routines/${id}/run`, undefined, 201);
        const state = () => api(ada, "GET", "/api/routines");
        await expect.poll(async () => ((await state()).runs as RoutineRun[]).find(one => one.id === run.id)?.status, { timeout: hostTimeout(10_000) }).toMatch(/^(completed|failed)$/);
        return ((await state()).routines as Routine[]).find(one => one.id === id)!;
      }
      await team.relaunch();
      expect((await check()).enabled).toBe(true);
      expect(adas.calls).toContain("GMAIL_FETCH_EMAILS");
      expect(adas.calls.every(name => name === "GMAIL_GET_PROFILE" || name === "GMAIL_FETCH_EMAILS")).toBe(true);
      expect([...new Set(adas.accountsRead)]).toEqual([adas.account]);
      expect(bens.calls).toEqual([]);
      expect(workspace.calls).toEqual([]);
      adas.subject = subject;
      expect((await check()).enabled).toBe(true);
      const turn = JSON.parse(readFileSync(join(team.home, "watch-turn.json"), "utf8"));
      expect(JSON.stringify(turn.prompt)).toContain(subject);
      expect(Object.keys(turn.mcpConfig?.mcpServers ?? {})).not.toContain("own_apps");
      const ownerRows = (await api(ada, "GET", `/api/threads/${task.threadId}/messages?limit=100`)).messages as Row[];
      expect(ownerRows.some(row => row.role === "bot" && row.text === report)).toBe(true);
      delete adas.subject;
      const previous = [...adas.calls];
      await scope("team");
      expect(await check()).toMatchObject({ enabled: false, checkTroubleCode: SETUP });
      expect(adas.calls).toEqual(previous);
      expect(bens.calls).toEqual([]);
      expect(workspace.calls).toEqual([]);
      const rows = (await api(ada, "GET", `/api/threads/${task.threadId}/messages?limit=100`)).messages;
      expect(notice(rows, routine.name, "server.runs.checkSetupIncomplete")).toHaveLength(1);
      expect([403, 404]).toContain((await team.as(ben, "GET", `/api/threads/${task.threadId}/messages?limit=100`)).status);
      await scope("person");
      await api(ada, "PATCH", `/api/routines/${routine.id}`, { enabled: true });
      expect((await check()).enabled).toBe(true);
      expect(adas.calls.length).toBeGreaterThan(previous.length);
      const pinned = [...adas.calls];
      adas.account = "ca_different_personal_mailbox";
      expect(await check()).toMatchObject({ enabled: false, checkTroubleCode: SETUP });
      expect(adas.calls).toEqual(pinned);
      expect(bens.calls).toEqual([]);
      expect(workspace.calls).toEqual([]);

      const unstarted = await create("Saved before the mailbox switch");
      expect(adas.calls).toEqual(pinned);
      const adminList = await api(ben, "GET", "/api/routines");
      expect((adminList.routines as Routine[]).map(one => one.id)).not.toContain(unstarted.id);
      expect((adminList.runs as RoutineRun[]).map(one => one.routineId)).not.toContain(routine.id);
      const overview = await team.as(ben, "GET", `/api/bots/${bot.id}/overview`);
      expect([200, 403, 404]).toContain(overview.status);
      expect(JSON.stringify(overview.body)).not.toContain(routine.name);
      expect(JSON.stringify(overview.body)).not.toContain(unstarted.id);
      expect([403, 404]).toContain((await team.as(ben, "POST", `/api/routines/${unstarted.id}/run`)).status);
      adas.account = "ca_changed_before_first_read";
      expect(await check(unstarted.id)).toMatchObject({ enabled: false, checkTroubleCode: SETUP });
      expect(adas.calls).toEqual(pinned);
      expect(bens.calls).toEqual([]);
      expect(workspace.calls).toEqual([]);

      const privateRows = async () => (await api(ada, "GET", `/api/threads/${task.threadId}/messages?limit=200`)).messages;
      function scriptWatch(name: string, time: string) {
        writeFileSync(join(team.home, "watch-tools.json"), JSON.stringify([{ name: "trigger", server: "agents", input: {
          action: "create", when: "schedule", name, instructions: `Review my mailbox for ${name}.`, checks: ["mail"],
          schedule: { type: "weekly", weekdays: ["monday"], time },
        } }]));
      }
      const ackCount = (rows: Row[]) => rows.filter(row => row.role === "bot" && row.text === afterSave).length;
      async function saveInPrivateChat(name: string, time: string) {
        const before = ackCount(await privateRows());
        scriptWatch(name, time);
        await api(ada, "POST", `/api/bots/${bot.id}/messages`, { threadId: task.threadId, text: `${saveFromChat} ${name}` }, 202);
        await expect.poll(async () => ackCount(await privateRows()), { timeout: hostTimeout(15_000) }).toBe(before + 1);
        writeFileSync(join(team.home, "watch-tools.json"), "[]");
        const saved = ((await api(ada, "GET", "/api/routines")).routines as Routine[]).find(one => one.name === name);
        expect(saved, JSON.stringify((await privateRows()).slice(-4))).toMatchObject({ enabled: true, checks: ["mail"], sourceThreadId: task.threadId, resultsThreadId: task.threadId });
        assert(saved);
        expect((await privateRows()).some((row: { card?: { routineRequest?: { resultId?: string } } }) => row.card?.routineRequest?.resultId === saved.id)).toBe(true);
        return saved;
      }
      const savedMailbox = adas.account;
      const ready = await saveInPrivateChat("My immediately readable private watch", "11:42");
      const beforeFirstRead = adas.accountsRead.length;
      expect((await check(ready.id)).enabled).toBe(true);
      const newCalls = adas.calls.slice(beforeFirstRead);
      expect(newCalls).toContain("GMAIL_FETCH_EMAILS");
      expect(adas.accountsRead.slice(beforeFirstRead)).toEqual(newCalls.map(() => savedMailbox));
      expect(bens.calls).toEqual([]);
      expect(workspace.calls).toEqual([]);

      const saved = await saveInPrivateChat("Inbox check requested before a change of mailbox", "11:43");
      const beforeChange = [...adas.calls];
      adas.account = "ca_changed_after_chat_confirmation";
      expect(await check(saved.id)).toMatchObject({ enabled: false, checkTroubleCode: SETUP });
      expect(adas.calls).toEqual(beforeChange);
      expect(notice(await privateRows(), saved.name, "server.runs.checkSetupIncomplete")).toHaveLength(1);
      adas.account = savedMailbox;
      await api(ada, "PATCH", `/api/routines/${saved.id}`, { enabled: true });
      expect((await check(saved.id)).enabled).toBe(true);
      expect(adas.accountsRead.at(-1)).toBe(savedMailbox);
      expect(bens.calls).toEqual([]);
      expect(workspace.calls).toEqual([]);
      async function deleteInChat(watch: Routine) {
        const deletedCount = (rows: Row[]) => rows.filter(row => row.role === "bot" && row.text === "I deleted the private check.").length;
        const before = deletedCount(await privateRows());
        writeFileSync(join(team.home, "watch-tools.json"), JSON.stringify([{ name: "delete_trigger", server: "agents",
          input: { trigger_id: watch.id } }]));
        await api(ada, "POST", `/api/bots/${bot.id}/messages`, { threadId: task.threadId, text: `${deleteFromChat} ${watch.name}.` }, 202);
        await expect.poll(async () => deletedCount(await privateRows()), { timeout: hostTimeout(15_000) }).toBe(before + 1);
        writeFileSync(join(team.home, "watch-tools.json"), "[]");
        expect(((await api(ada, "GET", "/api/routines")).routines as Routine[]).map(one => one.id)).not.toContain(watch.id);
        const messages = await privateRows();
        const card = messages.findLast((row: { card?: { routineRequest?: { operation: { action: string; routineId?: string } } } }) =>
          row.card?.routineRequest?.operation.action === "delete" && row.card.routineRequest.operation.routineId === watch.id)?.card;
        expect(card, JSON.stringify(messages.slice(-4))).toMatchObject({ autoApplied: true, routineRequest: { undo: { name: watch.name } } });
        return card.requestId as string;
      }
      const undoReady = await deleteInChat(ready);
      const undoSaved = await deleteInChat(saved);
      const beforeUndo = adas.calls.length;
      adas.account = "ca_replacement_when_undoing_delete";
      await team.relaunch();
      for (const requestId of [undoReady, undoSaved]) {
        expect(await api(ada, "POST", `/api/threads/${task.threadId}/undo`, { requestId })).toMatchObject({ ok: true, undone: true });
      }
      const restored = (await api(ada, "GET", "/api/routines")).routines as Routine[];
      const restoredReady = restored.find(one => one.name === ready.name), restoredSaved = restored.find(one => one.name === saved.name);
      assert(restoredReady?.enabled && restoredSaved?.enabled, "Undo must restore both previously enabled checks");
      expect([restoredReady, restoredSaved].map(one => one.resultsThreadId)).toEqual([task.threadId, task.threadId]);
      expect(adas.calls).toHaveLength(beforeUndo);
      expect(await check(restoredReady.id)).toMatchObject({ enabled: false, checkTroubleCode: SETUP });
      expect(adas.calls).toHaveLength(beforeUndo);
      adas.account = savedMailbox;
      expect((await check(restoredSaved.id)).enabled).toBe(true);
      const restoredCalls = adas.calls.slice(beforeUndo);
      expect(restoredCalls).toContain("GMAIL_FETCH_EMAILS");
      expect(adas.accountsRead.slice(beforeUndo)).toEqual(restoredCalls.map(() => savedMailbox));
      expect(bens.calls).toEqual([]);
      expect(workspace.calls).toEqual([]);
      const beforeRoom = [...adas.calls];
      const roomWatch = "Personal inbox from a group";
      const { group } = await api(ada, "POST", "/api/groups", { name: "Group watch requests", memberIds: [bot.id],
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } }, 201);
      scriptWatch(roomWatch, "11:44");
      await api(ada, "POST", `/api/groups/${group.id}/messages`, { threadId: group.threadId, text: `@${bot.name} ${saveFromChat}` }, 202);
      const roomRows = async () => (await api(ada, "GET", `/api/threads/${group.threadId}/messages?limit=60`)).messages;
      await expect.poll(async () => ackCount(await roomRows()), { timeout: hostTimeout(15_000) }).toBe(1);
      writeFileSync(join(team.home, "watch-tools.json"), "[]");
      const groupCheck = ((await api(ada, "GET", "/api/routines")).routines as Routine[]).find(one => one.name === roomWatch);
      expect(groupCheck, JSON.stringify(await roomRows())).toBeUndefined();
      const roomMessages = await roomRows();
      const request = roomMessages.find((row: { card?: { routineRequest?: unknown } }) => row.card?.routineRequest);
      expect(request, JSON.stringify(roomMessages)).toBeUndefined();
      expect(adas.calls).toEqual(beforeRoom);

      await api(ben, "PUT", `/api/bots/${bot.id}/reports-to`, { email: benEmail });
      for (const person of [ada, ben]) {
        const resumed = await team.as(person, "PATCH", `/api/routines/${restoredSaved.id}`, { enabled: true });
        expect([403, 404, 409], JSON.stringify(resumed.body)).toContain(resumed.status);
        const attempted = await team.as(person, "POST", `/api/routines/${restoredSaved.id}/run`);
        expect([403, 404, 409], JSON.stringify(attempted.body)).toContain(attempted.status);
      }
      expect(adas.calls).toEqual(beforeRoom);
      expect(bens.calls).toEqual([]);
      expect(workspace.calls).toEqual([]);
    } finally { await fx.close(); }
  } finally { await broker.close(); }
}, hostTimeout(120_000));
