import { expect, it, vi } from "vitest";
import { gmailDraftAnswer, gmailDraftOperation, observeGmailDraft } from "./gmail-draft-receipt.ts";

const saved = { successful: true, data: { id: "r-one", message: { id: "message-one", threadId: "thread-one" } } };
const call = { slug: "GMAIL_CREATE_EMAIL_DRAFT", arguments: { subject: "First line", thread_id: "requested-thread" } };
const op = gmailDraftOperation([call])!;
const encode = (text: string) => new TextEncoder().encode(text);
const frame = (body: unknown, id = "rpc-one") => JSON.stringify({ id, jsonrpc: "2.0", result: { content: [{ type: "text", text: JSON.stringify(body) }] } });

it("requires a correlated success, and uses only the Gmail thread confirmed by the provider", () => {
  const read = (body: unknown) => gmailDraftAnswer(op, "rpc-one", encode(frame(body)));
  expect(read(saved)).toEqual({ draftId: "r-one", subject: "First line", status: "saved", threadId: "thread-one" });
  expect(read({ ...saved, data: { id: "r-one" } })).not.toHaveProperty("threadId");
  expect(read({ ...saved, successful: false })).toBeUndefined();
  expect(read({ data: saved.data })).toBeUndefined();
  expect(read({ ...saved, data: { results: [{ tool_slug: "GMAIL_UPDATE_DRAFT", response: saved }] } })).toBeUndefined();
  expect(gmailDraftAnswer(op, "rpc-one", encode("data: " + frame(saved, "unrelated") + "\n\n"))).toBeUndefined();
  expect(gmailDraftAnswer({ slug: "GMAIL_UPDATE_DRAFT", draftId: "r-two" }, "rpc-one", encode(frame(saved)))).toBeUndefined();
  expect(gmailDraftAnswer({ slug: "GMAIL_SEND_DRAFT", draftId: "r-one" }, "rpc-one", encode(frame(saved)))).toBeUndefined();
});

it("omits a receipt when the private owner or connected account changes before the acknowledgement", async () => {
  const store = { appendMessage: vi.fn(), patchMessage: vi.fn() };
  const rpc = { id: "rpc-one", params: { name: call.slug, arguments: call.arguments } };
  const scope = { botId: "bot", threadId: "private" };
  let owner = "person-a", account = "gmail-a";
  const start = () => observeGmailDraft(store, [call], rpc, scope, () => owner, async () => account);
  const response = { status: 200, bytes: encode(frame(saved)) };
  const fromOriginalOwner = await start();
  expect(fromOriginalOwner).toBeTypeOf("function");
  owner = "person-b";
  await fromOriginalOwner!(response);
  const fromOriginalAccount = await start();
  account = "gmail-b";
  await fromOriginalAccount!(response);
  expect(store.appendMessage).not.toHaveBeenCalled();
  expect(store.patchMessage).not.toHaveBeenCalled();
});

it("does not project cross-mailbox operations or batches with an account override into the chat", async () => {
  expect(gmailDraftOperation([{ ...call, arguments: { user_id: "another-mailbox" } }])).toBeUndefined();
  expect(gmailDraftOperation([call, call])).toBeUndefined();
  const account = vi.fn(async () => "gmail");
  const rpc = { id: 7, params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: {
    tools: [{ tool_slug: call.slug, arguments: call.arguments, connected_account_id: "another-account" }],
  } } };
  expect(await observeGmailDraft({ appendMessage: vi.fn(), patchMessage: vi.fn() }, [call], rpc,
    { botId: "bot", threadId: "thread" }, () => "owner", account)).toBeUndefined();
  expect(account).not.toHaveBeenCalled();
});
