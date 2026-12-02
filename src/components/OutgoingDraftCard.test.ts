// @vitest-environment happy-dom
import { createElement, Fragment } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OutgoingDraft, OutgoingDraftContent } from "../../shared/outgoing-draft";
import { GmailDraftReceipt } from "./GmailDraftReceipt";
import { OutgoingDraftCard } from "./OutgoingDraftCard";

const email: OutgoingDraftContent = { app: "gmail", to: ["first@example.test"], cc: ["cc@example.test"], subject: "Meeting", body: "**plain**\n<img src=x>" };
const draft: OutgoingDraft = { botId: "atlas", revision: 1, status: "draft", content: email };
const preference = "/api/bots/atlas/draft-review?threadId=private";
const actions = "/api/threads/private/outgoing-drafts/mail";
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const row = (outgoingDraft: OutgoingDraft) => ({ id: "mail", outgoingDraft });
const prefs = (required = true) => json({ draftsRequired: required });
const fetchMock = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
let root: Root, host: HTMLElement;
const secret = (path: string) => { throw new Error("Unexpected request " + path); };
const props = { botId: "atlas", threadId: "private", messageId: "mail" };
const render = (d = draft, options: Partial<typeof props & { readOnly: boolean }> = {}) =>
  flushSync(() => root.render(createElement(OutgoingDraftCard, { draft: d, ...props, ...options })));
const button = (label: string, scope: ParentNode = host) => [...scope.querySelectorAll("button")].find((b) => b.textContent?.trim() === label || b.getAttribute("aria-label") === label);
const click = (b?: HTMLElement | null) => { expect(b).toBeTruthy(); flushSync(() => b!.click()); };
const ready = (label = "Send") => vi.waitFor(() => expect(button(label)).toBeTruthy());
const status = () => host.querySelector("[data-outgoing-draft]")?.getAttribute("data-outgoing-draft");
const actionCalls = () => fetchMock.mock.calls.filter(([url]) => url === actions).map(([, init]) => JSON.parse(String(init?.body)));
const menu = (scope = host) => {
  const trigger = button("Draft settings for this bot", scope)!;
  click(trigger);
  return document.getElementById(trigger.getAttribute("aria-controls")!)?.querySelector<HTMLElement>('[data-menu-key="draft-review"]');
};

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

it("saves the edited plaintext and recipients, then claims the reviewed version once until the send result arrives", async () => {
  let edited: OutgoingDraft = draft;
  let acknowledge!: (response: Response) => void;
  const dispatch = new Promise<Response>((resolve) => { acknowledge = resolve; });
  fetchMock.mockImplementation(async (url, init) => {
    if (url === preference) return prefs();
    if (url !== actions) return secret(url);
    const request = JSON.parse(String(init?.body));
    if (request.action === "send") return dispatch;
    edited = { ...draft, revision: 2, content: request.content };
    return json({ message: row(edited) });
  });
  render();
  await ready();
  expect(host.textContent).toContain(email.body);
  expect(host.querySelector("img")).toBeNull();
  click(button("Edit"));
  const field = (name: string) => host.querySelector<HTMLTextAreaElement>('[name="' + name + '"]')!;
  field("to").value = "second@example.test\nthird@example.test";
  field("cc").value = "updated-cc@example.test,another-cc@example.test";
  field("subject").value = "Revised meeting";
  field("body").value = "New plain\nbody";
  click(button("Save"));
  await ready();
  const saved = { app: "gmail", to: ["second@example.test", "third@example.test"], cc: ["updated-cc@example.test", "another-cc@example.test"], subject: "Revised meeting", body: "New plain\nbody" };
  expect(actionCalls()).toEqual([{ action: "edit", revision: 1, content: saved }]);
  expect(host.textContent).toContain(saved.body);
  const send = button("Send")!;
  flushSync(() => { send.click(); send.click(); });
  expect(actionCalls().slice(1)).toEqual([{ action: "send", revision: 2 }]);
  acknowledge(json({ message: row({ ...edited, revision: 3, status: "sending" }) }, 202));
  await vi.waitFor(() => expect(status()).toBe("sending"));
  expect(button("Send")).toBeUndefined();
  expect(host.textContent).toContain("Send requested");
  render({ ...edited, revision: 4, status: "sent" });
  expect(status()).toBe("sent");
  expect(button("Discard")).toBeUndefined();
  expect(button("Draft settings for this bot")).toBeTruthy();
});

