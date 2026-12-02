import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, verificationServerEnvironment, type VerificationServer } from "../scripts/control-omb.ts";
import { launchCloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { personKey } from "./person-key.ts";
import { SessionRegistry } from "./sessions.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { openSse } from "./testing/sse.ts";

const adminEmail = "owner@fixture.test";
const memberEmail = "member@fixture.test";
const gmail = "GMAIL_SEND_EMAIL";
const gmailCreateDraft = "GMAIL_CREATE_EMAIL_DRAFT";
const gmailUpdateDraft = "GMAIL_UPDATE_DRAFT";
const gmailSendDraft = "GMAIL_SEND_DRAFT";
const gmailDeleteDraft = "GMAIL_DELETE_DRAFT";
const nativeDraftId = "r-draft1";
const nativeDiscardId = "r-draft2";
const nativeDraftThreadId = "cafe0001";
const failedNativeSubject = "Gmail rejected this fixture subject";
const discardedNativeSubject = "Provider draft that will be discarded";
const slack = "SLACK_SEND_MESSAGE";
const slackChatPost = "SLACK_CHAT_POST_MESSAGE";
const droppedBody = "The provider accepted this fixture action, then lost its response.";
const fixtureAccounts = ["gmail", "slack"].map((slug) => ({ id: `ca_fixture_${slug}`, toolkit: { slug }, status: "ACTIVE" }));

interface Bot { id: string; threadId: string }
type DraftContent =
  | { app: "gmail"; to: string[]; cc: string[]; subject: string; body: string }
  | { app: "slack"; channel: string; body: string };
interface DraftRow {
  id: string;
  kind: string;
  outgoingDraft: { botId: string; revision: number; status: "draft" | "sending" | "sent" | "discarded" | "uncertain"; content: DraftContent };
}
interface ApprovalRow { card?: { requestId: string; heldCode?: string; answered?: string; outboundRequest?: unknown } }
interface NativeDraftRow { gmailDraft?: { botId: string; draftId: string; subject?: string; threadId?: string; status: string } }
interface RelayCall { tool_slug: string; arguments: Record<string, unknown> }
interface FixtureStep { server: "composio"; tool: string; arguments: Record<string, unknown>; expectError: boolean }

let fixture: VerificationServer | undefined;
let child: ChildProcess | undefined;
let broker: Server | undefined;
let brokerOrigin: string;
let base: string;
let owner: string;
let clientOnly: string;
let planFile: string;
let fixtureTurn = 0;
let releaseDelivery: (() => void) | undefined;
let blockDelivery: Promise<void> | undefined;
const deliveries: RelayCall[] = [];
const nativeDraftCalls: RelayCall[] = [];
const managedDeliveries: Array<RelayCall & { installation: string }> = [];
const managedInstallations = new Map<string, { id: string; account: string }>();
const plans: Record<string, { script: Array<{ key: string; match: string[]; steps: FixtureStep[]; reply: string }> }> = {};

async function api<T>(method: string, path: string, body?: unknown, token: string | null = owner) {
  const response = await fetch(base + path, {
    method, headers: { "content-type": "application/json", origin: base, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000),
  });
  return { status: response.status, body: await response.json() as T };
}

async function createBot(name: string): Promise<Bot> {
  const created = await api<{ bot: Bot }>("POST", "/api/bots", { name });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot;
  const settings = await api("PATCH", `/api/bots/${bot.id}`, { composio: true, outbound: { policy: "allow" } });
  expect(settings.status, JSON.stringify(settings.body)).toBe(200);
  return bot;
}

async function startFixtureTurn(bot: Bot, tool: string, args: Record<string, unknown>, expectError = false) {
  const text = `Run the isolated outgoing fixture step ${++fixtureTurn}.`;
  const reply = `Completed isolated outgoing fixture step ${fixtureTurn}.`;
  (plans[bot.id] ??= { script: [] }).script.push({
    key: String(fixtureTurn), match: [text], steps: [{ server: "composio", tool, arguments: args, expectError }], reply,
  });
  writeFileSync(planFile, JSON.stringify(plans));
  const response = await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId });
  expect(response.status, JSON.stringify(response.body)).toBe(202);
  const finished = async () => {
    await expect.poll(async () => (await messages(bot)).some((row) => row.text === reply), { timeout: 12_000 }).toBe(true);
  };
  return { reply, finished };
}

const preferencePath = (bot: Bot, threadId = bot.threadId) => `/api/bots/${bot.id}/draft-review?threadId=${threadId}`;
const preference = (bot: Bot, token?: string) => api<{ draftsRequired: boolean }>("GET", preferencePath(bot), undefined, token);
const setPreference = (bot: Bot, draftsRequired: boolean, token?: string) => api<{ draftsRequired: boolean }>("PUT", preferencePath(bot), { draftsRequired }, token);
const action = (threadId: string, messageId: string, body: { action: "edit" | "send" | "discard"; revision: number; content?: DraftContent }, token?: string) =>
  api<{ message: DraftRow }>("POST", `/api/threads/${threadId}/outgoing-drafts/${messageId}`, body, token);
async function messages(bot: Bot) {
  const { status, body } = await api<{ messages: Array<Partial<DraftRow> & ApprovalRow & NativeDraftRow & { text?: string }> }>("GET", `/api/threads/${bot.threadId}/messages?limit=100`);
  expect(status, JSON.stringify(body)).toBe(200);
  return body.messages;
}
const gmailArgs = (body: string) => ({ user_id: "me", recipient_email: "receiver@fixture.test", subject: "Fixture subject", body });
const slackArgs = (body: string) => ({ channel: "C1234567890", text: body });

