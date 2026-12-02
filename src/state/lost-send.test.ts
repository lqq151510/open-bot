import { createElement, type Dispatch } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { publishLiveFrame } from "@/lib/live-events";
import { StoreProvider, useStore, type Action } from "./store";

const SEND_ID = "send-0123456789abcdef";
const direct = {
  name: "direct",
  path: "/api/bots/bot/messages",
  action: { type: "send", botId: "bot", threadId: "thread", text: "say ok6", sendId: SEND_ID },
} as const;
const group = {
  name: "group",
  path: "/api/groups/room/messages",
  action: {
    type: "sendGroup", groupId: "room", threadId: "room-thread", text: "say ok6", sendId: SEND_ID,
    replyToId: "earlier-message", mode: "goal",
  },
} as const;
const message = { id: "m1", role: "user", kind: "text", text: "say ok6", at: 1, sendId: SEND_ID } as const;
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function mount(request: typeof fetch) {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", request);
  vi.stubGlobal("window", {});
  let dispatch!: Dispatch<Action>;
  function Capture() { dispatch = useStore().dispatch; return null; }
  renderToStaticMarkup(createElement(StoreProvider, null, createElement(Capture)));
  return dispatch;
}
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe.each([direct, group])("$name chat", ({ path, action }) => {
  it.each(["connection drop", 502, 503, 504] as const)("resends identical request after %s", async (failure) => {
    const bodies: string[] = [];
    const requests = vi.fn<typeof fetch>(async (posted, init) => {
      if (posted !== path) return response({});
      bodies.push(String(init?.body));
      if (bodies.length === 1) {
        if (failure === "connection drop") throw new TypeError("Failed to fetch");
        return response({ error: "Temporarily unavailable" }, failure);
      }
      return response({ threadId: action.threadId, message }, 202);
    });
    const onError = vi.fn();
    mount(requests)({ ...action, onError });
    await flush();
    expect(bodies).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(JSON.parse(bodies[1]!)).toMatchObject({ sendId: SEND_ID, text: action.text, threadId: action.threadId });
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([401, 409, 429])("gives the draft back when the server refuses the send with %s", async (status) => {
    const requests = vi.fn<typeof fetch>(async (posted) => posted === path ? response({ error: "no" }, status) : response({}));
    const onError = vi.fn();
    mount(requests)({ ...action, onError });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(requests.mock.calls.filter(([posted]) => posted === path)).toHaveLength(1);
    expect(onError).toHaveBeenCalledOnce();
  });
});

it("accepts a queued room receipt after a gateway error", async () => {
  const queued = { threadId: group.action.threadId, queued: true, queueId: "q1" };
  const posts = vi.fn()
    .mockImplementationOnce(() => response({ error: "Gateway timeout" }, 504))
    .mockImplementationOnce(() => response(queued, 202));
  const request: typeof fetch = async (path, init) => path === group.path ? posts(init?.body) : response({});
  const onError = vi.fn();
  mount(request)({ ...group.action, onError });
  await flush();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(posts).toHaveBeenCalledTimes(2);
  expect(posts.mock.calls[0]).toEqual(posts.mock.calls[1]);
  expect(JSON.parse(String(posts.mock.calls[0]?.[0]))).toMatchObject({ replyToId: group.action.replyToId, mode: "goal" });
  expect(onError).not.toHaveBeenCalled();
});

it("restores the draft only after both group retries are exhausted", async () => {
  const requests = vi.fn<typeof fetch>(async (path) => path === group.path ? response({ error: "Unavailable" }, 503) : response({}));
  const onError = vi.fn();
  mount(requests)({ ...group.action, onError });
  await flush();
  await vi.advanceTimersByTimeAsync(3_999);
  expect(requests.mock.calls.filter(([path]) => path === group.path)).toHaveLength(2);
  expect(onError).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(requests.mock.calls.filter(([path]) => path === group.path)).toHaveLength(3);
  expect(onError).toHaveBeenCalledOnce();
});

it("acknowledges a real-time receipt for the target thread even without its visible transcript", async () => {
  const requests = vi.fn<typeof fetch>(async (path) => {
    if (path === group.path) throw new TypeError("Failed to fetch");
    return response({});
  });
  const onError = vi.fn();
  mount(requests)({ ...group.action, onError });
  await flush();
  publishLiveFrame({ kind: "message", threadId: "another-thread", message });
  publishLiveFrame({ kind: "message", threadId: group.action.threadId, message: { ...message, sendId: "other-send" } });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(requests.mock.calls.filter(([path]) => path === group.path)).toHaveLength(2);
  publishLiveFrame({ kind: "message", threadId: group.action.threadId, message });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(requests.mock.calls.filter(([path]) => path === group.path)).toHaveLength(2);
  expect(onError).not.toHaveBeenCalled();
});

it("does not replay an aborted request or fall through to a different room thread", async () => {
  const requests = vi.fn<typeof fetch>(async (path) => {
    if (path === direct.path) throw new DOMException("Aborted", "AbortError");
    if (path === group.path) throw new TypeError("Failed to fetch");
    return response({});
  });
  const send = mount(requests);
  const onError = vi.fn();
  send({ ...direct.action, onError });
  send({ ...group.action, threadId: undefined, onError });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(requests.mock.calls.map(([path]) => path).sort()).toEqual([direct.path, group.path]);
  expect(onError).toHaveBeenCalledTimes(2);
});
