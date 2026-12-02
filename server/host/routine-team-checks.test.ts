import { afterEach, expect, it, vi } from "vitest";
import * as composio from "../composio.ts";
import { CALENDARS_TOOL, CALENDAR_LIST_TOOL } from "../connected-reads.ts";
import { personKey } from "../person-key.ts";
import type { Routine, RoutineRun } from "../routines.ts";
import type { BotRecord, TaskRecord } from "../store.ts";
import { createRoutineTeamChecks } from "./routine-team-checks.ts";

afterEach(() => vi.restoreAllMocks());

function fixture() {
  const email = "ada@example.test", person = personKey({ id: "", email });
  const bot = { id: "personal", createdBy: email, access: { everyone: "none", people: {} }, ownerRevision: 1 } as BotRecord;
  const task = { threadId: "ada-private" } as TaskRecord;
  const access = { url: "http://127.0.0.1:1", token: "fixture-installation" };
  const routine: Routine = { id: "calendar-watch", name: "My calendar", prompt: "Check my calendar.", checks: ["calendar"],
    target: "bot", runOn: "maus", botId: bot.id, enabled: true, durationMinutes: 30,
    schedule: { type: "interval", everyMinutes: 15, anchorAt: 0 }, nextRunAt: null,
    sourceThreadId: task.threadId, resultsThreadId: task.threadId, createdAt: 0, updatedAt: 0 };
  const activeIds = ["cal-at-save"];
  const inventory = vi.spyOn(composio, "connectionStatus").mockImplementation(async (_cfg, apps, as) => {
    expect(as).toBe(access);
    expect(apps).toEqual(["googlecalendar"]);
    return { googlecalendar: { connected: true, pending: false, status: "ACTIVE", accounts: activeIds.map(id => ({ id, status: "ACTIVE" })) } };
  });
  const calls: Array<{ tool_slug: string; account: string }> = [];
  const relay = vi.spyOn(composio, "relayMcp").mockImplementation(async (_cfg, frame, _session, beforeSend, _signal, as) => {
    expect(as).toBe(access);
    await beforeSend?.();
    const { id, method, params } = frame as { id?: string; method: string; params?: { arguments: { tools: typeof calls } } };
    if (method === "tools/call") calls.push(...params!.arguments.tools);
    const text = JSON.stringify({ successful: true, data: { items: [] } });
    return { contentType: "application/json", status: 200, bytes: new TextEncoder().encode(JSON.stringify({
      jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] },
    })) };
  });
  const allowed = vi.fn(() => true);
  let membership = "ada-membership";
  const host = createRoutineTeamChecks({
    cfg: {}, teamId: "original-team", store: { bot: id => id === bot.id ? bot : null, botGeneration: () => "bot-generation",
      taskByThread: (id, thread) => id === bot.id && thread === task.threadId ? task : undefined, tasks: () => [task] },
    manager: () => ({ checkTeamBinding: () => routine.checkTeamBinding }), privateTo: thread => thread === task.threadId ? person : null,
    membershipId: address => address === email ? membership : null, access: key => key === person ? access : null,
    personApps: () => ["googlecalendar"], allowed,
  });
  const save = async () => { routine.checkTeamBinding = host.bind(routine, person, await host.capture(routine, person)); };
  return { activeIds, allowed, bot, calls, host, inventory, person, relay, routine, save, replaceMember: () => { membership = "rejoined"; } };
}

