import type { IncomingMessage } from "node:http";
import { z } from "zod";
import type { RequestAuth } from "../request-auth.ts";
import type { createDraftReviewPreferences } from "../outgoing-draft-review.ts";
import { PASS, type RouteHandler } from "./table.ts";

const change = z.object({ draftsRequired: z.boolean() }).strict();

export function createDraftReviewRoutes(deps: {
  preferences: ReturnType<typeof createDraftReviewPreferences>;
  owner(auth: RequestAuth, botId: string, threadId: string): string | null;
  fromDevice(auth: RequestAuth, req: IncomingMessage): boolean;
}): RouteHandler {
  return async ({ req, res, method, path, url, auth, json, readBody }) => {
    const match = /^\/api\/bots\/([\w-]+)\/draft-review$/.exec(path);
    if (!match) return PASS;
    const botId = match[1]!, threadId = url.searchParams.get("threadId") ?? "";
    const owner = deps.owner(auth, botId, threadId);
    if (!owner) return json(res, 403, { error: "Open the bot owner's private chat to manage its draft preference." });
    if (method === "GET") return json(res, 200, { draftsRequired: deps.preferences.required(botId, owner) });
    if (method !== "PUT") return json(res, 405, { error: "Use GET or PUT." });
    const parsed = change.safeParse(await readBody(req, 1_024));
    if (!parsed.success) return json(res, 400, { error: "Expected a draftsRequired boolean." });
    if (deps.owner(auth, botId, threadId) !== owner || !deps.fromDevice(auth, req)) {
      return json(res, 403, { error: "Change draft preferences from the owner's signed-in device." });
    }
    deps.preferences.set(botId, owner, parsed.data.draftsRequired);
    return json(res, 200, parsed.data);
  };
}
