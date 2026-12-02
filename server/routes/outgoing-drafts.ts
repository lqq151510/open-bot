import type { IncomingMessage } from "node:http";
import type { RequestAuth } from "../request-auth.ts";
import type { OutgoingDraft } from "../../shared/outgoing-draft.ts";
import type { createOutgoingDrafts, OutgoingDraftOutcome } from "../outgoing-drafts.ts";
import { PASS, type RouteHandler } from "./table.ts";

export function outgoingDraftRoutes(deps: {
  drafts: ReturnType<typeof createOutgoingDrafts>;
  manages(auth: RequestAuth, draft: OutgoingDraft, threadId: string): boolean;
  fromDevice(auth: RequestAuth, req: IncomingMessage): boolean;
  send(auth: RequestAuth, threadId: string, draft: OutgoingDraft, valid: () => boolean): Promise<OutgoingDraftOutcome>;
}): RouteHandler {
  return async ({ path, method, req, res, auth, json, readBody }) => {
    const match = /^\/api\/threads\/([\w-]+)\/outgoing-drafts\/([\w-]+)$/.exec(path);
    if (!match || method !== "POST") return PASS;
    if (!deps.fromDevice(auth, req)) return void json(res, 403, { error: "Open this draft on your own device." });
    const [, threadId, messageId] = match;
    const result = deps.drafts.act(threadId!, messageId!, await readBody(req, 700_000),
      draft => deps.manages(auth, draft, threadId!), (draft, valid) => deps.send(auth, threadId!, draft, valid));
    json(res, result.status, result.body);
  };
}
