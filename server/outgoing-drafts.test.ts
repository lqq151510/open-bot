import { describe, expect, it } from "vitest";
import { outgoingCall, outgoingContent, outgoingDeliveryConfirmed, plainOutgoingFrame } from "./outgoing-drafts.ts";

describe("plain-text Slack drafts", () => {
  it.each([
    ["SLACK_SEND_MESSAGE", "text"], ["SLACK_SEND_MESSAGE", "markdown_text"],
    ["SLACK_CHAT_POST_MESSAGE", "text"], ["SLACK_CHAT_POST_MESSAGE", "markdown_text"],
  ])("keeps the original tool %s and text field %s through editing", (slug, field) => {
    const args = { channel: "C01234567", [field]: "original" };
    const draft = outgoingContent([{ slug, arguments: args }]);
    expect(draft?.content.app).toBe("slack");
    const changed = { ...draft!, content: { ...draft!.content, body: "reviewed" } };
    expect(outgoingCall(changed)).toEqual({ tool_slug: slug, arguments: { ...args, [field]: "reviewed" } });
    const result = { content: [{ type: "text", text: JSON.stringify({ data: { results: [{ tool_slug: slug, response: { successful: true, data: { ok: true, ts: "178.123" } } }] } }) }] };
    expect(outgoingDeliveryConfirmed(changed, JSON.stringify({ jsonrpc: "2.0", id: "send", result }), "send")).toBe(true);
    expect(outgoingDeliveryConfirmed(changed, JSON.stringify({ jsonrpc: "2.0", id: "older", result }), "send")).toBe(false);
    expect(outgoingDeliveryConfirmed(changed, `data: ${JSON.stringify({ jsonrpc: "2.0", id: "older", result })}\n\n`, "send")).toBe(false);
  });

  it("never drops extra message modes, hidden recipients, reply destinations or account routing", () => {
    const call = { slug: "SLACK_SEND_MESSAGE", arguments: { channel: "C01234567", markdown_text: "hi" } };
    for (const extra of [{ blocks: [] }, { thread_ts: "12.34" }, { fallback_text: "other" }, { text: "other" }]) {
      expect(outgoingContent([{ ...call, arguments: { ...call.arguments, ...extra } }])).toBeNull();
    }
    const frame = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: call.slug, arguments: call.arguments }] } } };
    expect(plainOutgoingFrame(frame)).toBe(true);
    expect(plainOutgoingFrame({ ...frame, params: { ...frame.params, _meta: { connected_account_id: "different" } } })).toBe(false);
    expect(plainOutgoingFrame({ ...frame, params: { ...frame.params, arguments: { tools: [{ tool_slug: call.slug, arguments: call.arguments, connected_account_id: "different" }] } } })).toBe(false);
    expect(outgoingContent([{ slug: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "a@example.test", bcc: ["b@example.test"], body: "hi", subject: "hello" } }])).toBeNull();
  });
});
