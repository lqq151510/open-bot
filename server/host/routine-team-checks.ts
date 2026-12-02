import { createHash } from "node:crypto";
import { atLeast } from "../../shared/bot-access.ts";
import { botOwner } from "../../shared/bot-owner.ts";
import { connectorAccessDecision } from "../../shared/connector-scopes.ts";
import { connectorCallsIn } from "../../shared/outbound.ts";
import { accessOf } from "../bot-visibility.ts";
import * as composio from "../composio.ts";
import type { AppConfig } from "../config.ts";
import { CALENDARS_TOOL, CALENDAR_LIST_TOOL, GMAIL_FETCH_TOOL, GMAIL_PROFILE_TOOL, createConnectedReads, type ReadApp } from "../connected-reads.ts";
import { evaluateConnectorTools } from "../connector-verdict.ts";
import { personKey } from "../person-key.ts";
import type { Routine, RoutineManager, RoutineRun } from "../routines.ts";
import type { RoutineAccountSnapshot, RoutineTeamBinding } from "../routine-team-binding.ts";
import type { Store } from "../store.ts";
import type { BrokerAccess } from "../team-connections.ts";
import type { RoutineReadSources } from "./routine-checks.ts";

const toolsFor: Record<ReadApp, readonly string[]> = {
  gmail: [GMAIL_FETCH_TOOL, GMAIL_PROFILE_TOOL], googlecalendar: [CALENDARS_TOOL, CALENDAR_LIST_TOOL],
};
const probes = Object.keys(toolsFor) as ReadApp[];
type SaveTarget = Pick<Routine, "botId" | "checks" | "deliver" | "sourceThreadId" | "resultsThreadId"> & { target?: Routine["target"] };
const wanted = (r: SaveTarget, app: ReadApp) => r.checks?.includes(app === "gmail" ? "mail" : "calendar") === true;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const sourceKey = (b: RoutineTeamBinding) => digest(JSON.stringify([b.teamId, b.personKey, b.generation, b.ownerRevision,
  b.membershipId, b.installation, b.threadId, b.accounts.gmail, b.accounts.googlecalendar]));
export const teamCheckSource = (run: Pick<RoutineRun, "checkKey">) => /^chk-([a-f0-9]{64})-/.exec(run.checkKey ?? "")?.[1];
const definition = (r: Routine) => digest(JSON.stringify([r.id, r.botId, r.name, r.prompt, r.target, r.runOn, r.access, r.deliver,
  r.checks, r.modelSelection, r.attachments, r.continuity]));
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

interface Deps {
  teamId: string;
  cfg: AppConfig;
  store: Pick<Store, "bot" | "botGeneration" | "taskByThread" | "tasks">;
  manager(): Pick<RoutineManager, "checkTeamBinding"> | null;
  privateTo(threadId: string): string | null;
  membershipId(email: string): string | null;
  access(person: string): BrokerAccess | null;
  personApps(): readonly string[];
  allowed(slug: string): boolean;
}