async function draftIn(bot: Bot, status: DraftRow["outgoingDraft"]["status"], id?: string): Promise<DraftRow> {
  let found: DraftRow | undefined;
  await expect.poll(async () => {
    found = (await messages(bot)).findLast((row): row is DraftRow =>
      row.outgoingDraft?.status === status && (id === undefined || row.id === id));
    return found?.outgoingDraft.status;
  }, { timeout: 8_000 }).toBe(status);
  return found!;
}

async function stage(bot: Bot, tool: string, args: Record<string, unknown>): Promise<DraftRow> {
  const before = deliveries.length;
  await (await startFixtureTurn(bot, tool, args)).finished();
  expect(deliveries).toHaveLength(before);
  return draftIn(bot, "draft");
}

async function approvalRequest(bot: Bot, heldCode?: string): Promise<string> {
  let card: ApprovalRow["card"];
  await expect.poll(async () => {
    card = (await messages(bot)).findLast((row) => row.card?.outboundRequest && !row.card.answered && (!heldCode || row.card.heldCode === heldCode))?.card;
    return card?.requestId;
  }, { timeout: 8_000 }).toBeTruthy();
  return card!.requestId;
}

const respond = (bot: Bot, requestId: string, behavior: "allow" | "deny") => api("POST",
  `/api/threads/${bot.threadId}/respond`, { requestId, behavior });

function holdDelivery() {
  blockDelivery = new Promise((resolve) => { releaseDelivery = resolve; });
  return () => {
    releaseDelivery?.();
    releaseDelivery = undefined;
    blockDelivery = undefined;
  };
}

