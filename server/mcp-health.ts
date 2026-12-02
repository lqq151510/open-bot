// Whether each command MCP server starts, started the way a bot's AI would start it. One that does not start is left
// out of turns (an engine that mounts it anyway fails it on every session, and Claude Code then repeats the failure
// under every tool search), the person hears about it once, and it is tried again on its own. A bot's own server is
// checked for that bot; any other server starts the same for every bot on this computer, so one check stands for all.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

import { isMcpStartupIssue, type McpStartupIssue } from "../shared/mcp-startup.ts";
import { writeFileAtomic } from "./atomic.ts";
import type { McpServerSpec, StdioMcpSpec } from "./contracts.ts";

/** A server that did not start is tried again after this long; one that started is trusted this long. */
export const RECHECK_FAILED_MS = 30 * 60_000;
export const RECHECK_STARTED_MS = 6 * 60 * 60_000;
const CHECKS_AT_ONCE = 2;
/** The check of a server that is no bot's own. */
const EVERY_BOT = "*";

export interface McpStartCheck { ok: boolean; at: number; error?: string; startupIssue?: McpStartupIssue }
type McpStartResult = { ok: true } | { ok: false; error: string; startupIssue?: McpStartupIssue };
interface ServerHealth { key: string; checks: Record<string, McpStartCheck>; told?: string }
type Bot = { id: string; name: string };
type CommandServer = StdioMcpSpec & { bot?: string };

export interface McpHealthDeps {
  file: string;
  /** The enabled command servers, by name. */
  servers(): Record<string, CommandServer>;
  /** The bots whose turns start `name`. */
  users(name: string): Bot[];
  /** Starts the server as `botId`'s AI would and lists its tools. */
  start(name: string, server: StdioMcpSpec, botId: string): Promise<McpStartResult>;
  /** Says it to the person, once. */
  tell(text: string, about: Bot): void;
  now?(): number;
  healthChanged?(): void;
}

/** The server's identity for its checks: what runs, and the files its command line names, so a fix shows. */
export function startKey(server: StdioMcpSpec): string {
  const files = [server.command, ...server.args].filter((value) => isAbsolute(value)).map((path) => {
    try { const stat = statSync(path); return [path, stat.size, stat.mtimeMs]; } catch { return [path, null]; }
  });
  return createHash("sha256").update(JSON.stringify([server.command, server.args, Object.entries(server.env).sort(), files])).digest("hex").slice(0, 32);
}

/** A server's name as a tool's name in a sentence: "blender" is "Blender". */
export const toolLabel = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);
export const nameList = (names: readonly string[]) => names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** The one plain line about a server that does not start. */
export function offNotice(name: string, owner: Bot | null): string {
  return `${owner ? `${owner.name}'s ${toolLabel(name)} tool` : `The ${toolLabel(name)} tool`} doesn't start, so it's off for now. It comes back on its own once it starts.`;
}

function ownValue<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