it("keeps a failed bot setting retryable and shares successful off/on changes with a settled card", async () => {
  let writes = 0, required = true;
  fetchMock.mockImplementation(async (url, init) => {
    if (url !== preference) return secret(url);
    if (init?.method === "PUT") {
      if (++writes === 1) return json({ error: "fixture unavailable" }, 503);
      required = JSON.parse(String(init.body)).draftsRequired;
    }
    return prefs(required);
  });
  flushSync(() => root.render(createElement(Fragment, {}, createElement(OutgoingDraftCard, { draft, ...props }), createElement(OutgoingDraftCard, { draft: { ...draft, status: "discarded" }, ...props, messageId: "older" }))));
  await ready();
  const cards = host.querySelectorAll<HTMLElement>("section");
  expect(fetchMock.mock.calls.filter(([, init]) => !init?.method)).toHaveLength(1);
  const send = button("Send", cards[0])!;
  expect(send.nextElementSibling?.querySelector("button") ?? send.nextElementSibling).toBe(button("Draft settings for this bot", cards[0]));
  click(menu(cards[0]!));
  await ready("Retry");
  expect(host.textContent).toContain("Couldn’t save");
  click(button("Retry"));
  await vi.waitFor(() => expect(required).toBe(false));
  await vi.waitFor(() => expect(button("Retry")).toBeUndefined());
  const enable = menu(cards[1]!);
  await vi.waitFor(() => expect(enable?.textContent).toBe("Turn on draft review for this bot"));
  click(enable);
  await vi.waitFor(() => expect(required).toBe(true));
  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
});

it("edits and discards Slack without a delivery action", async () => {
  const slack: OutgoingDraft = { ...draft, content: { app: "slack", channel: "C00000001", body: "Initial" } };
  let current = slack;
  fetchMock.mockImplementation(async (url, init) => {
    if (url === preference) return prefs();
    if (url !== actions) return secret(url);
    const req = JSON.parse(String(init?.body));
    current = { ...current, revision: current.revision + 1, content: req.content ?? current.content, status: req.action === "discard" ? "discarded" : "draft" };
    return json({ message: row(current) });
  });
  render(slack);
  await ready();
  click(button("Edit"));
  host.querySelector<HTMLInputElement>('[name="channel"]')!.value = "C00000002";
  host.querySelector<HTMLTextAreaElement>('[name="body"]')!.value = "Edited Slack message";
  click(button("Save"));
  await ready();
  expect(host.textContent).toContain("C00000002");
  click(button("Discard"));
  await vi.waitFor(() => expect(status()).toBe("discarded"));
  expect(actionCalls()).toEqual([{ action: "edit", revision: 1, content: { app: "slack", channel: "C00000002", body: "Edited Slack message" } }, { action: "discard", revision: 2 }]);
});

it("keeps unavailable, foreign and room drafts read-only", async () => {
  fetchMock.mockResolvedValue(json({ error: "missing" }, 404));
  render(draft, { readOnly: true });
  render(draft, { botId: "foreign" });
  expect(fetchMock).not.toHaveBeenCalled();
  render();
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  expect(host.textContent).toContain(email.body);
  expect(host.querySelector("button")).toBeNull();
});

it("reconciles ambiguous delivery, locks on an unreachable record and never resends after an uncertain outcome", async () => {
  let reads = 0;
  fetchMock.mockImplementation(async (url) => {
    if (url === preference) return prefs();
    if (url === actions) throw new TypeError("offline");
    if (url === "/api/threads/private/messages?around=mail&limit=1") {
      if (++reads === 1) return json({}, 503);
      return json({ messages: [row({ ...draft, revision: 3, status: "uncertain" })] });
    }
    return secret(url);
  });
  render();
  await ready();
  click(button("Send"));
  await ready("Load latest version");
  expect(button("Send")!.disabled).toBe(true);
  click(button("Load latest version"));
  await vi.waitFor(() => expect(status()).toBe("uncertain"));
  expect(button("Send")).toBeUndefined();
  expect(actionCalls()).toEqual([{ action: "send", revision: 1 }]);
});

