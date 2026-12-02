// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadLocale, setLocale } from "@/lib/i18n";
import type { Routine, RoutineRun } from "@/lib/routines";
import { withOlderRoutineRuns } from "@/state/routine-runs";
import type { Action } from "@/state/store";
import { RoutineRow } from "./RoutineRow";

const store = vi.hoisted(() => ({
  dispatch: vi.fn(), runs: [] as RoutineRun[],
  bots: [] as Array<{ id: string; name: string; threadId: string; tasks?: Array<{ threadId: string }> }>,
}));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: { routineRuns: store.runs, bots: store.bots, groups: [] }, dispatch: store.dispatch }) }));

const morning: Routine = {
  id: "task-b", botId: "bot-a", target: "bot", runOn: "maus", name: "Morning", prompt: "Gather the overnight updates.",
  schedule: { type: "daily", weekdays: [], time: "08:00" }, nextRunAt: null, durationMinutes: 10, enabled: true, createdAt: 1, updatedAt: 1,
};
const fixtureRun = (id: string, fields: Partial<RoutineRun> = {}): RoutineRun => ({
  id, routineId: morning.id, routineName: morning.name, botId: morning.botId, target: "bot", runOn: "maus",
  scheduledFor: 1, createdAt: 1, status: "queued", manual: true, ...fields,
});

let root: Root;
let host: HTMLDivElement;
const edit = vi.fn();
const element = (selector: string) => document.querySelector<HTMLButtonElement>(selector);
const click = (selector: string) => act(() => element(selector)!.click());
const action = (key: string) => `[data-routine-action="${key}"]`;
const feedback = () => element("[data-routine-run-feedback]");
const render = (allowed = true) => act(() => root.render(createElement(RoutineRow, { routine: morning, onEditInChat: allowed ? edit : undefined })));
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  store.dispatch.mockReset();
  store.dispatch.mockImplementation((event: Action) => {
    if (event.type === "routineRunsLoaded") store.runs = withOlderRoutineRuns(store.runs, event.runs);
  });
  store.runs = [];
  store.bots = [];
  edit.mockClear();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("reads the instruction and time without mutating the routine, including in a read-only view", () => {
  render(false);
  click("[data-panel-routine-title]");
  const details = element("[data-panel-routine-details]")!;
  expect(details.textContent).toContain(morning.prompt);
  expect(details.textContent).toContain("8:00");
  expect(element("[role=switch], [aria-haspopup=menu], [data-routine-action]")).toBeNull();
  expect(store.dispatch).not.toHaveBeenCalled();
});

it("shows each page watch source with its own paused state", () => {
  const live = { url: "https://example.com/live", fingerprint: "a".repeat(64), readAt: 1 };
  const paused = { ...live, url: "https://example.org/paused", pausedAt: 2 };
  const routine = { ...morning, pageWatch: { sources: [live, paused], cooldownMinutes: 30 } };
  act(() => root.render(createElement(RoutineRow, { routine })));
  click("[data-panel-routine-title]");
  const rows = Array.from(document.querySelectorAll("[data-panel-routine-details] li"), (row) => row.textContent);
  expect(rows).toEqual([live.url, `${paused.url} · Paused`]);
});

it("shows a plain manual pause and both localized app-check pause reasons without provider details", async () => {
  const providerError = "Provider HTTP 503: private calendar name";
  const draw = (checkTroubleCode?: string) => act(() => root.render(createElement(RoutineRow, {
    routine: { ...morning, enabled: false, checks: ["calendar"], checkTrouble: providerError, checkTroubleCode }, onEditInChat: edit,
  })));
  const note = () => element("[data-panel-routine-details] [role=status]")?.textContent;
  render();
  click("[role=switch]");
  expect(store.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "updateRoutine", patch: { enabled: false } }));
  act(() => store.dispatch.mock.lastCall![0].onSettled());
  draw();
  click("[data-panel-routine-title]");
  expect(element("[role=switch]")?.getAttribute("aria-checked")).toBe("false");
  expect(element("[data-panel-routine-title]")?.textContent).toContain("Paused");
  expect(element(action("toggle"))?.textContent).toBe("Resume");
  expect(note()).toBeUndefined();
  expect(host.textContent).not.toContain(providerError);

  draw("routines.server.checkSetupIncomplete");
  expect(note()).toContain("Connect them and allow the bot to read them");
  expect(host.textContent).not.toContain(providerError);
  try {
    await loadLocale("zh-CN");
    draw("routines.server.checkSetupIncomplete");
    expect(note()).toBe("例程已暂停。请先连接所需的应用，并允许 Bot 读取，再恢复例程。");
    draw("routines.server.checkUnreadDay");
    expect(note()).toBe("例程已连续 24 小时无法读取任何已连接的应用。请检查连接后恢复例程。");
    expect(host.textContent).not.toContain(providerError);
  } finally {
    setLocale("en");
  }
});