export function createMcpHealth(deps: McpHealthDeps) {
  const now = deps.now ?? Date.now;
  const state: Record<string, ServerHealth> = Object.create(null);
  try {
    const saved: unknown = JSON.parse(readFileSync(deps.file, "utf8"));
    if (saved && typeof saved === "object" && !Array.isArray(saved)) Object.assign(state, saved);
  } catch {}
  const save = () => { try { writeFileAtomic(deps.file, JSON.stringify(state), { mode: 0o600 }); } catch (error) { console.warn("[mcp] could not save server checks:", error); } };
  const running = new Set<Promise<void>>();
  const latestChecks = new Map<string, { key: string; work: Promise<void> }>();
  const waiting: Array<() => void> = [];
  let active = 0;
  const slot = async <T,>(work: () => Promise<T>): Promise<T> => {
    if (active >= CHECKS_AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve));
    active += 1;
    try { return await work(); } finally { active -= 1; waiting.shift()?.(); }
  };

  const standsFor = (server: CommandServer, botId: string) => (server.bot ? botId : EVERY_BOT);
  const checkOf = (name: string, server: CommandServer, botId: string): McpStartCheck | undefined => {
    const health = ownValue(state, name);
    return health && health.key === startKey(server) ? ownValue(health.checks, standsFor(server, botId)) : undefined;
  };
  const due = (check: McpStartCheck | undefined) => !check || now() - check.at >= (check.ok ? RECHECK_STARTED_MS : RECHECK_FAILED_MS);
  const listing = (name: string): { offFor: string[]; startupIssue: McpStartupIssue } | undefined => {
    const server = ownValue(deps.servers(), name);
    if (!server) return undefined;
    const check = checkOf(name, server, server.bot ?? EVERY_BOT);
    if (check?.ok !== false) return undefined;
    const offFor = deps.users(name).filter((bot) => !server.bot || bot.id === server.bot).map((bot) => bot.id);
    if (!offFor.length) return undefined;
    const startupIssue = isMcpStartupIssue(check.startupIssue) ? check.startupIssue : "unknown";
    return { offFor, startupIssue };
  };
  const announceChange = (name: string, before: McpStartupIssue | undefined) => {
    if (!deps.healthChanged || before === listing(name)?.startupIssue) return;
    try { deps.healthChanged(); } catch {}
  };

  const record = (name: string, server: CommandServer, botId: string, key: string, result: McpStartResult) => {
    const before = deps.healthChanged ? listing(name)?.startupIssue : undefined;
    const previous = ownValue(state, name);
    const health = previous?.key === key && previous.checks ? previous : (state[name] = { key, checks: {} });
    const check = result.ok ? { ok: true, at: now() }
      : { ok: false, at: now(), error: result.error, ...(isMcpStartupIssue(result.startupIssue) ? { startupIssue: result.startupIssue } : {}) };
    health.checks = { ...health.checks, [standsFor(server, botId)]: check };
    const tell = !result.ok && health.told !== key;
    if (tell) health.told = key;
    save();
    announceChange(name, before);
    if (!tell) return;
    const about = deps.users(name).find((bot) => bot.id === botId) ?? deps.users(name)[0];
    if (about) deps.tell(offNotice(name, server.bot ? about : null), about);
  };

  const check = (name: string, server: CommandServer, botId: string): Promise<void> => {
    const id = `${name}\u0000${standsFor(server, botId)}`;
    const key = startKey(server);
    const pending = latestChecks.get(id);
    if (pending?.key === key) return pending.work;
    const isCurrent = () => {
      if (latestChecks.get(id)?.work !== work) return false;
      const current = ownValue(deps.servers(), name);
      return current && current.bot === server.bot && startKey(current) === key;
    };
    const work: Promise<void> = Promise.resolve()
      .then(() => slot(async () => isCurrent() ? deps.start(name, server, botId) : undefined))
      .catch(() => ({ ok: false as const, error: "It did not start." }))
      .then((result) => { if (result && isCurrent()) record(name, server, botId, key, result); })
      .finally(() => {
        running.delete(work);
        if (latestChecks.get(id)?.work === work) latestChecks.delete(id);
      });
    latestChecks.set(id, { key, work });
    running.add(work);
    return work;
  };

  const checkUsers = (name: string, force: boolean) => {
    const server = ownValue(deps.servers(), name);
    if (!server) return;
    for (const bot of deps.users(name)) {
      if (force || due(checkOf(name, server, bot.id))) void check(name, server, bot.id);
      if (!server.bot) return;
    }
  };

  return {
    /** Before a turn: waits for the first check of each of the bot's command servers, and starts any check due again in
     * the background, so a turn waits for a server at most once. */
    async prepare(botId: string, names: readonly string[]): Promise<void> {
      const servers = deps.servers(), first: Promise<void>[] = [];
      for (const name of names) {
        const server = ownValue(servers, name);
        if (!server) continue;
        const last = checkOf(name, server, botId);
        if (!last) first.push(check(name, server, botId));
        else if (due(last)) void check(name, server, botId);
      }
      await Promise.all(first);
    },
    /** `mounted` without the command servers that did not start. */
    usable<T extends McpServerSpec>(botId: string, mounted: Record<string, T>): Record<string, T> {
      const servers = deps.servers();
      return Object.fromEntries(Object.entries(mounted).filter(([name]) => {
        const server = ownValue(servers, name);
        return !server || checkOf(name, server, botId)?.ok !== false;
      }));
    },
    /** Which of `names` are left out of this bot's turns, with why. */
    off(botId: string, names: readonly string[]): Array<{ name: string; error: string }> {
      const servers = deps.servers();
      return names.flatMap((name) => {
        const server = ownValue(servers, name);
        const last = server ? checkOf(name, server, botId) : undefined;
        return last && !last.ok ? [{ name, error: last.error ?? "It did not start." }] : [];
      });
    },
    /** Which bots cannot use this server and the safe diagnosis for its current configuration. */
    listing,
    offFor: (name: string): string[] => listing(name)?.offFor ?? [],
    /** The bot's AI reported these did not connect: each is checked again now. */
    engineFailed(botId: string, names: readonly string[]): void {
      const servers = deps.servers();
      for (const name of names) {
        const server = ownValue(servers, name);
        if (server) void check(name, server, botId);
      }
    },
    /** A server was added, changed or turned on: checked again now. */
    changed(name: string): void {
      const before = deps.healthChanged ? listing(name)?.startupIssue : undefined;
      for (const id of latestChecks.keys()) if (id.startsWith(`${name}\u0000`)) latestChecks.delete(id);
      delete state[name];
      save();
      announceChange(name, before);
      checkUsers(name, true);
    },
    /** In the background, every enabled command server not checked yet. */
    checkAll(): void {
      for (const name of Object.keys(deps.servers())) checkUsers(name, false);
    },
    /** Settles once every check started so far has. */
    async settled(): Promise<void> {
      while (running.size) await Promise.all(running);
    },
  };
}

export type McpHealth = ReturnType<typeof createMcpHealth>;
