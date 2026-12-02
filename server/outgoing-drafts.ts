import { createHash } from "node:crypto";
import { z } from "zod";
import type { OutgoingDraft, OutgoingDraftContent } from "../shared/outgoing-draft.ts";
import type { ConnectorCall } from "../shared/outbound.ts";
import { isAddress, toolData } from "./connected-reads.ts";
import { connectionStatus, connectorToolsIdentity } from "./composio.ts";
import type { AppConfig } from "./config.ts";
import type { BrokerAccess } from "./team-connections.ts";
import { parseMcpResponse } from "./connector-tools-list.ts";
import { interruptedOutgoingDrafts, outgoingDraftForSource, readMessage } from "./message-db.ts";
import type { Message, Store } from "./store.ts";

const mailAddress = z.string().max(254).refine(isAddress);
const body = z.string().min(1).max(100_000).refine(text => Boolean(text.trim()));
const subject = z.string().max(998).regex(/^[^\r\n\0]*$/);
const channel = z.string().regex(/^[CDG][A-Z0-9]{6,31}$/);
const gmail = z.object({ app: z.literal("gmail"), to: z.array(mailAddress).min(1).max(100), cc: z.array(mailAddress).max(100), subject, body }).strict();
const slack = z.object({ app: z.literal("slack"), channel, body: body.max(40_000) }).strict();
const contentSchema = z.discriminatedUnion("app", [gmail, slack]);
const emailArgs = z.object({ user_id: z.literal("me").optional(), recipient_email: mailAddress, extra_recipients: z.array(mailAddress).max(99).optional(), cc: z.array(mailAddress).max(100).optional(), subject, body }).strict();
const slackText = z.object({ channel, text: slack.shape.body }).strict();
const slackMarkdown = z.object({ channel, markdown_text: slack.shape.body }).strict();
const plainSlack = z.union([slackText, slackMarkdown]);
const rpcCall = z.object({ jsonrpc: z.literal("2.0"), id: z.union([z.string(), z.number()]), method: z.literal("tools/call"),
  params: z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()) }).strict() }).strict();
const singleTool = z.object({ tools: z.tuple([z.object({ tool_slug: z.string(), arguments: z.record(z.string(), z.unknown()) }).strict()]) }).strict();
const revision = z.number().int().positive().safe();
const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("edit"), revision, content: contentSchema }).strict(),
  z.object({ action: z.literal("send"), revision }).strict(),
  z.object({ action: z.literal("discard"), revision }).strict(),
]);

export async function outgoingAccountKey(cfg: AppConfig, app: OutgoingDraftContent["app"], as?: BrokerAccess): Promise<string | null> {
  const state = (await connectionStatus(cfg, [app], as))[app];
  const accounts = state?.accounts?.filter(account => /^active$/i.test(account.status));
  if (!state?.connected || accounts?.length !== 1 || !accounts[0]?.id) return null;
  return createHash("sha256").update(JSON.stringify([app, accounts[0].id, connectorToolsIdentity(cfg, as)])).digest("hex");
}

export function draftOwnerKey(owner: string | null): string | null {
  return owner ? createHash("sha256").update(owner).digest("hex") : null;
}

export function isDraftSend(name: string): boolean {
  return ["GMAIL_SEND_EMAIL", "SLACK_SEND_MESSAGE", "SLACK_CHAT_POST_MESSAGE"].includes(name.toUpperCase());
}

export function plainOutgoingFrame(frame: unknown): boolean {
  const rpc = rpcCall.safeParse(frame);
  if (!rpc.success) return false;
  const { name, arguments: args } = rpc.data.params;
  return isDraftSend(name) || (name === "COMPOSIO_MULTI_EXECUTE_TOOL" && singleTool.safeParse(args).success);
}

type DraftEnvelope = Pick<OutgoingDraft, "content" | "slackDelivery">;

export function outgoingContent(calls: readonly ConnectorCall[]): DraftEnvelope | null {
  if (calls.length !== 1) return null;
  const call = calls[0]!;
  if (call.slug === "SLACK_SEND_MESSAGE" || call.slug === "SLACK_CHAT_POST_MESSAGE") {
    const parsed = plainSlack.safeParse(call.arguments);
    if (!parsed.success) return null;
    const args = parsed.data;
    return { content: { app: "slack", channel: args.channel, body: "text" in args ? args.text : args.markdown_text },
      slackDelivery: { tool: call.slug, field: "text" in args ? "text" : "markdown_text" } };
  }
  if (call.slug !== "GMAIL_SEND_EMAIL") return null;
  const parsed = emailArgs.safeParse(call.arguments);
  if (!parsed.success) return null;
  const { recipient_email, extra_recipients, cc, subject, body } = parsed.data;
  return { content: { app: "gmail", to: [recipient_email, ...(extra_recipients ?? [])], cc: cc ?? [], subject, body } };
}

