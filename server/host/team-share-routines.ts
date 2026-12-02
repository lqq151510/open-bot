import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { atLeast, sharedLevel, type BotAccess } from "../../shared/bot-access.ts";
import { botOwner } from "../../shared/bot-owner.ts";
import { writeFileAtomic } from "../atomic.ts";
import { accessOf } from "../bot-visibility.ts";
import { CLOUD_NOBODY_KEY } from "../cloud-sharing.ts";
import { personKey } from "../person-key.ts";
import type { Routine, RoutineManager } from "../routines.ts";
import { conversationLanguage, serverLine } from "../server-lines.ts";
import type { BotRecord, Store, TaskRecord } from "../store.ts";

const plansSchema = z.record(z.string(), z.object({ key: z.string().uuid(), botCreatedAt: z.number(), owner: z.string(), routines: z.array(z.string()) }));
type Plan = z.infer<typeof plansSchema>[string];

export interface TeamShareRoutinesDeps {
  file: string;
  store: Pick<Store, "bots" | "bot" | "tasks" | "taskByThread" | "appendMessage" | "patchTask">;
  routines(): Pick<RoutineManager, "listRoutines" | "update" | "approvalCreator"> | null;
  people(): readonly { email: string }[];
  writer(routineId: string): string | undefined;
  privateTo(threadId: string): string | null;
}

export function createTeamShareRoutines(deps: TeamShareRoutinesDeps) {
  const { store } = deps;
  const plans = new Map<string, Plan>();
  try {
    for (const [botId, plan] of Object.entries(plansSchema.parse(JSON.parse(readFileSync(deps.file, "utf8"))))) plans.set(botId, plan);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("team share: could not load routine notices", error); }
  const save = (next: Map<string, Plan>) => writeFileAtomic(deps.file, JSON.stringify(Object.fromEntries(next)), { mode: 0o600 });
  const forget = (botId: string) => { const next = new Map(plans); if (next.delete(botId)) { save(next); plans.delete(botId); } };
  const shared = (access: BotAccess, owner: string) => atLeast(access.everyone, "chat") ||
    deps.people().some(({ email }) => email !== owner && atLeast(sharedLevel(access, email), "chat"));
  const ownTask = (task: TaskRecord | undefined, person: string): task is TaskRecord => Boolean(task && !task.outside && !task.routineRunId && deps.privateTo(task.threadId) === person);
  const sameOwner = (bot: BotRecord, plan: Plan) => !bot.defaultBot && bot.createdAt === plan.botCreatedAt && botOwner(bot) === plan.owner;
  const personal = (routine: Routine, botId: string, person: string, creator: string | undefined) => {
    if (routine.botId !== botId || routine.target !== "bot") return false;
    const writer = deps.writer(routine.id);
    const fromOwnChat = routine.sourceThreadId && creator === person && (writer === undefined || writer === CLOUD_NOBODY_KEY);
    return Boolean(writer === person || fromOwnChat) &&
      [routine.sourceThreadId, routine.resultsThreadId].every((id) => !id || ownTask(store.taskByThread(botId, id), person));
  };

  function deliver(bot: BotRecord, plan: Plan): void {
    if (!sameOwner(bot, plan) || !shared(accessOf(bot), plan.owner)) return;
    const person = personKey({ id: "", email: plan.owner });
    const ownBot = store.bots.find((candidate) => candidate.defaultBot?.person === plan.owner && !candidate.hidden);
    const routines = deps.routines()?.listRoutines() ?? [];
    const choices = routines.filter((routine) => plan.routines.includes(routine.id)).flatMap((routine) =>
      [routine.sourceThreadId, routine.resultsThreadId].map((id) => id ? store.taskByThread(bot.id, id) : undefined));
    const ownChat = [...choices, ...store.tasks(bot.id)].find((task) => ownTask(task, person));
    const target = ownChat ? { botId: bot.id, task: ownChat } : ownBot && { botId: ownBot.id, task: store.tasks(ownBot.id).find((task) => ownTask(task, person)) };
    if (!target?.task) return;
    const threadId = target.task.threadId;
    const text = serverLine(conversationLanguage(threadId), "server.runs.pausedOnTeamShare", { bot: bot.name });
    store.appendMessage(threadId, { role: "bot", kind: "text", text }, { kind: "team-share.routines-paused", key: plan.key });
    store.patchTask(target.botId, threadId, { unread: true });
    forget(bot.id);
  }

  return {
    prepare(bot: BotRecord, next: BotAccess): ((updated: BotRecord) => void) | undefined {
      const owner = botOwner(bot);
      if (!owner || bot.defaultBot || !deps.people().some(({ email }) => email === owner)) return;
      const existing = plans.get(bot.id);
      if (!shared(next, owner)) return;
      const previous = existing && sameOwner(bot, existing) ? existing : undefined;
      if (shared(accessOf(bot), owner)) return previous ? (updated) => deliver(updated, previous) : undefined;
      const manager = deps.routines();
      const person = personKey({ id: "", email: owner });
      const active = manager?.listRoutines().filter((routine) => routine.enabled && personal(routine, bot.id, person, manager.approvalCreator(routine.id))) ?? [];
      if (!previous && !active.length) return;
      const plan = { key: previous?.key ?? randomUUID(), botCreatedAt: bot.createdAt, owner,
        routines: [...new Set([...(previous?.routines ?? []), ...active.map((routine) => routine.id)])] };
      if (!previous || plan.routines.length > previous.routines.length) { save(new Map(plans).set(bot.id, plan)); plans.set(bot.id, plan); }
      for (const routine of active) manager!.update(routine.id, { enabled: false });
      return (updated) => deliver(updated, plan);
    },
    recover(): void {
      for (const [botId, plan] of plans) {
        const bot = store.bot(botId);
        try {
          if (!bot || !sameOwner(bot, plan)) forget(botId);
          else deliver(bot, plan);
        } catch (error) { console.warn("team share: could not recover a routine notice", error); }
      }
    },
  };
}

export type TeamShareRoutines = ReturnType<typeof createTeamShareRoutines>;