export function createRoutineTeamChecks(deps: Deps) {
  const { store } = deps;
  const ownChat = (botId: string, threadId: string, owner: string) => {
    const task = store.taskByThread(botId, threadId);
    return Boolean(task && !task.outside && !task.routineRunId && !task.sharedChat && deps.privateTo(threadId) === owner);
  };
  function identity(r: SaveTarget) {
    const bot = store.bot(r.botId), email = bot && botOwner(bot);
    if (!bot || bot.hidden || !email || r.target && r.target !== "bot" || r.deliver === "brief") return null;
    const sharing = accessOf(bot);
    if (!bot.defaultBot?.person && (atLeast(sharing.everyone, "chat") || Object.entries(sharing.people).some(([who, level]) => who !== email && atLeast(level, "chat")))) return null;
    const membershipId = deps.membershipId(email), generation = store.botGeneration(bot.id);
    return membershipId && generation ? { personKey: personKey({ id: "", email }), membershipId, generation, ownerRevision: bot.ownerRevision ?? 0 } : null;
  }
  function ownerChat(r: SaveTarget, person: string | undefined) {
    const member = identity(r);
    if (!member || person !== member.personKey) return;
    const threadId = r.sourceThreadId ?? r.resultsThreadId ?? store.tasks(r.botId).find(t => ownChat(r.botId, t.threadId, person))?.threadId;
    if (!threadId || !ownChat(r.botId, threadId, person) || r.resultsThreadId && r.resultsThreadId !== threadId) return;
    return { teamId: deps.teamId, ...member, threadId };
  }
  const sameOwner = (owner: ReturnType<typeof ownerChat>, b: RoutineAccountSnapshot) => Boolean(owner &&
    owner.teamId === b.teamId && owner.threadId === b.threadId && owner.personKey === b.personKey &&
    owner.generation === b.generation && owner.membershipId === b.membershipId && owner.ownerRevision === b.ownerRevision);
  async function capture(r: SaveTarget, person: string | undefined): Promise<RoutineAccountSnapshot | undefined> {
    if (!Array.isArray(r.checks) || !probes.some(app => wanted(r, app))) return;
    const owner = ownerChat(r, person);
    if (!owner) return;
    const access = deps.access(owner.personKey);
    const apps = probes.filter(app => wanted(r, app) && deps.personApps().includes(app));
    const accounts: RoutineAccountSnapshot["accounts"] = {};
    if (!access || !apps.length) return { ...owner, accounts };
    const installation = composio.connectorToolsIdentity(deps.cfg, access);
    const states = await composio.connectionStatus(deps.cfg, apps, access).catch(() => null);
    for (const app of apps) {
      const state = states?.[app], rows = state?.accounts?.filter(row => /^active$/i.test(row.status));
      if (state?.connected && rows?.length === 1 && rows[0]?.id) accounts[app] = digest(rows[0].id);
    }
    return { ...owner, installation, accounts };
  }
  function bind(r: Routine, person: string | undefined, saved?: RoutineAccountSnapshot): RoutineTeamBinding | undefined {
    if (!r.checkTeamBinding && !(Array.isArray(r.checks) && probes.some(app => wanted(r, app)))) return;
    const owner = ownerChat(r, person);
    if (!owner) return;
    if (r.checkTeamBinding && !sameOwner(owner, r.checkTeamBinding) || saved && !sameOwner(owner, saved)) return;
    const access = deps.access(owner.personKey);
    if (saved?.installation && (!access || composio.connectorToolsIdentity(deps.cfg, access) !== saved.installation)) return;
    return { ...owner, definition: definition(r), accounts: { ...saved?.accounts }, ...(saved?.installation ? { installation: saved.installation } : {}) };
  }
  function current(r: Routine, binding: RoutineTeamBinding): BrokerAccess | null {
    const member = identity(r);
    if (!member || binding.teamId !== deps.teamId || binding.personKey !== member.personKey || binding.membershipId !== member.membershipId ||
      binding.generation !== member.generation || binding.ownerRevision !== member.ownerRevision || binding.definition !== definition(r) ||
      r.sourceThreadId !== binding.threadId || r.resultsThreadId !== binding.threadId || !ownChat(r.botId, binding.threadId, member.personKey)) return null;
    const access = deps.access(member.personKey);
    return access && composio.connectorToolsIdentity(deps.cfg, access) === binding.installation ? access : null;
  }
  function sources(r: Routine): RoutineReadSources | null {
    const binding = r.checkTeamBinding;
    if (!binding || !current(r, binding)) return null;
    const allowed = (app: ReadApp, slug: string) => {
      const bot = store.bot(r.botId);
      return Boolean(bot && bot.composio !== false && wanted(r, app) && deps.personApps().includes(app) && deps.allowed(slug) &&
        connectorAccessDecision(bot.connectorScopes, [{ slug }], probes).ok && evaluateConnectorTools([slug], bot.connectorTools, probes).allowed);
    };
    const active = () => {
      const live = deps.manager()?.checkTeamBinding(r.id);
      if (!live || live.definition !== binding.definition || sourceKey(live) !== sourceKey(binding)) return null;
      return current(r, binding);
    };
    const mayRead = (app: ReadApp) => Boolean(binding.accounts[app] && active()) && toolsFor[app].every(slug => allowed(app, slug));
    const selected: Partial<Record<ReadApp, string>> = {};
    const reads = createConnectedReads({
      connected: async () => {
        for (const app of probes) delete selected[app];
        const access = active(), apps = probes.filter(mayRead);
        if (!access || !apps.length) return { gmail: false, googlecalendar: false };
        const services = await composio.connectionStatus(deps.cfg, apps, access);
        const available = { gmail: false, googlecalendar: false };
        for (const app of apps) {
          const match = services[app]?.accounts?.find(row => /^active$/i.test(row.status) && row.id && digest(row.id) === binding.accounts[app]);
          if (services[app]?.connected !== true || !match || !mayRead(app)) continue;
          selected[app] = match.id;
          available[app] = true;
        }
        return available;
      },
      accounts: async () => selected,
      relay: async (payload, session, signal) => {
        const frame = record(payload), params = record(frame?.params);
        const calls = frame?.method === "tools/call" && typeof params?.name === "string" ? connectorCallsIn(params.name, params.arguments) : [];
        const access = active();
        const permitted = () => {
          if (!access || !active()) return false;
          if (frame?.method === "initialize" || frame?.method === "notifications/initialized") return probes.some(app => selected[app] && mayRead(app));
          if (calls.length !== 1) return false;
          const slug = calls[0]!.slug, app = probes.find(app => toolsFor[app].includes(slug));
          const items = record(params?.arguments)?.tools;
          return Boolean(app && selected[app] && mayRead(app) && Array.isArray(items) && items.length === 1 && record(items[0])?.account === selected[app]);
        };
        const check = () => { if (!permitted()) throw new Error("This private routine connection is unavailable."); };
        check();
        const reply = await composio.relayMcp(deps.cfg, payload as never, session, check, signal, access!);
        check();
        return reply;
      },
    });
    return { key: sourceKey(binding), reads, mayRead, visibleRun: run => run.botId === r.botId && run.sourceThreadId === binding.threadId && run.resultsThreadId === binding.threadId };
  }
  return {
    bind, capture, sources,
    mayReport(run: RoutineRun) {
      const key = teamCheckSource(run), binding = deps.manager()?.checkTeamBinding(run.routineId);
      if (!binding) return !key;
      return (!key || key === sourceKey(binding)) && run.resultsThreadId === binding.threadId && run.sourceThreadId === binding.threadId &&
        (!run.threadId || deps.privateTo(run.threadId) === binding.personKey) && sameOwner(ownerChat(run, binding.personKey), binding);
    },
    mayTest(r: Routine, person: string | undefined, threadId?: string) {
      return Boolean(r.checkTeamBinding && (!threadId || threadId === r.checkTeamBinding.threadId) &&
        sameOwner(ownerChat(r, person), r.checkTeamBinding));
    },
    mayDispatch(r: Routine, run: RoutineRun) {
      const binding = r.checkTeamBinding, reader = sources(r);
      if (!binding || !reader || !reader.visibleRun(run) || !run.checkKey?.startsWith(`chk-${reader.key}-`) ||
        run.threadId && deps.privateTo(run.threadId) !== binding.personKey) return false;
      const pinned = probes.filter(app => binding.accounts[app] && wanted(r, app));
      return pinned.length > 0 && pinned.every(reader.mayRead);
    },
  };
}