it("waits for the selected run, offers retry on failure and stages edits separately", () => {
  render();
  click("[data-panel-routine-title]");
  click(action("test"));
  const first = store.dispatch.mock.calls[0]![0];
  expect(first).toMatchObject({ type: "runRoutine", routineId: morning.id });
  expect(element(action("test"))!.disabled).toBe(true);
  expect(feedback()?.textContent).toBe("Test: Starting…");
  click(action("test"));
  expect(store.dispatch).toHaveBeenCalledTimes(1);
  act(() => { first.onError(new Error("fixture offline")); first.onSettled(); });
  expect(element("[role=alert]")!.textContent).toBe("fixture offline");
  click(action("test"));
  const retry = store.dispatch.mock.calls[1]![0];
  act(() => { retry.onStarted(fixtureRun("run-1")); retry.onSettled(); });
  expect(feedback()?.textContent).toBe("Test: Queued");
  store.runs = [fixtureRun("run-1", { status: "waiting", attention: "Choose a destination." })];
  render();
  expect(feedback()?.textContent).toBe("Test: WaitingChoose a destination.");
  expect(element(action("test"))!.disabled).toBe(true);
  store.runs = [fixtureRun("run-1", { status: "completed" })];
  render();
  expect(element(action("test"))!.disabled).toBe(false);
  expect(feedback()?.textContent).toBe("Test: Completed");
  click(action("edit"));
  expect(edit).toHaveBeenCalledWith(morning);
});

it("tracks the exact test over newer runs and uses the latest run when the row remounts", () => {
  render();
  click("[data-panel-routine-title]");
  click(action("test"));
  const queued = fixtureRun("test");
  store.runs = [
    { ...queued, status: "failed", error: "The fixture provider failed." },
    fixtureRun("other", { createdAt: 2, status: "completed", manual: false, output: "A scheduled run" }),
  ];
  const attempt = store.dispatch.mock.calls[0]![0];
  act(() => { attempt.onStarted(queued); attempt.onSettled(); });
  expect(feedback()?.textContent).toBe("Test: FailedThe fixture provider failed.");

  click(action("test"));
  expect(feedback()?.textContent).toBe("Test: Starting…");
  const retry = store.dispatch.mock.lastCall![0];
  act(() => { retry.onError(new Error("Could not start")); retry.onSettled(); });
  expect(feedback()).toBeNull();
  expect(element("[role=alert]")?.textContent).toBe("Could not start");

  act(() => root.render(null));
  render();
  click("[data-panel-routine-title]");
  expect(feedback()?.textContent).toBe("Latest: CompletedA scheduled run");
});

it("distinguishes quiet and pending reports and opens only a posted report reachable in chat", () => {
  const completed = fixtureRun("one", { status: "completed", report: { state: "quiet" }, output: "Internal quiet marker" });
  store.runs = [completed];
  render(false);
  click("[data-panel-routine-title]");
  expect(feedback()?.textContent).toBe("Latest: CompletedNothing new");
  expect(feedback()?.querySelector("button")).toBeNull();

  const pending = { ...completed, report: { state: "pending" as const }, output: "A report" };
  store.runs = [pending];
  render(false);
  expect(feedback()?.textContent).toBe("Latest: CompletedA reportReport pending");
  expect(feedback()?.querySelector("button")).toBeNull();

  store.runs = [{ ...pending, report: { state: "posted", threadId: "reports", messageId: "message-1" } }];
  store.bots = [{ id: morning.botId, name: "Bot", threadId: "main" }, { id: "other", name: "Other", threadId: "reports" }];
  render(false);
  expect(feedback()?.querySelector("button")).toBeNull();

  store.bots = [{ ...store.bots[0]!, tasks: [{ threadId: "reports" }] }];
  render(false);
  expect(feedback()?.querySelector("button")?.textContent).toBe("Show report");
  click("[data-routine-run-feedback] button");
  expect(store.dispatch.mock.calls.map(([action]) => action)).toEqual([
    { type: "switchTask", botId: morning.botId, threadId: "reports" },
    { type: "revealThread", threadId: "reports" },
    { type: "toggleSettings", open: false },
    { type: "focusMessage", threadId: "reports", messageId: "message-1" },
  ]);
});

it("keeps deletion behind confirmation and uses the row's ID", () => {
  render();
  click("[data-panel-routine-title]");
  click(action("delete"));
  expect(document.activeElement).toBe(element('[role=alertdialog] button'));
  click('[role=alertdialog] button');
  expect(store.dispatch).not.toHaveBeenCalled();
  click(action("delete"));
  click('[role=alertdialog] button:last-of-type');
  expect(store.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "deleteRoutine", routineId: morning.id }));
  const attempt = store.dispatch.mock.calls[0]![0];
  act(() => { attempt.onError(new Error("Only the owner can change this routine")); attempt.onSettled(); });
  expect(element("[role=alert]")!.textContent).toBe("Only the owner can change this routine");
  expect(element("[data-panel-routine]")!.dataset.panelRoutine).toBe(morning.id);
  expect(element("[role=switch]")!.getAttribute("aria-checked")).toBe("true");
});

it("shows a refused pause beside its target and leaves its namesake alone", () => {
  const other = { ...morning, id: "other" };
  act(() => root.render(createElement("div", null, ...[morning, other].map(routine =>
    createElement(RoutineRow, { key: routine.id, routine, onEditInChat: edit })))));
  click('[data-panel-routine="other"] [role=switch]');
  const attempt = store.dispatch.mock.calls[0]![0];
  expect(attempt).toMatchObject({ type: "updateRoutine", routineId: "other", patch: { enabled: false } });
  act(() => { attempt.onError(new Error("Only people who can edit this Bot can change this.")); attempt.onSettled(); });
  expect(element('[data-panel-routine="other"] [role=alert]')!.textContent).toContain("Only people who can edit");
  expect(element('[data-panel-routine="task-b"] [role=alert]')).toBeNull();
  expect([...document.querySelectorAll('[role=switch]')].map(button => button.getAttribute("aria-checked"))).toEqual(["true", "true"]);
});
