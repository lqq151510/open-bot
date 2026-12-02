// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { LocalCalendarBridge, LocalWeatherResult } from "../../shared/local-briefing";
import { LocalBriefingDialog } from "./LocalBriefingDialog";

it("opens a structured rain forecast on the existing weather action and keeps prose as prose", async () => {
  const ready: LocalWeatherResult = {
    status: "ready", text: "Zhengzhou", forecast: {
      place: "Zhengzhou", timeZone: "Asia/Shanghai", unit: "mm",
      daily: [{ date: "2026-12-02", rainfall: 4.1 }, { date: "2026-12-03", rainfall: 0 }],
      hourly: [
        { at: Date.UTC(2026, 11, 2, 1), date: "2026-12-02", chance: 60 },
        { at: Date.UTC(2026, 11, 3, 1), date: "2026-12-03", chance: null },
      ],
    },
  };
  const weather = vi.fn<LocalCalendarBridge["weather"]>().mockResolvedValueOnce(ready).mockResolvedValueOnce({ status: "ready", text: "Rain possible tomorrow." });
  const unavailable = async () => ({ status: "unavailable" as const });
  const bridge: LocalCalendarBridge = { weather, list: unavailable, request: unavailable, preview: unavailable, status: unavailable, openShortcuts: async () => {} };
  const onAdd = vi.fn();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const button = (label: string) => Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.trim() === label)!;
  try {
    await act(async () => root.render(createElement(LocalBriefingDialog, { bridge, onAdd, onClose: () => {} })));
    expect(weather).not.toHaveBeenCalled();
    await act(async () => button("Get weather").click());
    const days = document.querySelector('ul[aria-label="Daily rainfall"]')!;
    expect(days.children).toHaveLength(2);
    expect(days.children[0]?.textContent).toContain("4.1 mm");
    expect(document.querySelector("figure")?.textContent).toContain("60%");
    await act(async () => days.querySelectorAll("button")[1]!.click());
    expect(document.querySelector("figure")).toBeNull();
    expect(document.querySelector("dialog")?.textContent).toContain("No hourly precipitation forecast for this day.");
    await act(async () => button("Add to draft").click());
    expect(onAdd).toHaveBeenCalledWith(expect.stringContaining("4.1 mm"));
    expect(onAdd.mock.calls[0]?.[0]).toContain("60%");
    await act(async () => button("Get weather").click());
    expect(document.querySelector("figure")).toBeNull();
    expect(document.querySelector("dialog")?.textContent).toContain("Rain possible tomorrow.");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