it("reads the calendar named at save, including when another account is added before its first check", async () => {
  const s = fixture();
  await s.save();
  s.activeIds.unshift("second-account");
  const source = s.host.sources(s.routine)!;
  expect(await source.reads.connected()).toEqual({ googlecalendar: true, gmail: false });
  expect(await source.reads.session().events(0, 60_000)).toEqual([]);
  expect(s.calls.map(({ tool_slug, account }) => [tool_slug, account])).toEqual([
    [CALENDARS_TOOL, "cal-at-save"], [CALENDAR_LIST_TOOL, "cal-at-save"],
  ]);
  expect(JSON.stringify(s.routine.checkTeamBinding)).not.toContain("cal-at-save");
  await expect(source.reads.session().emails(0, 1)).rejects.toThrow("unavailable");
  s.activeIds.pop();
  expect((await source.reads.connected())?.googlecalendar).toBe(false);
  await expect(source.reads.session().events(0, 60_000)).rejects.toThrow("unavailable");
  expect(s.calls).toHaveLength(2);
});

it("revoking read access between inventory and dispatch stops the read and any queued private run", async () => {
  const s = fixture();
  await s.save();
  const source = s.host.sources(s.routine)!;
  await source.reads.connected();
  const run: RoutineRun = { id: "queued", botId: s.bot.id, routineId: s.routine.id, routineName: s.routine.name,
    target: "bot", runOn: "maus", scheduledFor: 0, status: "queued", manual: false, createdAt: 0, checkKey: `chk-${source.key}-first`,
    sourceThreadId: s.routine.sourceThreadId, resultsThreadId: s.routine.resultsThreadId };
  expect(s.host.mayDispatch(s.routine, run)).toBe(true);
  expect(s.host.mayReport(run)).toBe(true);
  expect(s.host.mayReport({ ...run, resultsThreadId: "another-chat" })).toBe(false);
  expect(s.host.mayTest(s.routine, s.person, s.routine.sourceThreadId)).toBe(true);
  expect(s.host.mayTest(s.routine, s.person, "another-chat")).toBe(false);
  expect(s.host.mayDispatch(s.routine, { ...run, botId: "another-bot" })).toBe(false);
  expect(s.host.mayDispatch(s.routine, { ...run, resultsThreadId: "another-chat" })).toBe(false);
  s.allowed.mockReturnValue(false);
  await expect(source.reads.session().events(0, 60_000)).rejects.toThrow("unavailable");
  expect(s.host.mayDispatch(s.routine, run)).toBe(false);
  expect(s.relay).not.toHaveBeenCalled();
  delete s.routine.checkTeamBinding;
  expect(s.host.mayReport(run)).toBe(false);
});

it("accepts only the owner's private chat and leaves an ambiguous account selection empty", async () => {
  const s = fixture();
  expect(await s.host.capture(s.routine, "another-person")).toBeUndefined();
  expect(await s.host.capture({ ...s.routine, resultsThreadId: "another-chat" }, s.person)).toBeUndefined();
  expect(s.inventory).not.toHaveBeenCalled();
  s.activeIds.push("another-account-at-save");
  await s.save();
  expect(s.routine.checkTeamBinding?.accounts).toEqual({});
  s.activeIds.pop();
  expect(await s.host.sources(s.routine)!.reads.connected()).toEqual({ googlecalendar: false, gmail: false });
  expect(s.inventory).toHaveBeenCalledTimes(1);
  s.bot.ownerRevision!++;
  expect(s.host.sources(s.routine)).toBeNull();
  expect(s.relay).not.toHaveBeenCalled();
});

it.each(["ownership", "membership"])("refuses both an old Undo snapshot and a fresh capture after %s changed", async change => {
  const s = fixture();
  await s.save();
  const old = s.routine.checkTeamBinding!;
  if (change === "ownership") s.bot.ownerRevision!++;
  else s.replaceMember();
  const fresh = await s.host.capture(s.routine, s.person);
  expect(fresh).toBeDefined();
  expect(s.host.bind(s.routine, s.person, fresh)).toBeUndefined();
  expect(s.host.mayTest(s.routine, s.person)).toBe(false);
  expect(s.host.bind({ ...s.routine, checkTeamBinding: undefined }, s.person, old)).toBeUndefined();
  expect(s.host.sources(s.routine)).toBeNull();
  expect(s.relay).not.toHaveBeenCalled();
});
