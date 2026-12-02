// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const listing = [{ name: "notes", command: "npx", args: [], envKeys: [], enabled: true }];
const api = vi.hoisted(() => vi.fn());
vi.mock("@/state/store", () => ({
  api,
  useStore: () => ({ state: { config: null }, dispatch: vi.fn() }),
}));
import { publishLiveFrame } from "@/lib/live-events";
import { McpServersPanel } from "./McpServersPanel";

let root: Root;
let host: HTMLElement;
const button = (label: RegExp) => [...host.querySelectorAll("button")].find((candidate) => label.test(candidate.getAttribute("aria-label") ?? ""))!;
const testButton = () => [...host.querySelectorAll<HTMLButtonElement>("[data-mcp-row] button")].find((each) => each.textContent?.trim() === "Test")!;
const flush = () => act(async () => { await Promise.resolve(); });

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  api.mockReset();
  api.mockImplementation(async () => ({ servers: listing }));
  vi.stubGlobal("confirm", () => true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(McpServersPanel)); });
  await flush();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("lists the servers again, without disabling anything, when one is added, changed or removed elsewhere", async () => {
  expect(api).toHaveBeenCalledTimes(1);
  publishLiveFrame({ kind: "sections", sections: [] });
  expect(api).toHaveBeenCalledTimes(1);
  let answer!: (value: unknown) => void;
  api.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
  publishLiveFrame({ kind: "mcp.changed" });
  expect(api).toHaveBeenCalledTimes(2);
  expect(api).toHaveBeenLastCalledWith("/api/mcp/servers");
  await flush();
  expect(button(/edit.*notes/i).disabled).toBe(false);
  await act(async () => { answer({ servers: [{ ...listing[0], name: "docs" }] }); });
  expect(host.textContent).toContain("docs");
  expect(button(/edit.*docs/i).disabled).toBe(false);
});

it("leaves a panel's own step alone when a change arrives in the middle of it", async () => {
  let finish!: (value: unknown) => void;
  api.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await act(async () => { button(/remove.*notes/i).click(); });
  expect(api).toHaveBeenCalledTimes(2);
  expect(button(/edit.*notes/i).disabled).toBe(true);
  publishLiveFrame({ kind: "mcp.changed" });
  await flush();
  expect(api).toHaveBeenCalledTimes(2);
  expect(button(/edit.*notes/i).disabled).toBe(true);
  api.mockResolvedValueOnce({ servers: [] });
  await act(async () => { finish({ servers: [] }); });
  expect(host.textContent).not.toContain("notes");
});

it("shows the latest local startup cause above the command after an in-flight switch, and clears it on recovery", async () => {
  const server = { ...listing[0], enabled: false };
  api.mockResolvedValueOnce({ servers: [server] });
  await act(async () => { publishLiveFrame({ kind: "mcp.changed" }); });
  let finish!: (value: unknown) => void;
  api.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await act(async () => { host.querySelector<HTMLElement>('[data-mcp-row] [role="switch"]')!.click(); });
  const priorCalls = api.mock.calls.length;
  publishLiveFrame({ kind: "mcp.changed" });
  publishLiveFrame({ kind: "mcp.changed" });
  await flush();
  expect(api).toHaveBeenCalledTimes(priorCalls);
  const failed = { ...server, enabled: true, offFor: ["sherlock"], startupIssue: "command-not-found" };
  api.mockResolvedValueOnce({ servers: [failed] });
  await act(async () => { finish({ servers: [{ ...server, enabled: true }] }); });
  expect(api).toHaveBeenCalledTimes(priorCalls + 1);
  expect(api).toHaveBeenLastCalledWith("/api/mcp/servers");
  const row = host.querySelector("[data-mcp-row]")!;
  const hint = row.querySelector("[data-mcp-startup-issue]")!.textContent!;
  expect(hint).toContain("Check the executable path");
  expect(row.textContent!.indexOf(hint)).toBeLessThan(row.textContent!.indexOf("npx"));
  expect(row.querySelector("[data-mcp-off-for]")?.textContent).toContain("sherlock");
  await act(async () => { publishLiveFrame({ kind: "mcp.changed" }); });
  expect(row.querySelector("[data-mcp-startup-issue]")).toBeNull();
  expect(row.querySelector("[data-mcp-off-for]")).toBeNull();
});

