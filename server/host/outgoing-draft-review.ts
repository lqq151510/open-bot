import type { IncomingMessage } from "node:http";
import { botOwner, type OwnedBot } from "../../shared/bot-owner.ts";
import { createDraftReviewPreferences, createOwnerDraftRequests } from "../outgoing-draft-review.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createDraftReviewRoutes } from "../routes/draft-review.ts";

interface DraftReviewHost {
  file: string;
  teamId?: string;
  cloudOwnerKey?: string;
  localPersonal(): boolean;
  localOwner(auth: RequestAuth): boolean;
  sessionIsCurrent(auth: RequestAuth): boolean;
  teamSessionIsCurrent(email: string, id: string): boolean;
  bot(id: string): (OwnedBot & { createdAt: number; ownerRevision?: number }) | undefined;
  privateChat(botId: string, threadId: string): boolean;
  teamChatOwner(threadId: string): string | null;
  fromDevice(auth: RequestAuth, req: IncomingMessage): boolean;
}

export function createOutgoingDraftReviewHost(deps: DraftReviewHost) {
  const preferences = createDraftReviewPreferences(deps.file);
  const requests = createOwnerDraftRequests();

  function ownerKey(botId: string): string | null {
    const bot = deps.bot(botId);
    if (!bot) return null;
    if (deps.teamId) {
      const email = botOwner(bot);
      return email && JSON.stringify([deps.teamId, personKey({ id: "", email }), bot.createdAt, bot.ownerRevision ?? 0]);
    }
    return deps.cloudOwnerKey || deps.localPersonal() ? JSON.stringify([deps.cloudOwnerKey ?? "local", bot.createdAt]) : null;
  }

  function eligibleThread(botId: string, threadId: string): boolean {
    if (!deps.privateChat(botId, threadId) || !ownerKey(botId)) return false;
    if (!deps.teamId) return true;
    const bot = deps.bot(botId);
    const email = bot && botOwner(bot);
    return Boolean(email && deps.teamChatOwner(threadId) === personKey({ id: "", email }));
  }

  function owner(auth: RequestAuth, botId: string, threadId: string): string | null {
    if (!eligibleThread(botId, threadId) || !deps.sessionIsCurrent(auth)) return null;
    if (auth.kind === "session" && (auth.session.token || auth.session.moveIn)) return null;
    if (deps.teamId) {
      if (auth.kind !== "session" || auth.session.membershipAuthority !== "team") return null;
      const email = auth.session.email?.trim().toLowerCase();
      const bot = deps.bot(botId);
      if (!email || !bot || botOwner(bot) !== email || !deps.teamSessionIsCurrent(email, auth.session.id)) return null;
    } else if (deps.cloudOwnerKey) {
      if (auth.kind !== "session" || !auth.scopes.includes("admin")) return null;
    } else if (!deps.localOwner(auth)) return null;
    return ownerKey(botId);
  }

  return {
    routes: createDraftReviewRoutes({ preferences, owner, fromDevice: deps.fromDevice }),
    owner, ownerKey, eligibleThread, fromDevice: deps.fromDevice,
    canManage: (auth: RequestAuth, botId: string, threadId: string) => owner(auth, botId, threadId) !== null,
    required: (botId: string) => preferences.required(botId, ownerKey(botId)),
    noteRequest: requests.note,
    isOwnerRequest(botId: string, threadId: string, line: { id: string; sendId?: string; text?: string }): boolean {
      const key = ownerKey(botId);
      return Boolean(key && eligibleThread(botId, threadId) && requests.has(key, threadId, line));
    },
  };
}
