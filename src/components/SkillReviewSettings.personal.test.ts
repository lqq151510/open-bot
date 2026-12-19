// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SkillReviewSettings } from "./SkillReviewSettings";

const fixture = vi.hoisted(() => ({
  state: { bots: [], instances: [], config: { features: { skillAuthoring: true, skillReview: false, skillReviewConfirm: false }, team: undefined as { id: string } | undefined } },
  api: vi.fn(),
  dispatch: vi.fn(),
}));
vi.mock("@/state/store", () => ({ useStore: () => fixture, api: fixture.api }));

it("enables personal learning with confirmation, preserves existing automatic mode and hides the choice on teams", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = () => act(async () => root.render(createElement(SkillReviewSettings)));
  const control = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  const confirm = () => control("Ask before saving learned skills");
  try {
    await render();
    expect(confirm()).toBeNull();
    await act(async () => control("Let bots learn skills automatically")!.click());
    expect(JSON.parse(fixture.api.mock.calls[0]![1].body)).toEqual({ features: { skillReview: true, skillReviewConfirm: true } });
    fixture.state.config.features.skillReview = true;
    await render();
    expect(confirm()?.getAttribute("aria-checked")).toBe("false");
    await act(async () => confirm()!.click());
    expect(JSON.parse(fixture.api.mock.calls[1]![1].body)).toEqual({ features: { skillReviewConfirm: true } });
    fixture.state.config.features.skillReviewConfirm = true;
    await render();
    expect(confirm()?.getAttribute("aria-checked")).toBe("true");
    fixture.state.config.team = { id: "team" };
    await render();
    expect(confirm()).toBeNull();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