async function startLocal() {
  const { dataDir, logPath } = fixture!.info;
  const log = openSync(logPath, "a", 0o600);
  try {
    child = spawn(process.execPath, ["--import", new URL("./testing/loopback-fetch.mjs", import.meta.url).href,
      "--experimental-strip-types", fileURLToPath(new URL("./index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {
        ...verificationServerEnvironment({ FAKE_CLAUDE_ROOM_PLAN: planFile }, dataDir, Number(new URL(base).port)),
        OMB_COMPOSIO_API: brokerOrigin + "/api",
        OMB_COMPOSIO_TOOLKITS_API: brokerOrigin + "/api",
      },
      stdio: ["ignore", log, log],
    });
  } finally {
    closeSync(log);
  }
  const deadline = Date.now() + 20_000;
  for (; Date.now() < deadline && child.exitCode === null;) {
    try { if ((await fetch(base + "/api/health", { signal: AbortSignal.timeout(500) })).ok) return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Isolated outgoing drafts server did not start: ${readFileSync(logPath, "utf8").slice(-2_000)}`);
}

beforeAll(async () => {
  broker = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(Buffer.from(part));
    const raw = Buffer.concat(chunks).toString();
    const body = raw ? JSON.parse(raw) : {};
    const path = new URL(req.url ?? "/", brokerOrigin).pathname;
    const send = (response: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(response));
    };
    const managed = path.startsWith("/v1/");
    const token = req.headers.authorization?.slice("Bearer ".length) ?? "";
    const installation = managedInstallations.get(token);
    if (path === "/v1/installations" && req.method === "POST") {
      const next = managedInstallations.size + 1;
      const token = next.toString(16).padStart(64, "0");
      const id = `fixture-installation-${next}`;
      managedInstallations.set(token, { id, account: `ca_fixture_personal_${next}` });
      return send({ token, installationId: id }, 201);
    }
    if (managed && !installation) return send({ error: "unknown fixture installation" }, 401);
    if (path === "/v1/me") return send({ installationId: installation!.id });
    if (path === "/v1/events") {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return send({ events: [], cursor: 0 });
    }
    if (path === "/v1/connectors" || path === "/v1/connectors/connected") {
      return send({ services: { gmail: { connected: true, accounts: [{ id: installation!.account, status: "ACTIVE" }] } } });
    }
    if (path === "/v1/connectors/gmail/authorize") return send({ url: "https://auth.composio.dev/fixture-gmail" });
    if (path === "/api/auth_configs") return send({ items: [] });
    if (path === "/api/connected_accounts") return send({ items: fixtureAccounts });
    if (path.endsWith("/toolkits")) return send({ items: fixtureAccounts.map(({ id, toolkit, status }) => ({ slug: toolkit.slug, connected_account: { id, status } })) });
    if (path.startsWith("/api/tool_router/session")) return send({
      session_id: "fixture-session", mcp: { type: "http", url: brokerOrigin + "/mcp" },
      config: { user_id: "fixture-user", multi_account: { enable: true, max_accounts_per_toolkit: 5, require_explicit_selection: true } },
    });
    if (path !== "/mcp" && path !== "/v1/mcp") return send({ error: "unexpected fixture route" }, 404);

    const call = body.params?.arguments?.tools ?? [{ tool_slug: body.params?.name, arguments: body.params?.arguments }];
    const calls = call as RelayCall[];
    const sends = calls.filter((entry) => [gmail, gmailSendDraft, slack, slackChatPost].includes(entry.tool_slug));
    nativeDraftCalls.push(...calls.filter((entry) => [gmailCreateDraft, gmailUpdateDraft, gmailSendDraft, gmailDeleteDraft].includes(entry.tool_slug)));
    if (installation) managedDeliveries.push(...sends.map((entry) => ({ ...entry, installation: installation.id })));
    else deliveries.push(...sends);
    if (sends.length && blockDelivery) await blockDelivery;
    if (sends.some((entry) => entry.arguments?.body === droppedBody)) return req.socket.destroy();
    if (body.method === "tools/list") return send({ jsonrpc: "2.0", id: body.id, result: {
      tools: [gmail, gmailCreateDraft, gmailUpdateDraft, gmailSendDraft, gmailDeleteDraft, slack, slackChatPost, "COMPOSIO_MULTI_EXECUTE_TOOL"].map((name) => ({ name, inputSchema: { type: "object" } })),
    } });
    if (body.method === "initialize") return send({
      jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "outgoing-fixture", version: "1" } },
    });
    const outcome = (tool: string | undefined, args: RelayCall["arguments"] | undefined) => {
      if (tool === gmailCreateDraft || tool === gmailUpdateDraft) {
        if (args?.subject === failedNativeSubject) return { successful: false, data: null, error: "Gmail rejected the draft" };
        const id = args?.subject === discardedNativeSubject ? nativeDiscardId : nativeDraftId;
        return { successful: true, data: { id, message: { id: "aaaaaaaa", threadId: nativeDraftThreadId } }, error: null };
      }
      if (tool === gmailSendDraft) return { successful: true, data: { id: "bbbbbbbb", threadId: nativeDraftThreadId }, error: null };
      if (tool === gmailDeleteDraft) return { successful: true, data: {}, error: null };
      return { successful: true, data: tool === slack || tool === slackChatPost ? { ok: true, ts: "600.0001" } : { id: "fixture-delivery" }, error: null };
    };
    const outcomes = calls.map(({ tool_slug, arguments: args }) => ({ tool_slug, response: outcome(tool_slug, args) }));
    send({ jsonrpc: "2.0", id: body.id, result: {
      content: [{ type: "text", text: JSON.stringify(body.params?.name === "COMPOSIO_MULTI_EXECUTE_TOOL"
        ? { successful: true, data: { results: outcomes }, error: null } : outcome(body.params?.name, body.params?.arguments)) }],
    } });
  });
  await new Promise<void>((resolve) => broker!.listen(0, "127.0.0.1", resolve));
  brokerOrigin = `http://127.0.0.1:${(broker.address() as AddressInfo).port}`;

  fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, undefined, [], undefined, undefined, true);
  base = fixture.info.url;
  await waitForExit(fixture.child, { signal: "SIGTERM" });
  const dataDir = fixture.info.dataDir;
  planFile = join(dataDir, "outgoing-plan.json");
  writeFileSync(planFile, "{}");
  const configFile = join(dataDir, "config.json");
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  config.signIn = { admins: [adminEmail], members: [] };
  config.composio = { apiKey: "ak_fixture_only_not_a_live_key", userId: "fixture-user", sessionId: "fixture-session" };
  writeFileSync(configFile, JSON.stringify(config));
  const sessions = new SessionRegistry({ file: join(dataDir, "sessions.json"), emailScopes: (email) => email === adminEmail ? ["admin", "client"] : ["client"] });
  owner = sessions.issue({ label: "Fixture owner", email: adminEmail, scopes: ["admin", "client"] }).token;
  clientOnly = sessions.issue({ label: "Fixture client-only device", scopes: ["client"] }).token;
  sessions.close();
  await startLocal();
}, 40_000);

afterAll(async () => {
  releaseDelivery?.();
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  await fixture?.close();
  if (broker) {
    broker.closeAllConnections();
    await new Promise<void>((resolve) => broker!.close(() => resolve()));
  }
});

it("sends the edited Gmail draft exactly once for competing clicks", async () => {
  const bot = await createBot("Email draft fixture");
  const before = deliveries.length;
  const row = await stage(bot, gmail, gmailArgs("Original text"));
  const revision = row.outgoingDraft.revision;
  expect(row).toMatchObject({ kind: "text", outgoingDraft: { botId: bot.id, content: {
    app: "gmail", to: ["receiver@fixture.test"], cc: [], subject: "Fixture subject", body: "Original text",
  } } });
  const edited: DraftContent = {
    app: "gmail", to: ["new.recipient@fixture.test"], cc: [], subject: "Edited subject", body: "Edited text",
  };
  const saved = await action(bot.threadId, row.id, { action: "edit", revision, content: edited });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  expect(saved.body.message.outgoingDraft).toMatchObject({ status: "draft", content: edited });
  const current = saved.body.message.outgoingDraft.revision;
  expect(current).toBeGreaterThan(revision);
  expect((await action(bot.threadId, row.id, { action: "send", revision })).status).toBe(409);
  expect((await action(bot.threadId, row.id, { action: "discard", revision })).status).toBe(409);
  expect((await draftIn(bot, "draft", row.id)).outgoingDraft.content).toEqual(edited);
  expect(deliveries).toHaveLength(before);

  const stream = await openSse(base + "/api/events", { authorization: `Bearer ${owner}` });
  try {
    const release = holdDelivery();
    try {
      const replies = await Promise.all(Array.from({ length: 2 }, () => action(bot.threadId, row.id, { action: "send", revision: current })));
      expect(replies.map(({ status }) => status).sort()).toEqual([202, 409]);
      await expect.poll(() => deliveries.length).toBe(before + 1);
      expect(deliveries.at(-1)).toMatchObject({ tool_slug: gmail, arguments: {
        user_id: "me", recipient_email: "new.recipient@fixture.test", subject: "Edited subject", body: "Edited text",
      } });
    } finally {
      release();
    }
    const update = await stream.until((frame) => frame.kind === "message.patch" && frame.threadId === bot.threadId
      && frame.message.id === row.id && frame.message.outgoingDraft?.status === "sent");
    expect(update.message.outgoingDraft.content).toEqual(edited);
  } finally {
    stream.close();
  }
  const sent = await draftIn(bot, "sent", row.id);
  expect((await action(bot.threadId, row.id, { action: "send", revision: sent.outgoingDraft.revision })).status).toBe(409);
  expect(deliveries).toHaveLength(before + 1);
});

it("shows only confirmed Gmail provider drafts and settles each existing card after approval or discard", async () => {
  const bot = await createBot("Gmail provider draft fixture");
  const full = await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "full" });
  expect(full.status, JSON.stringify(full.body)).toBe(200);
  expect((await preference(bot)).body.draftsRequired).toBe(true);
  const before = deliveries.length;
  const beforeNative = nativeDraftCalls.length;
  const cards = async () => (await messages(bot)).filter(({ gmailDraft }) => gmailDraft !== undefined);
  const draftArgs = (subject: string) => ({ ...gmailArgs("Fixture Gmail draft text"), subject, thread_id: "the-input-thread-is-not-the-confirmed-thread" });

  await (await startFixtureTurn(bot, gmailCreateDraft, draftArgs(failedNativeSubject))).finished();
  expect(nativeDraftCalls).toHaveLength(beforeNative + 1);
  expect(await cards()).toEqual([]);

  const created = "Original provider draft subject";
  await (await startFixtureTurn(bot, gmailCreateDraft, draftArgs(created))).finished();
  const first = await cards();
  expect(first).toHaveLength(1);
  expect(first[0]?.gmailDraft).toEqual({ botId: bot.id, draftId: nativeDraftId, subject: created, threadId: nativeDraftThreadId, status: "saved" });

  const batchEdit = (subject: string) => ({ tools: [{ tool_slug: gmailUpdateDraft, arguments: { ...draftArgs(subject), draft_id: nativeDraftId } }] });
  await (await startFixtureTurn(bot, "COMPOSIO_MULTI_EXECUTE_TOOL", batchEdit(failedNativeSubject))).finished();
  expect(await cards()).toEqual(first);

  const updated = "Revised provider draft subject";
  await (await startFixtureTurn(bot, "COMPOSIO_MULTI_EXECUTE_TOOL", batchEdit(updated))).finished();
  const all = await cards();
  expect(all).toHaveLength(1);
  expect(all[0]).toMatchObject({ id: first[0]!.id, gmailDraft: { botId: bot.id, draftId: nativeDraftId, subject: updated, threadId: nativeDraftThreadId, status: "saved" } });
  expect(nativeDraftCalls.slice(beforeNative).map(({ tool_slug, arguments: args }) => [tool_slug, args.subject])).toEqual([
    [gmailCreateDraft, failedNativeSubject], [gmailCreateDraft, created], [gmailUpdateDraft, failedNativeSubject], [gmailUpdateDraft, updated],
  ]);
  expect(deliveries).toHaveLength(before);

  await (await startFixtureTurn(bot, gmailCreateDraft, draftArgs(discardedNativeSubject))).finished();
  const other = (await cards()).find(({ gmailDraft }) => gmailDraft?.draftId === nativeDiscardId);
  expect(other?.gmailDraft?.status).toBe("saved");
  await (await startFixtureTurn(bot, gmailDeleteDraft, { user_id: "me", draft_id: nativeDiscardId })).finished();
  expect((await cards()).filter(({ gmailDraft }) => gmailDraft?.draftId === nativeDiscardId)).toEqual([
    expect.objectContaining({ id: other!.id, gmailDraft: expect.objectContaining({ status: "discarded", subject: discardedNativeSubject }) }),
  ]);
  expect((await cards()).find(({ id }) => id === first[0]!.id)?.gmailDraft?.status).toBe("saved");
  expect(deliveries).toHaveLength(before);

  const requested = await startFixtureTurn(bot, gmailSendDraft, { user_id: "me", draft_id: nativeDraftId });
  let requestId: string | undefined;
  await expect.poll(async () => {
    const rows = await messages(bot);
    requestId = rows.findLast(({ card }) => card?.outboundRequest && card.heldCode === "approval.held.outbound" && !card.answered)?.card?.requestId;
    return Boolean(requestId) || rows.some(({ text }) => text === requested.reply);
  }, { timeout: 8_000 }).toBe(true);
  expect(deliveries).toHaveLength(before);
  expect(requestId).toBeTruthy();
  expect((await respond(bot, requestId!, "allow")).status).toBe(200);
  await requested.finished();
  expect(deliveries.slice(before)).toEqual([{ tool_slug: gmailSendDraft, arguments: { user_id: "me", draft_id: nativeDraftId } }]);
  const settled = await cards();
  expect(settled).toHaveLength(2);
  expect(settled.find(({ id }) => id === first[0]!.id)?.gmailDraft).toMatchObject({ status: "sent", subject: updated, threadId: nativeDraftThreadId });
  expect(settled.find(({ id }) => id === other!.id)?.gmailDraft?.status).toBe("discarded");
}, hostTimeout(60_000));

