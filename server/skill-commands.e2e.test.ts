// A skill past the very start of a message runs only from words a person typed. Everything else reaches the engine through
// the same turn, so this drives the real server and reads what the engine was handed.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer } from "../scripts/control-omb.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const CALLED = /The user ran/;

it("calls a skill mid-message from what a person typed, never from a webhook, another bot, an app or a bot's own shell", async () => {
  const gates = mkdtempSync(join(tmpdir(), "omb-skill-commands-"));
  const gate = join(gates, "finish");
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate });
  const base = fixture.info.url;
  const api = async (method: string, path: string, body?: unknown, token?: string) => {
    const response = await fetch(base + path, {
      method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result).slice(0, 400)}`).toBeLessThan(300);
    return result;
  };
  const dump = (): any => { try { return JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")); } catch { return {}; } };
  const prompt = (): string => {
    const content = dump().prompt?.message?.content;
    return Array.isArray(content) ? content.map((block: { text?: string }) => block.text ?? "").join("\n") : String(content ?? "");
  };
  const reached = (marker: string) => expect.poll(prompt, { timeout: hostTimeout(30_000) }).toContain(marker);
  const quiet = () => expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.some((bot: { busy?: boolean }) => bot.busy), { timeout: hostTimeout(30_000) }).toBe(false);
  let sends = 0;
  const sendId = () => `skill-e2e-send-${String(++sends).padStart(10, "0")}`;
  try {
    for (const name of ["standup", "review"]) {
      const home = join(fixture.info.dataDir, "task-workspaces", ".claude", "skills", name);
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "SKILL.md"), `---\nname: ${name}\ndescription: Writes the ${name}.\n---\n\nSummarize {input}.\n`);
    }
    const opened = await api("POST", "/api/auth/pairing", { label: "Ada's phone", scopes: ["client"] });
    const person: string = (await api("POST", "/api/auth/pair", { code: opened.code, label: "Ada's phone" })).token;
    const asker = (await api("POST", "/api/bots", { name: "Asker" })).bot;
    const scout = (await api("POST", "/api/bots", { name: "Scout" })).bot;
    const say = (text: string, token?: string, extra: Record<string, unknown> = {}) =>
      api("POST", `/api/bots/${scout.id}/messages`, { threadId: scout.threadId, sendId: sendId(), text, ...extra }, token);

    // Another bot's words, while its own turn holds a live capability.
    await api("POST", `/api/bots/${asker.id}/messages`, { threadId: asker.threadId, sendId: sendId(), text: "asker-start" });
    await reached("asker-start");
    const comms: string = dump().mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
    const page = await api("POST", "/api/internal/options-card", { tool: "show_html", html: "<p>Pick a slot</p>", title: "Booking" }, comms);
    await api("POST", "/api/internal/coordinate-bots", { botIds: [scout.id], reply: "none", message: "/standup peer-marker please /standup now\n/standup again" }, comms);
    await reached("peer-marker");
    expect(prompt()).toContain(" /standup now");
    expect(prompt()).toMatch(/^\/standup again/m);
    expect(prompt()).not.toMatch(CALLED);
    writeFileSync(gate, "finish");
    await quiet();

    // An app's words, sent from a paired session: the person pressed something, they did not write this.
    await api("POST", `/api/bots/${asker.id}/messages`, { threadId: asker.threadId, sendId: sendId(), appMessage: { messageId: page.messageId, text: "app-marker please /standup now" } }, person);
    await reached("app-marker");
    expect(prompt()).toContain(" /standup now");
    expect(prompt()).not.toMatch(CALLED);
    await quiet();

    // A webhook's payload, and the automation's own prompt.
    const hook = await api("POST", "/api/webhooks", { name: "Inbox", prompt: "Handle the event with /standup the event.\n/standup too", botId: scout.id });
    const delivered = await fetch(hook.credential.url, { method: "POST", headers: { "content-type": "text/plain" }, body: "webhook-marker please /standup now" });
    expect(delivered.status).toBe(202);
    await reached("webhook-marker");
    expect(prompt()).toContain(" /standup now");
    expect(prompt()).toMatch(/^\/standup too/m);
    expect(prompt()).not.toMatch(CALLED);
    await quiet();

    // Loopback with no session, the way a bot's own shell reaches this route on a headless server.
    await say("shell-marker please /standup now", undefined);
    await reached("shell-marker");
    expect(prompt()).not.toMatch(CALLED);
    await quiet();

    // The person, from a paired session.
    await say("midline-marker please /standup the billing work", person);
    await reached("midline-marker");
    expect(prompt()).toMatch(/The user ran your standup skill with \/standup\. Read "[^"]*SKILL\.md"/);
    await quiet();
    await say("several-marker: /standup then /review", person);
    await reached("several-marker");
    expect(prompt()).toContain("ran 2 of your skills with /standup, /review");
    await quiet();
    await say("/standup start-marker", person);
    await reached("start-marker");
    expect(prompt()).toMatch(/The user ran your standup skill with \/standup/);
    await quiet();
    for (const [marker, text] of [
      ["fence-marker", "fence-marker\n```\n/standup\n```"],
      ["inline-marker", "inline-marker `a /standup b`"],
      ["dot-marker", "dot-marker /standup.txt is the file"],
    ] as const) {
      await say(text, person);
      await reached(marker);
      expect(prompt(), text).not.toMatch(CALLED);
      await quiet();
    }

    // Still the person's words after they waited their turn in the queue.
    rmSync(gate);
    await say("first-marker", person);
    await reached("first-marker");
    expect((await say("queued-marker please /standup the rest", person, { followUp: "queue" })).queued).toBe(true);
    writeFileSync(gate, "finish");
    await reached("queued-marker");
    expect(prompt()).toMatch(CALLED);
    await quiet();
  } finally {
    await fixture.close();
    await removeTempDir(gates);
  }
}, hostTimeout(180_000));

it("suggests a private skill for typed words and counts only a successful read", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-natural-skill-"));
  const calls = join(scratch, "calls.json");
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_TOOL_CALLS_FILE: calls });
  try {
    const api = async (path: string, body?: unknown, token?: string) => {
      const response = await fetch(fixture.info.url + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect(response.ok, path).toBe(true);
      return await response.json() as any;
    };
    const opened = await api("/api/auth/pairing", { label: "Test client", scopes: ["client"] });
    const { token } = await api("/api/auth/pair", { code: opened.code, label: "Test client" });
    const { bot } = await api("/api/bots", { name: "Reporter" });
    const base = "/api/bots/" + bot.id;
    await api(base + "/skill-template", { name: "weekly-report", description: "整理项目周报", source: "test", enabled: true,
      text: "---\nname: weekly-report\ndescription: 整理项目周报\n---\nSummarize the project." });
    const file_path = join(fixture.info.dataDir, "workspaces", bot.id, "skills", "weekly-report", "SKILL.md");
    const send = async (index: number, person?: string, explicit = false, manual = false) => {
      const text = (explicit ? "/weekly-report " : "") + "请帮我整理项目周报 " + index;
      await api(base + "/messages", { threadId: bot.threadId, text, sendId: "natural-skill-send-" + index }, person);
      await expect.poll(async () => (await api("/api/bots?messages=0")).bots.find((item: { id: string }) => item.id === bot.id).busy ?? false, { timeout: 20000 }).toBe(false);
      const dump = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"));
      const prompt = JSON.stringify(dump.prompt.message.content);
      expect(prompt).toContain("请帮我整理项目周报 " + index);
      expect(prompt.includes("The user ran your weekly-report skill")).toBe(explicit);
      expect(prompt.includes("Possible skill for this request: weekly-report")).toBe(Boolean(person) && !explicit && !manual);
      return (await api(base + "/skills")).skills.find((item: { name: string }) => item.name === "weekly-report").usage;
    };
    expect(await send(1)).toEqual({ completed: 0, incomplete: 0 });
    writeFileSync(calls, JSON.stringify([{ name: "Read", input: { file_path }, ok: false }]));
    expect(await send(2, token)).toEqual({ completed: 0, incomplete: 0 });
    writeFileSync(calls, JSON.stringify(Array(2).fill({ name: "Read", input: { file_path }, ok: true })));
    const badges = async () => (await api("/api/bots")).bots.find((b: { id: string }) => b.id === bot.id)
      .messages.findLast((m: { turnTerminal?: boolean }) => m.turnTerminal)?.skillUses;
    expect(await badges()).toBeUndefined();
    expect(await send(3, token)).toMatchObject({ completed: 1, implicit: 1 });
    expect(await badges()).toEqual([{ name: "weekly-report", via: "read", match: { nameHits: 2, descriptionHits: 5 } }]);
    expect(await send(4, token, true)).toMatchObject({ completed: 2, implicit: 1 });
    writeFileSync(calls, JSON.stringify([{ name: "Read", input: { file_path: "/tmp/other/weekly-report/SKILL.md" }, ok: true }]));
    expect(await badges()).toEqual([{ name: "weekly-report", via: "command" }]);
    const messages = (await api("/api/bots")).bots.find((b: { id: string }) => b.id === bot.id).messages;
    const original = messages.findLast((m: { role: string }) => m.role === "user");
    const retry = (skipSkill: string) => api(base + "/messages/" + original.id + "/edit",
      { threadId: bot.threadId, text: original.text, skipSkill, sendId: "retry-without-" + skipSkill }, token);
    await expect(retry("other")).rejects.toThrow();
    await retry("weekly-report");
    await expect.poll(async () => (await api("/api/bots?messages=0")).bots.find((item: { id: string }) => item.id === bot.id).busy ?? false, { timeout: 20000 }).toBe(false);
    const retryPrompt = JSON.stringify(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")).prompt.message.content);
    expect(retryPrompt).toContain("do not read, invoke, or follow the weekly-report skill");
    expect(retryPrompt).not.toContain("The user ran your weekly-report skill");
    expect(await badges()).toBeUndefined();
    writeFileSync(calls, JSON.stringify([{ name: "Read", input: { file_path }, ok: true }]));
    expect(await send(5, token)).toMatchObject({ completed: 3, implicit: 2 });
    const next = (await api("/api/bots")).bots.find((b: { id: string }) => b.id === bot.id)
      .messages.findLast((m: { role: string }) => m.role === "user");
    await api(base + "/messages/" + next.id + "/edit",
      { threadId: bot.threadId, text: next.text, skipSkill: "weekly-report", sendId: "retry-with-observed-read" }, token);
    await expect.poll(async () => (await api("/api/bots?messages=0")).bots.find((item: { id: string }) => item.id === bot.id).busy ?? false, { timeout: 20000 }).toBe(false);
    expect(await badges()).toEqual([{ name: "weekly-report", via: "read" }]);
    const revision = (await api(base + "/skills")).skills.find((s: { name: string }) => s.name === "weekly-report").matchRevision;
    const matching = base + "/skills/weekly-report/matching";
    await expect(api(matching, { revision, matching: "manual" }, token)).rejects.toThrow();
    await api(matching, { revision, matching: "manual" });
    writeFileSync(calls, "[]");
    await send(6, token, false, true);
    expect(await badges()).toBeUndefined();
    await send(7, token, true, true);
    expect(await badges()).toEqual([{ name: "weekly-report", via: "command" }]);
    await api(matching, { revision, matching: "auto" });
    await send(8, token);
  } finally {
    await fixture.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 90000);
