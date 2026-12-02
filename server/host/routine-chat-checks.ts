import type { RoutineRequestOperation } from "../../shared/routine-request.ts";
import { routineHasPrivateSource } from "../bot-visibility.ts";
import { commandReceipt, runCommand } from "../commands.ts";
import type { Routine } from "../routines.ts";
import type { RoutineAccountSnapshot } from "../routine-team-binding.ts";
import type { createRoutineTeamChecks } from "./routine-team-checks.ts";

export async function captureChatChecks(operation: RoutineRequestOperation, source: { botId: string; threadId: string; person?: string },
  existing: Routine | false | undefined, ownerTurn: () => boolean, team: ReturnType<typeof createRoutineTeamChecks> | undefined) {
  const checks = operation.action === "create" ? operation.routine.checks : operation.action === "update" ? operation.changes.checks : undefined;
  const previous = existing || undefined;
  const privateChecks = (checks ?? previous?.checks)?.some(check => check === "mail" || check === "calendar");
  if (!privateChecks && !previous?.checks?.some(check => check === "mail" || check === "calendar")) return;
  if (operation.forBot || !ownerTurn()) throw Object.assign(new Error("Manage connected-app checks in your own private chat with this bot."), { status: 403 });
  if (!team || (!checks?.length && operation.action !== "resume")) return;
  const snapshot = await team.capture({ ...previous, botId: source.botId, checks: checks ?? previous?.checks, sourceThreadId: source.threadId }, source.person);
  if (!snapshot || !ownerTurn()) throw Object.assign(new Error("This app check needs the bot owner's private chat and team connection."), { status: 403 });
  return snapshot;
}

export function chatRoutineVisibility(context: { from: { id: string }; threadId: string; guestDriven: boolean; outsideDriven(): boolean },
  inTeam: boolean, privateThread: (id: string) => string | null, personalSource: (routine: Routine) => boolean) {
  return (routine: Routine): boolean => {
    const source = routine.sourceThreadId;
    if (!routineHasPrivateSource(routine) && !(inTeam && source && privateThread(source))) return true;
    if (!source || routine.botId !== context.from.id || context.guestDriven || context.outsideDriven()) return false;
    return inTeam ? source === context.threadId && Boolean(privateThread(source)) : personalSource(routine);
  };
}

const undoKey = (card: { requestId: string; threadId: string; botId: string }) => ({
  kind: "routine.check-undo", key: JSON.stringify([card.botId, card.threadId, card.requestId]),
});

export function saveCheckUndo(card: Parameters<typeof undoKey>[0], snapshot: RoutineAccountSnapshot): void {
  runCommand(undoKey(card), () => snapshot);
}

export function readCheckUndo(card: Parameters<typeof undoKey>[0]): RoutineAccountSnapshot | undefined {
  const { kind, key } = undoKey(card);
  return commandReceipt<RoutineAccountSnapshot>(kind, key)?.result;
}