export function outgoingCall({ content, slackDelivery }: DraftEnvelope) {
  if (content.app === "slack") return { tool_slug: slackDelivery?.tool ?? "SLACK_SEND_MESSAGE", arguments: { channel: content.channel, [slackDelivery?.field ?? "text"]: content.body } };
  const [recipient_email, ...rest] = content.to;
  return { tool_slug: "GMAIL_SEND_EMAIL", arguments: { user_id: "me", recipient_email, ...(rest.length ? { extra_recipients: rest } : {}), ...(content.cc.length ? { cc: content.cc } : {}), subject: content.subject, body: content.body } };
}

export function outgoingDeliveryConfirmed(draft: DraftEnvelope, response: string, id: string): boolean {
  try {
    const frame = parseMcpResponse(response, id);
    if (frame?.id !== id || frame.jsonrpc !== "2.0" || frame.error !== undefined) return false;
    const data = toolData(outgoingCall(draft).tool_slug, frame);
    if (!data || typeof data !== "object") return false;
    return draft.content.app === "gmail" ? "id" in data && typeof data.id === "string" && Boolean(data.id)
      : "ts" in data && typeof data.ts === "string" && Boolean(data.ts) && (!("ok" in data) || data.ok === true)
        && (!("channel" in data) || data.channel === draft.content.channel);
  } catch { return false; }
}

export type OutgoingDraftOutcome = "account" | "draft" | "sent" | "uncertain";
export function createOutgoingDrafts(store: Pick<Store, "appendMessage" | "patchMessage">) {
  function patch(threadId: string, message: Message, changes: Partial<OutgoingDraft>) {
    const prior = message.outgoingDraft!;
    const outgoingDraft = { ...prior, ...changes, revision: prior.revision + 1 };
    return store.patchMessage(threadId, message.id, { outgoingDraft })!;
  }

  for (const { threadId, messageId } of interruptedOutgoingDrafts()) {
    const message = readMessage(threadId, messageId);
    if (message?.outgoingDraft) patch(threadId, message, { status: "uncertain" });
  }
  return {
    prepare(threadId: string, botId: string, generation: string, envelope: DraftEnvelope, accountKey: string, ownerKey: string, personal: boolean) {
      const sourceKey = createHash("sha256").update(JSON.stringify([generation, envelope, accountKey, ownerKey, personal])).digest("hex");
      const existing = outgoingDraftForSource(threadId, sourceKey);
      return existing ?? store.appendMessage(threadId, { role: "bot", kind: "text", outgoingDraft: { botId, revision: 1, status: "draft", ...envelope, accountKey, sourceKey, ownerKey, ...(!accountKey ? { failed: "account" as const } : {}), ...(personal ? { personalConnection: true } : {}) } });
    },
    act(threadId: string, messageId: string, input: unknown, authorized: (draft: OutgoingDraft) => boolean,
        send: (draft: OutgoingDraft, valid: () => boolean) => Promise<OutgoingDraftOutcome>) {
      const row = () => readMessage(threadId, messageId);
      const message = row(), draft = message?.outgoingDraft;
      if (!message || !draft || !authorized(draft)) return { status: 404, body: { error: "No such outgoing draft." } };
      const parsed = actionSchema.safeParse(input);
      if (!parsed.success) return { status: 400, body: { error: "Invalid draft action or content." } };
      const action = parsed.data;
      if (draft.revision !== action.revision || draft.status !== "draft") return { status: 409, body: { error: "The draft changed. Review the current version.", message } };
      if (action.action === "edit") {
        if (action.content.app !== draft.content.app) return { status: 400, body: { error: "The draft belongs to another app." } };
        return { status: 200, body: { message: patch(threadId, message, { content: action.content, failed: undefined }) } };
      }
      if (action.action === "discard") return { status: 200, body: { message: patch(threadId, message, { status: "discarded", failed: undefined }) } };
      const claimed = patch(threadId, message, { status: "sending", failed: undefined });
      const current = () => {
        const fresh = row()?.outgoingDraft;
        return fresh?.status === "sending" && fresh.revision === claimed.outgoingDraft!.revision;
      };
      void send(claimed.outgoingDraft!, () => current() && authorized(draft)).catch(() => "uncertain" as const).then((outcome) => {
        if (current()) patch(threadId, claimed, outcome === "account" || outcome === "draft"
          ? { status: "draft", failed: outcome === "account" ? "account" : "review" } : { status: outcome });
      }).catch(() => console.error("[outgoing-draft] Could not persist the delivery result. The send will not be retried."));
      return { status: 202, body: { message: claimed } };
    },
  };
}
