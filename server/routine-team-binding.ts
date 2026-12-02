import { z } from "zod";

const id = z.string().min(1).max(512);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const routineTeamBinding = z.object({
  teamId: id, personKey: z.string().regex(/^p_[\w-]{22}$/), membershipId: id, generation: id, ownerRevision: z.number().int().nonnegative(),
  threadId: id, definition: hash, installation: hash.optional(),
  accounts: z.object({ gmail: hash.optional(), googlecalendar: hash.optional() }).default({}),
});
export type RoutineTeamBinding = z.infer<typeof routineTeamBinding>;
export type RoutineAccountSnapshot = Omit<RoutineTeamBinding, "definition">;

export function requireRoutineOwner(allowed: boolean, discard?: () => void): void {
  if (allowed) return;
  discard?.();
  throw Object.assign(new Error("Only the original owner can change this app watch in its original team and private chat."), { status: 403 });
}