it("allows the owner to discard a Slack draft without calling the provider", async () => {
  const bot = await createBot("Slack draft fixture");
  const other = await createBot("Different draft thread");
  const before = deliveries.length;
  const row = await stage(bot, "COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [{ tool_slug: slack, arguments: slackArgs("Unsent Slack text") }] });
  expect(row.outgoingDraft.content).toEqual({ app: "slack", channel: "C1234567890", body: "Unsent Slack text" });
  const discard = { action: "discard", revision: row.outgoingDraft.revision } as const;
  expect([403, 404]).toContain((await action(bot.threadId, row.id, discard, clientOnly)).status);
  expect([403, 404]).toContain((await action(bot.threadId, row.id, { ...discard, action: "send" }, clientOnly)).status);
  expect((await action(other.threadId, row.id, discard)).status).toBe(404);
  expect((await draftIn(bot, "draft", row.id)).outgoingDraft.revision).toBe(discard.revision);
  expect((await action(bot.threadId, row.id, discard)).status).toBe(200);
  const discarded = await draftIn(bot, "discarded", row.id);
  expect((await action(bot.threadId, row.id, { action: "send", revision: discarded.outgoingDraft.revision })).status).toBe(409);
  expect(deliveries).toHaveLength(before);

  const next = await stage(bot, slack, slackArgs("Reviewed Slack delivery"));
  expect((await action(bot.threadId, next.id, { action: "send", revision: next.outgoingDraft.revision })).status).toBe(202);
  await draftIn(bot, "sent", next.id);
  expect(deliveries.slice(before)).toEqual([{ tool_slug: slack, arguments: slackArgs("Reviewed Slack delivery") }]);
});

it.each([slack, slackChatPost])("preserves Slack markdown and its original %s tool when sending an edited draft", async (tool) => {
  const bot = await createBot(tool === slack ? "Slack markdown fixture" : "Slack connector alias fixture");
  const before = deliveries.length;
  const channel = "C1234567890";
  const row = await stage(bot, tool, { channel, markdown_text: "**Original** markdown" });
  expect(row.outgoingDraft.content).toEqual({ app: "slack", channel, body: "**Original** markdown" });
  const body = "**Edited** markdown";
  const edited = await action(bot.threadId, row.id, { action: "edit", revision: row.outgoingDraft.revision, content: { app: "slack", channel, body } });
  expect(edited.status, JSON.stringify(edited.body)).toBe(200);
  expect((await action(bot.threadId, row.id, { action: "send", revision: edited.body.message.outgoingDraft.revision })).status).toBe(202);
  await draftIn(bot, "sent", row.id);
  expect(deliveries.slice(before)).toEqual([{ tool_slug: tool, arguments: { channel, markdown_text: body } }]);
});

it("keeps draft review per bot and preserves Always Ask when review is disabled", async () => {
  const direct = await createBot("Direct sender");
  const reviewed = await createBot("Review sender");
  expect(await preference(direct)).toEqual({ status: 200, body: { draftsRequired: true } });
  expect(await preference(reviewed)).toEqual({ status: 200, body: { draftsRequired: true } });
  expect([403, 404]).toContain((await preference(direct, clientOnly)).status);
  expect([403, 404]).toContain((await setPreference(direct, false, clientOnly)).status);
  expect([403, 404]).toContain((await api("PUT", preferencePath(direct, reviewed.threadId), { draftsRequired: false })).status);
  expect((await preference(direct)).body.draftsRequired).toBe(true);
  expect(await setPreference(direct, false)).toEqual({ status: 200, body: { draftsRequired: false } });
  expect((await preference(reviewed)).body.draftsRequired).toBe(true);
  const before = deliveries.length;
  await (await startFixtureTurn(direct, slack, slackArgs("Direct delivery"))).finished();
  expect(deliveries).toHaveLength(before + 1);
  expect((await messages(direct)).some((row) => row.outgoingDraft !== undefined)).toBe(false);
  const row = await stage(reviewed, gmail, gmailArgs("Still for review"));

  const rules = "/api/permission-rules/always-ask";
  const added = await api<{ teamRules: Array<{ id: string; text: string }> }>("POST", rules + "?scope=team", { text: `tool:${gmail}` });
  expect(added.status, JSON.stringify(added.body)).toBe(200);
  const ruleId = added.body.teamRules.find(({ text }) => text === `tool:${gmail}`)!.id;
  try {
    const { finished } = await startFixtureTurn(direct, gmail, gmailArgs("Always Ask must hold"), true);
    const directRequest = await approvalRequest(direct, "approval.held.alwaysAsk");
    expect(deliveries).toHaveLength(before + 1);
    const denied = await respond(direct, directRequest, "deny");
    expect(denied.status, JSON.stringify(denied.body)).toBe(200);
    await finished();
    expect(deliveries).toHaveLength(before + 1);

    const clickedSend = action(reviewed.threadId, row.id, { action: "send", revision: row.outgoingDraft.revision });
    const draftRequest = await approvalRequest(reviewed, "approval.held.alwaysAsk");
    expect(deliveries).toHaveLength(before + 1);
    const allowed = await respond(reviewed, draftRequest, "allow");
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    expect((await clickedSend).status).toBe(202);
    await draftIn(reviewed, "sent", row.id);
    expect(deliveries).toHaveLength(before + 2);
  } finally {
    await api("DELETE", `${rules}/${ruleId}?scope=team`);
  }
});

it("does not resend when the first approved delivery lost its response", async () => {
  const bot = await createBot("Uncertain external delivery");
  const before = deliveries.length;
  const row = await stage(bot, gmail, gmailArgs(droppedBody));
  expect((await action(bot.threadId, row.id, { action: "send", revision: row.outgoingDraft.revision })).status).toBe(202);
  const uncertain = await draftIn(bot, "uncertain", row.id);
  expect((await action(bot.threadId, row.id, { action: "send", revision: uncertain.outgoingDraft.revision })).status).toBe(409);
  expect(deliveries).toHaveLength(before + 1);
});

it("recovers a delivery interrupted by a server crash as uncertain without resending", async () => {
  const bot = await createBot("Restart during delivery");
  const before = deliveries.length;
  const untouched = await stage(bot, gmail, gmailArgs("Another draft still awaiting review"));
  const row = await stage(bot, gmail, gmailArgs("Accepted by the loopback provider before the server crash"));
  expect(row.id).not.toBe(untouched.id);
  const release = holdDelivery();
  try {
    expect((await action(bot.threadId, row.id, { action: "send", revision: row.outgoingDraft.revision })).status).toBe(202);
    await expect.poll(() => deliveries.length).toBe(before + 1);
    await draftIn(bot, "sending", row.id);
    await waitForExit(child!, { signal: "SIGKILL" });
  } finally {
    release();
  }
  await startLocal();
  expect((await preference(bot)).status).toBe(401);
  const pairing = await api<{ code: string }>("POST", "/api/auth/pairing", { scopes: ["admin", "client"] }, null);
  expect(pairing.status, JSON.stringify(pairing.body)).toBe(200);
  const paired = await api<{ token: string }>("POST", "/api/auth/pair", { code: pairing.body.code }, null);
  expect(paired.status).toBe(200);
  owner = paired.body.token;
  const restored = await draftIn(bot, "uncertain", row.id);
  expect(await draftIn(bot, "draft", untouched.id)).toEqual(untouched);
  expect((await action(bot.threadId, row.id, { action: "send", revision: restored.outgoingDraft.revision })).status).toBe(409);
  expect(deliveries).toHaveLength(before + 1);
});

it("keeps a draft unsent if the connected Gmail account changes before confirmation", async () => {
  const bot = await createBot("Account-bound draft");
  const before = deliveries.length;
  const row = await stage(bot, gmail, gmailArgs("Still bound to the original fixture account"));
  const account = fixtureAccounts.find(({ toolkit }) => toolkit.slug === "gmail")!;
  const original = account.id;
  account.id = "ca_fixture_changed_gmail";
  let current: DraftRow;
  try {
    expect((await action(bot.threadId, row.id, { action: "send", revision: row.outgoingDraft.revision })).status).toBe(202);
    current = await draftIn(bot, "draft", row.id);
    expect(current.outgoingDraft.revision).toBeGreaterThan(row.outgoingDraft.revision);
    expect(deliveries).toHaveLength(before);
  } finally {
    account.id = original;
  }
  expect((await draftIn(bot, "draft", row.id)).outgoingDraft.revision).toBe(current.outgoingDraft.revision);
  expect((await action(bot.threadId, row.id, { action: "send", revision: current.outgoingDraft.revision })).status).toBe(202);
  await draftIn(bot, "sent", row.id);
  expect(deliveries).toHaveLength(before + 1);
});

it.each([
  { scenario: "a Slack thread reply", tool: slack, args: { ...slackArgs("Reply on its original thread"), thread_ts: "600.0001" } },
  { scenario: "a batch with two sends", tool: "COMPOSIO_MULTI_EXECUTE_TOOL", args: {
    tools: [{ tool_slug: gmail, arguments: gmailArgs("Email in the batch") }, { tool_slug: slack, arguments: slackArgs("Slack in the batch") }],
  } },
])("does not auto-send $scenario when the whole request can't become one draft", async ({ tool, args }) => {
  const bot = await createBot("Unsupported draft fixture");
  const before = deliveries.length;
  const turn = await startFixtureTurn(bot, tool, args, true);
  let requestId: string | undefined;
  await expect.poll(async () => {
    if (deliveries.length !== before) return true;
    const rows = await messages(bot);
    requestId = rows.findLast((row) => row.card?.outboundRequest && !row.card.answered)?.card?.requestId;
    return Boolean(requestId) || rows.some((row) => row.text === turn.reply);
  }, { timeout: 8_000 }).toBe(true);
  expect((await messages(bot)).some((row) => row.outgoingDraft !== undefined)).toBe(false);
  expect(deliveries).toHaveLength(before);
  if (requestId) expect((await respond(bot, requestId, "deny")).status).toBe(200);
  await turn.finished();
  expect(deliveries).toHaveLength(before);
});

async function launchOutgoingTeam({ projectKey = true } = {}) {
  const fx = await launchCloudSendFixture({
    onePasswordToken: "ops_fixture_no_secrets",
    team: {
      id: "team-outgoing-draft-fixture", name: "Draft permissions fixture",
      env: { OMB_COMPOSIO_API: brokerOrigin + "/api", OMB_COMPOSIO_TOOLKITS_API: brokerOrigin + "/api", OMB_COMPOSIO_BROKER_URL: brokerOrigin },
      engine: "process.env.FAKE_CLAUDE_ROOM_PLAN = new URL('./outgoing-plan.json', import.meta.url).pathname;",
    },
  });
  try {
    const team = fx.team!;
    const teamPlans = join(team.home, "outgoing-plan.json");
    writeFileSync(teamPlans, "{}");
    if (projectKey) {
      const teamConfig = join(team.home, ".openbot", "config.json");
      const config = JSON.parse(readFileSync(teamConfig, "utf8"));
      config.composio = { apiKey: "ak_fixture_only_not_a_live_key", userId: "fixture-team", sessionId: "fixture-session" };
      writeFileSync(teamConfig, JSON.stringify(config));
      await team.relaunch();
    }
    const administrator = await team.pair({ email: adminEmail, role: "admin" });
    const regularMember = await team.pair({ email: memberEmail, role: "member" });
    expect(administrator.token, JSON.stringify(administrator.body)).toBeTruthy();
    expect(regularMember.token, JSON.stringify(regularMember.body)).toBeTruthy();
    const adminSession = administrator.token!, memberSession = regularMember.token!;
    const create = async (name: string, reportsTo?: string): Promise<Bot> => {
      const response = await team.as(adminSession, "POST", "/api/bots", { name,
        ...(reportsTo ? { reportsTo, visibility: { people: [adminEmail, reportsTo] } } : {}),
      });
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      return response.body.bot;
    };
    const privateChat = async (session: string, botId: string): Promise<string> => {
      const response = await team.as(session, "POST", `/api/bots/${botId}/tasks`, { title: "My private test chat", select: false });
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      return response.body.task.threadId;
    };
    return { fx, team, teamPlans, adminSession, memberSession, create, privateChat };
  } catch (error) {
    await fx.close();
    throw error;
  }
}

it("gives a Team Cloud bot's member owner control and retires old drafts on a handoff", async () => {
  const { fx, team, teamPlans, adminSession, memberSession, create, privateChat } = await launchOutgoingTeam();
  try {
    const memberBot = await create("Member-owned bot", memberEmail);
    const adminBot = await create("Admin-owned bot");
    const memberThread = await privateChat(memberSession, memberBot.id);
    const memberSecondThread = await privateChat(memberSession, memberBot.id);
    const adminThread = await privateChat(adminSession, memberBot.id);
    const adminOwnThread = await privateChat(adminSession, adminBot.id);

    const read = (session: string, bot: Bot, threadId: string) => team.as(session, "GET", preferencePath(bot, threadId));
    const write = (session: string, bot: Bot, threadId: string, draftsRequired: boolean) =>
      team.as(session, "PUT", preferencePath(bot, threadId), { draftsRequired });
    expect(await read(memberSession, memberBot, memberThread)).toEqual({ status: 200, body: { draftsRequired: true } });
    for (const [session, bot, threadId] of [
      [adminSession, memberBot, memberThread],
      [adminSession, memberBot, adminThread],
      [memberSession, memberBot, adminThread],
      [memberSession, memberBot, adminOwnThread],
      [memberSession, adminBot, memberThread],
    ] as const) {
      expect([403, 404], `GET ${bot.id}/${threadId}`).toContain((await read(session, bot, threadId)).status);
      expect([403, 404], `PUT ${bot.id}/${threadId}`).toContain((await write(session, bot, threadId, false)).status);
    }
    expect((await read(memberSession, memberBot, memberThread)).body.draftsRequired).toBe(true);
    expect(await write(memberSession, memberBot, memberThread, false)).toEqual({ status: 200, body: { draftsRequired: false } });
    expect(await read(memberSession, memberBot, memberSecondThread)).toEqual({ status: 200, body: { draftsRequired: false } });
    expect(await read(adminSession, adminBot, adminOwnThread)).toEqual({ status: 200, body: { draftsRequired: true } });

    const switchOn = await write(memberSession, memberBot, memberThread, true);
    expect(switchOn.status).toBe(200);
    const enabled = await team.as(adminSession, "PATCH", `/api/bots/${memberBot.id}`, { composio: true, outbound: { policy: "allow" } });
    expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
    async function rows(session: string, threadId: string) {
      const result = await team.as(session, "GET", `/api/threads/${threadId}/messages?limit=100`);
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      return result.body.messages as Array<Partial<DraftRow> & ApprovalRow & { text?: string }>;
    }
    const before = deliveries.length;
    const drafts = ["Draft before ownership transfer", "Pending send before ownership transfer"];
    writeFileSync(teamPlans, JSON.stringify({ [memberBot.id]: { script: drafts.map((text, index) => ({
      key: `handoff-${index}`, match: [text], steps: [{ server: "composio", tool: gmail, arguments: gmailArgs(text) }], reply: `Staged ${text}`,
    })) } }));
    async function stageTeamDraft(text: string) {
      const turn = await team.as(memberSession, "POST", `/api/bots/${memberBot.id}/messages`, { text, threadId: memberThread });
      expect(turn.status, JSON.stringify(turn.body)).toBe(202);
      await expect.poll(async () => (await rows(memberSession, memberThread)).some(row => row.text === `Staged ${text}`), { timeout: 12_000 }).toBe(true);
      const drafted = (await rows(memberSession, memberThread)).findLast((row): row is DraftRow => row.outgoingDraft?.content.body === text);
      expect(drafted?.outgoingDraft.status).toBe("draft");
      return drafted!;
    }
    const unopened = await stageTeamDraft(drafts[0]!);
    const pending = await stageTeamDraft(drafts[1]!);
    const rulePath = "/api/permission-rules/always-ask?scope=team";
    const rule = await team.as(adminSession, "POST", rulePath, { text: `tool:${gmail}` });
    expect(rule.status, JSON.stringify(rule.body)).toBe(200);
    const draftPath = (thread: string, message: string) => `/api/threads/${thread}/outgoing-drafts/${message}`;
    const started = team.as(memberSession, "POST", draftPath(memberThread, pending.id), { action: "send", revision: pending.outgoingDraft.revision });
    let held: ApprovalRow["card"];
    await expect.poll(async () => {
      held = (await rows(memberSession, memberThread)).findLast(row => row.card?.heldCode === "approval.held.alwaysAsk" && !row.card.answered)?.card;
      return held?.requestId;
    }, { timeout: 8_000 }).toBeTruthy();
    expect(deliveries).toHaveLength(before);
    const transferPath = `/api/bots/${memberBot.id}/reports-to`;
    const transferred = await team.as(adminSession, "PUT", transferPath, { email: adminEmail });
    expect(transferred.status, JSON.stringify(transferred.body)).toBe(200);
    expect(await read(adminSession, memberBot, adminThread)).toEqual({ status: 200, body: { draftsRequired: true } });
    const tryOldDraft = async (session: string, threadId: string) => {
      for (const action of ["edit", "send", "discard"]) {
        const result = await team.as(session, "POST", draftPath(threadId, unopened.id), { action, revision: unopened.outgoingDraft.revision,
          ...(action === "edit" ? { content: unopened.outgoingDraft.content } : {}),
        });
        expect(result.status, `${action}: ${JSON.stringify(result.body)}`).toBe(404);
      }
    };
    await tryOldDraft(adminSession, adminThread);
    await tryOldDraft(adminSession, memberThread);
    const answered = await team.as(memberSession, "POST", `/api/threads/${memberThread}/respond`, { requestId: held!.requestId, behavior: "allow" });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect((await started).status).toBe(202);
    await expect.poll(async () => (await rows(memberSession, memberThread)).find(row => row.id === pending.id)?.outgoingDraft?.status, { timeout: 8_000 }).toBe("draft");
    expect(deliveries).toHaveLength(before);
    const returned = await team.as(adminSession, "PUT", transferPath, { email: memberEmail });
    expect(returned.status, JSON.stringify(returned.body)).toBe(200);
    expect(await read(memberSession, memberBot, memberThread)).toEqual({ status: 200, body: { draftsRequired: true } });
    await tryOldDraft(memberSession, memberThread);
    expect(deliveries).toHaveLength(before);
  } finally {
    await fx.close();
  }
}, hostTimeout(120_000));

it("binds a connected Gmail draft to the member's own installation", async () => {
  const { fx, team, teamPlans, adminSession, memberSession, create, privateChat } = await launchOutgoingTeam({ projectKey: false });
  try {
    const bot = await create("Member's personal Gmail", memberEmail);
    const threadId = await privateChat(memberSession, bot.id);
    const enabled = await team.as(adminSession, "PATCH", `/api/bots/${bot.id}`, { composio: true, outbound: { policy: "allow" } });
    expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
    const scope = async (value: "person" | "team") => {
      const result = await team.as(adminSession, "PUT", "/api/team/connection-scopes", { kind: "app", id: "gmail", scope: value });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
    };
    const workspaceFile = join(team.home, ".openbot", "connected-apps-installation.json");
    const workspace = JSON.parse(readFileSync(workspaceFile, "utf8")) as { token: string; installationId: string };
    const workspaceAccount = managedInstallations.get(workspace.token)!;
    expect(workspaceAccount.id).toBe(workspace.installationId);
    await scope("person");
    const connected = await team.as(memberSession, "POST", "/api/team/my-connections/apps/gmail/connect", {});
    expect(connected.status, JSON.stringify(connected.body)).toBe(200);
    const personalFile = join(team.home, ".openbot", "people-connections", "apps.json");
    const people = JSON.parse(readFileSync(personalFile, "utf8")) as { people: Record<string, { token: string; installationId: string }> };
    const member = people.people[personKey({ id: "", email: memberEmail })]!;
    const original = managedInstallations.get(member.token)!;
    expect(original.id).toBe(member.installationId);
    expect(original.id).not.toBe(workspaceAccount.id);
    expect(original.account).not.toBe(workspaceAccount.account);
    const personalBefore = managedDeliveries.length;
    const workspaceBefore = deliveries.length;
    const texts = ["Use the member's first installation", "Use the member's replacement installation"];
    writeFileSync(teamPlans, JSON.stringify({ [bot.id]: { script: texts.map((text, index) => ({
      key: `personal-${index}`, match: [text], steps: [{ server: "own_apps", tool: gmail, arguments: gmailArgs(text) }], reply: `Processed ${text}`,
    })) } }));
    async function rows() {
      const result = await team.as(memberSession, "GET", `/api/threads/${threadId}/messages?limit=100`);
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      return result.body.messages as Array<Partial<DraftRow> & ApprovalRow & { text?: string }>;
    }
    async function prepare(text: string) {
      const turn = await team.as(memberSession, "POST", `/api/bots/${bot.id}/messages`, { text, threadId });
      expect(turn.status, JSON.stringify(turn.body)).toBe(202);
      await expect.poll(async () => (await rows()).some(row => row.text === `Processed ${text}`), { timeout: 8_000 }).toBe(true);
      const current = await rows();
      const drafted = current.findLast((row): row is DraftRow => row.outgoingDraft?.content.body === text);
      expect(drafted?.outgoingDraft.status, JSON.stringify(current)).toBe("draft");
      return drafted!;
    }
    async function confirm(row: DraftRow) {
      const response = await team.as(memberSession, "POST", `/api/threads/${threadId}/outgoing-drafts/${row.id}`, { action: "send", revision: row.outgoingDraft.revision });
      expect(response.status, JSON.stringify(response.body)).toBe(202);
    }
    async function stillDraft(row: DraftRow) {
      await expect.poll(async () => {
        const draft = (await rows()).find(message => message.id === row.id)?.outgoingDraft;
        return draft?.status === "draft" && draft.revision > row.outgoingDraft.revision;
      }, { timeout: 8_000 }).toBe(true);
      expect(managedDeliveries).toHaveLength(personalBefore);
      expect(deliveries).toHaveLength(workspaceBefore);
      return (await rows()).find((message): message is DraftRow => message.id === row.id)!;
    }

    let originalDraft = await prepare(texts[0]!);
    expect(managedDeliveries).toHaveLength(personalBefore);
    expect(deliveries).toHaveLength(workspaceBefore);
    await scope("team");
    await confirm(originalDraft);
    originalDraft = await stillDraft(originalDraft);
    await scope("person");

    const replacementToken = (managedInstallations.size + 1).toString(16).padStart(64, "0");
    const replacement = { id: "fixture-personal-replacement", account: original.account };
    managedInstallations.set(replacementToken, replacement);
    writeFileSync(personalFile, JSON.stringify({ ...people, people: {
      ...people.people, [personKey({ id: "", email: memberEmail })]: { ...member, token: replacementToken, installationId: replacement.id },
    } }));
    await confirm(originalDraft);
    await stillDraft(originalDraft);

    const freshDraft = await prepare(texts[1]!);
    await confirm(freshDraft);
    await expect.poll(async () => (await rows()).find(row => row.id === freshDraft.id)?.outgoingDraft?.status, { timeout: 8_000 }).toBe("sent");
    expect(managedDeliveries.slice(personalBefore)).toEqual([{ installation: replacement.id, tool_slug: gmail, arguments: gmailArgs(texts[1]!) }]);
    expect(deliveries).toHaveLength(workspaceBefore);
  } finally {
    await fx.close();
  }
}, hostTimeout(120_000));
