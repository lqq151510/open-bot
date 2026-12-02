// @vitest-environment happy-dom
// The Simple composer's + menu picks the call mode away from the call button; the button starts the call exactly as
// its own call-mode menu would.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), liveCall: null as AppState["liveCall"] }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    useStore: () => ({
      state: {
        ...original.initialState,
        config: {
          tts: { configured: true, ready: true, voice: "v" },
          live: { configured: true, voice: "marin", readTypedReplies: true, idleMinutes: 5 },
        } as AppState["config"],
        liveCall: fixture.liveCall,
      },
      dispatch: fixture.dispatch,
    }),
  };
});
vi.mock("./DesktopCapabilities", () => ({
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: true, engine: "apple-speech", onDevice: true } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { CallOverlay, CallTargetButton } = await import("./CallView");
const { requestCallStart } = await import("@/lib/call-start-request");
const { speaker } = await import("@/lib/tts");
const { callMode, setCallMode } = await import("@/lib/call-mode");
const { currentCall, endCall, startCall } = await import("@/lib/call");
const { configureLiveMedia, liveMedia, resetLiveMedia } = await import("@/lib/live-call-media");

let root: Root;
let container: HTMLDivElement;
const onStart = vi.fn();
const render = () => flushSync(() => root.render(createElement(CallTargetButton, {
  targetId: "atlas", targetName: "Atlas", threadId: "thread-atlas", voices: ["v"],
  requireExplicitVoices: false, liveCapable: true, placement: "composer", fill: "#8057C8", onStart,
})));

beforeEach(() => {
  fixture.liveCall = null;
  window.ogb = { speechStart: vi.fn(), speechStop: vi.fn(async () => {}) } as unknown as NonNullable<Window["ogb"]>;
  configureLiveMedia({ getUserMedia: () => new Promise<MediaStream>(() => {}) });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  render();
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  setCallMode("turns");
  resetLiveMedia();
  endCall();
  onStart.mockClear();
  fixture.dispatch.mockClear();
  vi.restoreAllMocks();
  delete window.ogb;
});

describe("a call started from the composer's + menu", () => {
  it("takes turns with this bot, and remembers the mode", () => {
    setCallMode("live");
    flushSync(() => requestCallStart("atlas", "turns"));
    expect(currentCall()).toBe("atlas");
    expect(liveMedia().phase).toBe("idle");
    expect(onStart).toHaveBeenCalledWith("turns");
    expect(callMode()).toBe("turns");
  });

  it("goes Live through the Live media", () => {
    flushSync(() => requestCallStart("atlas", "live"));
    expect(liveMedia()).toMatchObject({ phase: "starting", botId: "atlas", threadId: "thread-atlas" });
    expect(onStart).toHaveBeenCalledWith("live");
    expect(callMode()).toBe("live");
  });

  it("is ignored for another bot, and while this one is already on a call", () => {
    flushSync(() => requestCallStart("juniper", "turns"));
    expect(currentCall()).toBeNull();
    flushSync(() => startCall("atlas"));
    flushSync(() => requestCallStart("atlas", "live"));
    expect(liveMedia().phase).toBe("idle");
    expect(onStart).not.toHaveBeenCalled();
  });

  it("starts nothing while Live is the mode and its line is held on another device, where the button hides", () => {
    setCallMode("live");
    fixture.liveCall = { callId: "phone-call", botId: "atlas", threadId: "thread-atlas", client: "ios", voice: "marin", startedAt: 1, status: "live" };
    render();
    expect(container.querySelector("[data-call-button]")).toBeNull();
    for (const mode of ["turns", "live"] as const) flushSync(() => requestCallStart("atlas", mode));
    expect(currentCall()).toBeNull();
    expect(liveMedia().phase).toBe("idle");
    expect(onStart).not.toHaveBeenCalled();
    expect(callMode()).toBe("live");
  });
});


describe("local take-turns dictation", () => {
  it("keeps partial speech on screen, sends the final request through normal chat and only voices a confirmation for a written reply", async () => {
    const bot: Bot = { id: "atlas", threadId: "thread-atlas", name: "Atlas", title: "", description: "", color: "blue",
      notifications: true, unread: false, messages: [], voice: "v", modelSelection: { instanceId: "fixture", model: "fixture" } };
    let hear!: (line: { text: string; partial: boolean }) => void;
    const liveRequest = vi.fn();
    configureLiveMedia({ request: liveRequest });
    window.ogb = { ...window.ogb!, speechStart: vi.fn(async () => {}), onSpeechTranscript: (listen) => { hear = listen; return () => {}; }, onSpeechEnd: () => () => {} };
    const spoken = vi.spyOn(speaker, "speak").mockResolvedValue();
    flushSync(() => { startCall(bot.id); root.render(createElement(CallOverlay, { bot })); });
    flushSync(() => hear({ text: "an unfinished word", partial: true }));
    expect(container.textContent).toContain("an unfinished word");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    const text = "Leave the code in the chat";
    flushSync(() => hear({ text, partial: false }));
    expect(fixture.dispatch.mock.calls).toEqual([[{ type: "send", botId: bot.id, threadId: bot.threadId, text }]]);
    const answer: Bot = { ...bot, messages: [
      { id: "request", role: "user", kind: "text", at: 1, text },
      { id: "answer", role: "bot", kind: "text", at: 2, text: "const answer = 42;", requestMessageId: "request" },
    ] };
    flushSync(() => root.render(createElement(CallOverlay, { bot: answer })));
    expect(spoken).toHaveBeenCalledWith("My reply is in the chat.", expect.anything());
    expect(spoken.mock.calls.flat().join(" ")).not.toContain("const answer");
    expect(liveRequest).not.toHaveBeenCalled();
  });
});
