// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Routine, RoutineRun } from "@/lib/routines";
import { RoutineRow } from "./RoutineRow";

const store = vi.hoisted(() => ({ dispatch: vi.fn(), runs: [] as RoutineRun[] }));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: { routineRuns: store.runs }, dispatch: store.dispatch }) }));

const morning: Routine = {
  id: "task-b", botId: "bot-a", target: "bot", runOn: "maus", name: "Morning", prompt: "Gather the overnight updates.",
  schedule: { type: "daily", weekdays: [], time: "08:00" }, nextRunAt: null, durationMinutes: 10, enabled: true, createdAt: 1, updatedAt: 1,
};
let root: Root;
let host: HTMLDivElement;
const edit = vi.fn();
const element = (selector: string) => document.querySelector<HTMLButtonElement>(selector);
const click = (selector: string) => act(() => element(selector)!.click());
const action = (key: string) => `[data-routine-action="${key}"]`;
const render = (allowed = true) => act(() => root.render(createElement(RoutineRow, { routine: morning, onEditInChat: allowed ? edit : undefined })));
beforeEach(() => {
  store.dispatch.mockReset();
  store.runs = [];
  edit.mockClear();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

it("reads the instruction and time without mutating the routine, including in a read-only view", () => {
  render(false);
  click("[data-panel-routine-title]");
  const details = element("[data-panel-routine-details]")!;
  expect(details.textContent).toContain(morning.prompt);
  expect(details.textContent).toContain("8:00");
  expect(element("[role=switch], [aria-haspopup=menu], [data-routine-action]")).toBeNull();
  expect(store.dispatch).not.toHaveBeenCalled();
});

it("waits for the selected run, offers retry on failure and stages edits separately", () => {
  render();
  click("[data-panel-routine-title]");
  click(action("test"));
  const first = store.dispatch.mock.calls[0]![0];
  expect(first).toMatchObject({ type: "runRoutine", routineId: morning.id });
  expect(element(action("test"))!.disabled).toBe(true);
  click(action("test"));
  expect(store.dispatch).toHaveBeenCalledTimes(1);
  act(() => { first.onError(new Error("fixture offline")); first.onSettled(); });
  expect(element("[role=alert]")!.textContent).toBe("fixture offline");
  click(action("test"));
  const retry = store.dispatch.mock.calls[1]![0];
  store.runs = [{ id: "run-1", routineId: morning.id, status: "waiting" } as RoutineRun];
  act(() => { retry.onStarted(store.runs[0]); retry.onSettled(); });
  expect(store.dispatch).toHaveBeenCalledWith({ type: "routineRunsLoaded", runs: store.runs });
  expect(element(action("test"))!.disabled).toBe(true);
  store.runs = [{ ...store.runs[0]!, status: "completed" }];
  render();
  expect(element(action("test"))!.disabled).toBe(false);
  click(action("edit"));
  expect(edit).toHaveBeenCalledWith(morning);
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
