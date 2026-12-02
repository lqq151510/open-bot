import { createHash } from "node:crypto";
import type { ConnectorCall } from "../shared/outbound.ts";
import { commandReceipt } from "./commands.ts";
import { parseMcpResponse } from "./connector-tools-list.ts";
import { readMessage } from "./message-db.ts";
import { redactSecretsInText } from "./redact.ts";
import type { Message, Store } from "./store.ts";

type Receipt = NonNullable<Message["gmailDraft"]>;
type Operation = { slug: string; draftId?: string; subject?: string };
const operations = new Set(["GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_UPDATE_DRAFT", "GMAIL_SEND_DRAFT", "GMAIL_DELETE_DRAFT"]);
const object = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const identifier = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(value) ? value : undefined;

export function gmailDraftOperation(calls: readonly ConnectorCall[]): Operation | undefined {
  const call = calls.length === 1 ? calls[0] : undefined;
  if (!call || !operations.has(call.slug)) return;
  const args = object(call.arguments);
  if (!args || (args.user_id !== undefined && args.user_id !== "me")) return;
  const draftId = identifier(args.draft_id);
  if (call.slug !== "GMAIL_CREATE_EMAIL_DRAFT" && !draftId) return;
  const subject = typeof args.subject === "string" ? redactSecretsInText(args.subject.replace(/[\r\n\0]+/g, " ").slice(0, 998)) : undefined;
  return { slug: call.slug, draftId, subject };
}

export function gmailDraftAnswer(op: Operation, id: unknown, bytes: Uint8Array): Omit<Receipt, "botId"> | undefined {
  if (typeof id !== "number" && typeof id !== "string") return;
  try {
    const frame = parseMcpResponse(new TextDecoder().decode(bytes), id);
    const result = object(frame?.result);
    if (!frame || frame.jsonrpc !== "2.0" || frame.id !== id || frame.error || !result || result.isError === true || !Array.isArray(result.content)) return;
    const text = result.content.map(object).find(part => part?.type === "text")?.text;
    if (typeof text !== "string") return;
    const body = object(JSON.parse(text));
    if (!body || body.successful === false || body.error) return;
    const items = object(body.data)?.results;
    const entry = Array.isArray(items) && items.length === 1 ? object(items[0]) : undefined;
    const answer = Array.isArray(items) ? entry?.tool_slug === op.slug && object(entry.response) : body;
    if (!answer || answer.successful !== true || answer.error || !("data" in answer)) return;
    const data = object(answer.data);
    const payload = object(data?.response_data) ?? data;
    if (op.slug === "GMAIL_DELETE_DRAFT" && op.draftId) return { draftId: op.draftId, status: "discarded" };
    if (op.slug === "GMAIL_SEND_DRAFT") {
      const sentId = identifier(payload?.id);
      return op.draftId && sentId && sentId !== op.draftId ? { draftId: op.draftId, status: "sent" } : undefined;
    }
    const draft = object(payload?.draft) ?? payload;
    const draftId = identifier(draft?.id ?? draft?.draft_id);
    if (!draftId || (op.draftId && draftId !== op.draftId)) return;
    const threadId = identifier(object(draft?.message)?.threadId);
    return { draftId, status: "saved", ...(op.subject !== undefined ? { subject: op.subject } : {}), ...(threadId ? { threadId } : {}) };
  } catch { return; }
}

export async function observeGmailDraft(store: Pick<Store, "appendMessage" | "patchMessage">, calls: readonly ConnectorCall[], rpc: { id?: unknown; params?: unknown } | null,
  scope: { botId: string; threadId: string }, owner: () => string | null, account: () => Promise<string | null>) {
  const params = object(rpc?.params), args = object(params?.arguments);
  const op = gmailDraftOperation(calls);
  const ownerKey = op && owner();
  if (!op || !ownerKey || !args) return;
  if (params?.name === "COMPOSIO_MULTI_EXECUTE_TOOL" && (!Array.isArray(args.tools) || Object.keys(args).some(key => key !== "tools") ||
      Object.keys(object(args.tools[0]) ?? {}).some(key => key !== "tool_slug" && key !== "arguments"))) return;
  const inputs = object(calls[0]?.arguments);
  if (inputs && Object.keys(inputs).some(key => /account_id|connection_id|auth_config|credential/i.test(key))) return;
  const accountKey = await account().catch(() => null);
  if (!accountKey) return;
  return async (reply: { status: number; bytes: Uint8Array }) => {
    if (reply.status < 200 || reply.status >= 300 || owner() !== ownerKey) return;
    const receipt = gmailDraftAnswer(op, rpc?.id, reply.bytes);
    if (!receipt || await account() !== accountKey || owner() !== ownerKey) return;
    const key = createHash("sha256").update(JSON.stringify([scope.botId, scope.threadId, ownerKey, accountKey, receipt.draftId])).digest("hex");
    const command = { kind: "gmail.draft", key };
    const original = commandReceipt<Message>(command.kind, key)?.result;
    if (!original) {
      if (receipt.status === "saved") store.appendMessage(scope.threadId, { role: "bot", kind: "text", gmailDraft: { botId: scope.botId, ...receipt } }, command);
      return;
    }
    const saved = readMessage(scope.threadId, original.id)?.gmailDraft;
    if (saved?.status !== "saved") return;
    const gmailDraft = { ...saved, ...receipt, ...(receipt.status === "saved" ? { threadId: receipt.threadId } : {}) };
    store.patchMessage(scope.threadId, original.id, { gmailDraft });
  };
}
