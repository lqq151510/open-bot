// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AUTOMATIC_REVIEW_SOURCE } from "../../../shared/learn-request";
import { BotLearning } from "./BotLearning";

const fixture = vi.hoisted(() => ({
  state: { config: { features: { skillReview: true, skillReviewSteps: 10 }, team: undefined as string | undefined } },
  dispatch: vi.fn(),
}));
vi.mock("@/state/store", () => ({ useStore: () => fixture }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));

it("shows only automatic private skills, validates overrides and targets the selected bot", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const skill = {
    usage: { completed: 2, incomplete: 1, implicit: 1, lastUsedAt: 1700000000000 },
    quality: { trigger: true, procedure: true, verification: false, safeToSave: true },
    name: "weekly", enabled: true, description: "Summarize notes", source: AUTOMATIC_REVIEW_SOURCE, importedAt: "2026-12-01" };
  const props = {
    bot: { id: "alpha" },
    listing: {
      skills: [skill, { ...skill, name: "shared", origin: "library" }, { ...skill, source: "learn:conversation", name: "manual" }],
      staged: [{ id: "1", name: "planning", gist: "plan", source: AUTOMATIC_REVIEW_SOURCE }],
    },
    onManage: vi.fn(),
  } as unknown as ComponentProps<typeof BotLearning>;
  const render = () => act(async () => root.render(createElement(BotLearning, props)));
  try {
    await render();
    expect(host.querySelector("details")?.textContent).toContain("weekly");
    expect(host.textContent).toContain("planning");
    expect(host.textContent).toContain("⚠ Verification step");
    expect(host.textContent).toContain("Explicit commands: 2 · Implicit reads: 1 · 2 turns completed, 1 incomplete");
    expect(host.textContent).toContain("Last invoked");
    expect(host.textContent).not.toMatch(/shared|manual/);
    const select = host.querySelector("select")!;
    await act(async () => {
      select.value = "confirm";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const input = host.querySelector("input")!;
    const change = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await change("2");
    expect(host.querySelector('[role="alert"]')).toBeTruthy();
    await change("5");
    await act(async () => Array.from(host.querySelectorAll("button")).find(b => b.textContent === "Save")!.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "updateBot", botId: "alpha", patch: { skillLearning: { mode: "confirm", steps: 5 } } });
    fixture.state.config.team = "team";
    await render();
    expect(host.textContent).toBe("");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
