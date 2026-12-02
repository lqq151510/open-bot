import { randomUUID } from "node:crypto";
import type { OutgoingDraft } from "../../shared/outgoing-draft.ts";
import type { AppConfig } from "../config.ts";
import { outgoingAccountKey, outgoingCall, outgoingDeliveryConfirmed, type OutgoingDraftOutcome } from "../outgoing-drafts.ts";
import type { BrokerAccess } from "../team-connections.ts";

export interface DraftDispatch {
  actor(): { access?: BrokerAccess; refusal?: string };
  account(as?: BrokerAccess): Promise<boolean>;
  started(): void;
}

type ClickGrant = { botId: string; threadId: string; generation: string; connectorsFor?: string };
type CheckedRelay = (frame: object, grant: ClickGrant, hooks: DraftDispatch) => Promise<{ status: number; bytes: Uint8Array }>;

export async function dispatchOutgoingDraft(cfg: AppConfig, threadId: string, draft: OutgoingDraft, person: string | undefined,
  personalAccess: (person: string) => BrokerAccess | null, relay: CheckedRelay): Promise<OutgoingDraftOutcome> {
  const personal = draft.personalConnection ? person : undefined;
  if (draft.personalConnection && !personal) return "account";
  const id = randomUUID(), call = outgoingCall(draft);
  const grant = { botId: draft.botId, threadId, generation: id, ...(personal ? { connectorsFor: personal } : {}) };
  const frame = { jsonrpc: "2.0", id, method: "tools/call", params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [call] } } };
  let dispatched = false;
  let accountChanged = false;
  try {
    const result = await relay(frame, grant, {
      actor() {
        if (!personal) return {};
        const access = personalAccess(personal);
        if (!access) accountChanged = true;
        return access ? { access } : { refusal: "The original personal connection is unavailable." };
      },
      async account(as) {
        accountChanged = !draft.accountKey || draft.accountKey !== await outgoingAccountKey(cfg, draft.content.app, as).catch(() => null);
        return !accountChanged;
      },
      started() { dispatched = true; },
    });
    if (!dispatched) return accountChanged ? "account" : "draft";
    return result.status >= 200 && result.status < 300 && outgoingDeliveryConfirmed(draft, Buffer.from(result.bytes).toString("utf8"), id) ? "sent" : "uncertain";
  } catch { return dispatched ? "uncertain" : "draft"; }
}