it("preserves unsaved edits on a revision conflict until the person opens the latest version", async () => {
  fetchMock.mockImplementation(async (url) => url === preference ? prefs() : json({ error: "changed", message: row({ ...draft, revision: 2, content: { ...email, subject: "Changed elsewhere" } }) }, 409));
  render();
  await ready();
  click(button("Edit"));
  const subject = () => host.querySelector<HTMLInputElement>('[name="subject"]')!;
  subject().value = "My unsaved change";
  click(button("Save"));
  await ready("Load latest version");
  expect(subject().value).toBe("My unsaved change");
  expect(button("Save")).toBeUndefined();
  click(button("Load latest version"));
  expect(subject().value).toBe("Changed elsewhere");
  expect(button("Save")).toBeTruthy();
});

it("offers a retry on a failed permission read and only shows actions after the owner check succeeds", async () => {
  let reads = 0;
  fetchMock.mockImplementation(async (url) => url === preference ? (++reads === 1 ? json({}, 503) : prefs()) : secret(url));
  render();
  await ready("Retry");
  expect(button("Edit")).toBeUndefined();
  expect(button("Draft settings for this bot")).toBeUndefined();
  click(button("Retry"));
  await ready("Edit");
  expect(reads).toBe(2);
});

it("keeps a fresher settled update when a slow send acknowledgement arrives", async () => {
  let acknowledge!: (response: Response) => void;
  const dispatch = new Promise<Response>((resolve) => { acknowledge = resolve; });
  fetchMock.mockImplementation(async (url) => url === preference ? prefs() : dispatch);
  render();
  await ready();
  click(button("Send"));
  render({ ...draft, revision: 3, status: "sent" });
  acknowledge(json({ message: row({ ...draft, revision: 2, status: "sending" }) }, 202));
  await vi.waitFor(() => expect(status()).toBe("sent"));
  expect(button("Send")).toBeUndefined();
  expect(actionCalls()).toHaveLength(1);
});

it("removes actions on an old draft refused by the server even when the current bot preference is readable", async () => {
  fetchMock.mockImplementation(async (url) => url === preference ? prefs() : json({ error: "No such outgoing draft." }, 404));
  render();
  await ready();
  click(button("Send"));
  await vi.waitFor(() => expect(button("Draft settings for this bot")).toBeUndefined());
  expect(button("Send")).toBeUndefined();
  expect(host.textContent).toContain(email.subject);
  expect(actionCalls()).toHaveLength(1);
});

it("opens the remote Gmail conversation through the desktop link handler without requesting a send", () => {
  const openExternal = vi.fn(async () => {});
  vi.stubGlobal("ogb", { openExternal });
  flushSync(() => root.render(createElement(GmailDraftReceipt, { draft: {
    botId: "atlas", draftId: "remote-id", threadId: "a1bcde", subject: "On the remote account", status: "saved",
  } })));
  click(host.querySelector("a"));
  expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://mail.google.com/mail/#all/a1bcde");
  expect(fetchMock).not.toHaveBeenCalled();
  expect(host.querySelector("button")).toBeNull();
});

it.each([["account", "sending account changed"], ["review", "Check the approval"]] as const)(
  "shows why a send returned to draft after a %s problem", async (failed, text) => {
    fetchMock.mockImplementation(async () => prefs());
    render({ ...draft, status: "sending", revision: 2 });
    await ready("Draft settings for this bot");
    expect(button("Send")).toBeUndefined();
    render({ ...draft, revision: 3, status: "draft", failed });
    expect(host.textContent).toContain(text);
    expect(button("Send")).toBeTruthy();
    render({ ...draft, revision: 4, status: "sent" });
    expect(host.textContent).not.toContain(text);
    expect(actionCalls()).toHaveLength(0);
  });
