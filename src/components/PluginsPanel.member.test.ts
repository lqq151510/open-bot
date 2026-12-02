// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@/state/store";
import { takeConnectRequest } from "@/lib/connect-link";
import { ConnectAppsUnavailable } from "./ConnectAppsUnavailable";
import { lazyScreen } from "./lazy-screens";

const refused = Object.assign(new Error("forbidden: this session lacks the admin scope"), { status: 403 });
vi.mock("@/state/store", () => ({
  api: vi.fn(() => Promise.reject(refused)),
  useStore: () => ({ state: { pluginsSurface: "apps", bots: [], instances: [] }, dispatch: vi.fn() }),
}));
vi.mock("./McpServersPanel", () => ({ McpServersPanel: () => null }));
vi.mock("./XCard", () => ({ X_CARD_SEARCH: "x", XCard: () => null }));

const { PluginsPanel } = await import("./PluginsPanel");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

it("tells a session without the admin scope why, and stops loading, instead of blaming this Mac's credential store", async () => {
  await act(async () => root.render(createElement(PluginsPanel)));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const text = host.textContent ?? "";
  expect(text).toContain("Only an admin of this installation can connect apps here.");
  expect(text).not.toContain("credential store");
  expect(text).not.toContain("Loading catalog");
  expect(text).not.toContain("lacks the admin scope");
});

it("keeps the Apps dialog open and retries the failed catalog request in place", async () => {
  let attempts = 0;
  vi.mocked(api).mockImplementation(async (url) => {
    if (url === "/api/connectors/catalog") {
      if (++attempts === 1) throw new Error("offline");
      return { cards: [{ slug: "fixture-app", label: "Fixture Calendar", blurb: "", categories: ["Productivity"] }], configured: true };
    }
    return { services: {}, servers: [] };
  });
  try {
    await act(async () => { root.render(createElement(PluginsPanel)); });
    const dialog = host.querySelector('[role="dialog"]')!;
    const heading = dialog.querySelector("#plugins-title");
    expect(heading?.textContent).toBe("Apps");
    const alert = [...dialog.querySelectorAll('[role="alert"]')].find((node) => node.textContent?.includes("app catalog"))!;
    const retry = alert.querySelector("button")!;
    expect(retry.textContent).toBe("Try again");
    await act(async () => { retry.click(); });
    expect(attempts).toBe(2);
    expect(dialog.querySelector("#plugins-title")).toBe(heading);
    expect(dialog.textContent).toContain("Fixture Calendar");
    expect(dialog.textContent).not.toContain("Couldn’t load the app catalog");
  } finally {
    vi.mocked(api).mockRejectedValue(refused);
  }
});

it("recovers a failed Apps screen import through the same window's Apps link", async () => {
  const before = window.location.href;
  const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    window.history.replaceState({}, "", "/?lang=zh#room");
    const Screen = lazyScreen("PluginsPanel", async () => { throw new Error("chunk offline"); }, ConnectAppsUnavailable);
    await act(async () => { root.render(createElement(Screen)); });
    const dialog = document.querySelector('[role="alertdialog"]')!;
    expect(dialog.querySelector("h2")?.textContent).toBe("Apps");
    const retry = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Try again")!;
    expect(reload).not.toHaveBeenCalled();
    await act(async () => { retry.click(); });
    expect(reload).toHaveBeenCalledOnce();
    expect(takeConnectRequest(window.location.href)).toEqual({ surface: "apps", rest: "/?lang=zh#room" });
  } finally {
    window.history.replaceState({}, "", before);
    reload.mockRestore();
    warn.mockRestore();
  }
});
