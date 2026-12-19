// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SkillHistory } from "./SkillHistory";

const { api, dispatch } = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/state/store", () => ({ api, useStore: () => ({ state: { bots: [{ id: "reporter", threadId: "first", tasks: [{ threadId: "second" }] }], groups: [] }, dispatch }) }));

it("compares reviewed files, restores the selected revision once and refreshes the listing", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const refresh = vi.fn(async () => {});
  const version = (revision: string) => ({
    usage: { completed: revision === "three" ? 3 : 1, incomplete: 1 },
    revision, gist: revision, importedAt: "2026-12-14T01:00:00Z",
    files: [{ path: "SKILL.md", content: "Procedure\n" + revision }],
  });
  api.mockResolvedValueOnce({ current: version("three"), previous: [version("two"), version("one")] })
    .mockResolvedValueOnce({ current: version("restored"), previous: [version("three")] });
  try {
    await act(async () => root.render(createElement(SkillHistory, { botId: "reporter", name: "weekly", refresh })));
    await act(async () => {
      host.querySelector("details")!.open = true;
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(host.querySelector("pre")?.textContent).toContain("− three");
    expect(host.querySelector("[data-version-performance]")?.textContent).toContain("+25 percentage points");
    const select = host.querySelector("select")!;
    await act(async () => {
      select.value = "one";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.querySelector("pre")?.textContent).toContain("+ one");
    const restore = host.querySelector<HTMLButtonElement>("[data-restore-skill]")!;
    await act(async () => { restore.click(); restore.click(); });
    expect(api).toHaveBeenCalledTimes(2);
    expect(api.mock.calls[1]).toEqual(["/api/bots/reporter/skills/weekly/history", {
      method: "POST", body: JSON.stringify({ expected: "three", target: "one" }),
    }]);
    expect(refresh).toHaveBeenCalledOnce();
    api.mockResolvedValueOnce({ threadId: "second", messageId: "card" });
    await act(async () => host.querySelector("button")!.click());
    expect(api).toHaveBeenLastCalledWith("/api/bots/reporter/skills/weekly/origin?revision=restored");
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "reporter", threadId: "second" });
    expect(dispatch).toHaveBeenCalledWith({ type: "focusMessage", threadId: "second", messageId: "card" });
    expect(host.querySelector("pre")?.textContent).toContain("+ three");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
