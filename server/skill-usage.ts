import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { pathId, type IndexedSkill } from "./skill-match.ts";
import type { RuntimeEvent } from "../shared/runtime-events.ts";
import { RetiredTurnRegistry } from "./turn-dispatch-guard.ts";
import type { SkillListing } from "./skills.ts";

export type InvokedSkill = Pick<SkillListing, "name" | "importedAt" | "sha256">;
const key = (skill: InvokedSkill) => createHash("sha256").update(JSON.stringify([skill.name, skill.importedAt, skill.sha256])).digest("hex");
const path = (botId: string) => join(DATA_DIR, "skill-state", botId, "usage.json");
const counts = z.object({
  implicit: z.number().int().nonnegative().optional(),
  completed: z.number().int().nonnegative(),
  incomplete: z.number().int().nonnegative(),
});
const counters = z.record(z.string(), counts.extend({
  daily: z.record(z.string(), counts).optional(),
  lastUsedAt: z.number().int().nonnegative(),
}));

function read(botId: string): z.infer<typeof counters> {
  try {
    return counters.parse(JSON.parse(readFileSync(path(botId), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

export function usageForBot(botId: string) {
  try {
    const all = read(botId);
    return (skill: InvokedSkill) => {
      const { daily: _daily, ...usage } = all[key(skill)] ?? { completed: 0, incomplete: 0 };
      return usage;
    };
  } catch {
    return () => undefined;
  }
}

export function dailyUsageForBot(botId: string) {
  try {
    const all = read(botId);
    return (skill: InvokedSkill) => all[key(skill)]?.daily;
  } catch {
    return () => undefined;
  }
}

interface Invocation {
  botId: string;
  skills: InvokedSkill[];
  indexed?: IndexedSkill[];
  suggestion?: ReturnType<typeof import("./skill-match.ts").explainMatch>;
  implicit?: InvokedSkill[];
  at: number;
}

function record({ botId, skills, implicit = [], at }: Invocation, ok: boolean) {
  try {
    const all = read(botId);
    const explicit = new Set(skills.map(key));
    for (const id of new Set([...explicit, ...implicit.map(key)])) {
      const entry = all[id] ??= { completed: 0, incomplete: 0, lastUsedAt: 0 };
      const days = entry.daily ??= {};
      const date = new Date(at).toISOString().slice(0, 10);
      const day = days[date] ??= { completed: 0, incomplete: 0 };
      for (const row of [entry, day]) {
        if (!explicit.has(id)) row.implicit = (row.implicit ?? 0) + 1;
        row[ok ? "completed" : "incomplete"]++;
      }
      const cutoff = new Date(Math.max(entry.lastUsedAt, at) - 29 * 86400000).toISOString().slice(0, 10);
      for (const key of Object.keys(days)) if (key < cutoff) delete days[key];
      entry.lastUsedAt = Math.max(entry.lastUsedAt, at);
    }
    const recent = Object.entries(all).sort((a, b) => b[1].lastUsedAt - a[1].lastUsedAt).slice(0, 4096);
    writeFileAtomic(path(botId), JSON.stringify(Object.fromEntries(recent)), { mode: 0o600 });
  } catch {
    console.warn("Could not persist skill usage");
  }
}

export function createSkillUsageTracker(save = record, annotate?: (thread: string, turn: string, invocation: Invocation) => void) {
  const pending = new Map<string, Invocation>();
  const early = new Map<string, boolean>();
  const reads = new Map<string, { started: Map<string, string>; successful: Set<string> }>();
  const done = new RetiredTurnRegistry();
  const id = (thread: string, turn: string) => JSON.stringify([thread, turn]);
  function retain<T>(map: Map<string, T>, key: string, value: T) {
    map.set(key, value);
    if (map.size > 4096) map.delete(map.keys().next().value!);
  }
  function finish(thread: string, turn: string, invocation: Invocation, ok: boolean) {
    const k = id(thread, turn);
    const evidence = reads.get(k);
    reads.delete(k);
    const implicit = invocation.indexed?.filter(skill => evidence?.successful.has(skill.pathId));
    if (!invocation.skills.length && !implicit?.length) return;
    const usage = { ...invocation, implicit };
    save(usage, ok);
    annotate?.(thread, turn, usage);
  }
  return {
    observe(event: RuntimeEvent) {
      if (!event.turnId || !event.itemId || (event.type !== "item.started" && event.type !== "item.completed") || event.itemType !== "tool") return;
      const k = id(event.threadId, event.turnId);
      if (done.has(k) || early.has(k)) return;
      let evidence = reads.get(k);
      if (event.type === "item.completed") {
        const file = evidence?.started.get(event.itemId);
        if (event.ok && file && evidence && evidence.successful.size < 100) evidence.successful.add(file);
        evidence?.started.delete(event.itemId);
        return;
      }
      if (!/^(read|read_file|readfile)$/i.test(event.title ?? "") || !event.input?.includes("SKILL.md")) return;
      try {
        const args = JSON.parse(event.input);
        const file = args?.file_path ?? args?.path ?? args?.filePath;
        if (typeof file !== "string" || !file.endsWith("SKILL.md")) return;
        if (!evidence) {
          evidence = { started: new Map(), successful: new Set() };
          retain(reads, k, evidence);
        }
        if (evidence.started.size < 100) evidence.started.set(event.itemId, pathId(file));
      } catch {
        // A truncated tool preview cannot identify a skill reliably.
      }
    },
    bind(thread: string, turn: string, invocation: Invocation) {
      const k = id(thread, turn);
      if (done.has(k) || pending.has(k)) return;
      const outcome = early.get(k);
      if (outcome === undefined) return retain(pending, k, invocation);
      early.delete(k);
      done.retire(k);
      finish(thread, turn, invocation, outcome);
    },
    complete(thread: string, turn: string, ok: boolean) {
      const k = id(thread, turn);
      if (done.has(k) || early.has(k)) return;
      const invocation = pending.get(k);
      if (!invocation) return retain(early, k, ok);
      pending.delete(k);
      done.retire(k);
      finish(thread, turn, invocation, ok);
    },
  };
}