it("explains a local test failure once, keeps retry available and never shows raw diagnostic text", async () => {
  const failed = { ok: false, error: "private child output", reason: "timeout", startupIssue: "timeout" };
  api.mockResolvedValueOnce(failed);
  await act(async () => { testButton().click(); });
  const row = host.querySelector("[data-mcp-row]")!;
  const hint = "The command didn't respond in time.";
  expect(row.querySelector('[role="status"]')?.textContent).toContain(hint);
  expect(row.textContent!.indexOf(hint)).toBeLessThan(row.textContent!.indexOf("npx"));
  api.mockResolvedValueOnce({ servers: [{ ...listing[0], startupIssue: "timeout", offFor: ["sherlock"] }] });
  await act(async () => { publishLiveFrame({ kind: "mcp.changed" }); });
  expect(row.querySelector("[data-mcp-startup-issue]")?.textContent).toContain(hint);
  expect(host.textContent!.split(hint)).toHaveLength(2);
  expect(host.textContent).toContain("Try again");
  expect(host.textContent).not.toContain(failed.error);
  await act(async () => { publishLiveFrame({ kind: "mcp.changed" }); });
  expect(host.textContent).not.toContain(hint);
  expect(host.textContent).not.toContain("Try again");
});

it("clears a matching manual failure on live recovery but keeps a different manual result", async () => {
  const listed = { ...listing[0], startupIssue: "timeout", offFor: ["sherlock"] };
  for (const issue of ["timeout", "exited"]) {
    api.mockResolvedValueOnce({ servers: [listed] });
    await act(async () => { publishLiveFrame({ kind: "mcp.changed" }); });
    api.mockResolvedValueOnce({ ok: false, startupIssue: issue });
    await act(async () => { testButton().click(); });
    await act(async () => { publishLiveFrame({ kind: "mcp.changed" }); });
    expect(host.querySelector("[data-mcp-startup-issue]")).toBeNull();
    expect(host.textContent).not.toContain("The command didn't respond in time.");
    const status = host.querySelector('[role="status"]');
    if (issue === "timeout") expect(status).toBeNull();
    else expect(status?.textContent).toContain("The command stopped before it listed its tools.");
  }
});

it("shows no test result before a connector named constructor has been tested", async () => {
  api.mockResolvedValueOnce({ servers: [{ ...listing[0], name: "constructor" }] });
  await act(async () => { publishLiveFrame({ kind: "mcp.changed" }); });
  expect(button(/edit.*constructor/i)).toBeDefined();
  expect(host.querySelector('[role="status"]')).toBeNull();
});

it("ignores a delayed failing health response after a newer response shows recovery", async () => {
  let stale!: (value: unknown) => void;
  api.mockImplementationOnce(() => new Promise((resolve) => { stale = resolve; }));
  publishLiveFrame({ kind: "mcp.changed" });
  await act(async () => { publishLiveFrame({ kind: "mcp.changed" }); });
  await act(async () => { stale({ servers: [{ ...listing[0], startupIssue: "timeout", offFor: ["sherlock"] }] }); });
  expect(host.querySelector("[data-mcp-startup-issue]")).toBeNull();
  expect(host.querySelector("[data-mcp-off-for]")).toBeNull();
});

it("retries a health refresh interrupted by the start of a manual test", async () => {
  let finishRead!: (value: unknown) => void;
  api.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
  publishLiveFrame({ kind: "mcp.changed" });
  let finishTest!: (value: unknown) => void;
  api.mockImplementationOnce(() => new Promise((resolve) => { finishTest = resolve; }));
  await act(async () => { testButton().click(); });
  await act(async () => { finishRead({ servers: listing }); });
  expect(api).toHaveBeenCalledTimes(3);
  api.mockResolvedValueOnce({ servers: [{ ...listing[0], startupIssue: "exited" }] });
  await act(async () => { finishTest({ ok: true, tools: [] }); });
  expect(api).toHaveBeenCalledTimes(4);
  expect(host.querySelector("[data-mcp-startup-issue]")?.textContent).toContain("The command stopped");
  expect(host.textContent).toContain("Connected, but it offers no tools yet.");
});
