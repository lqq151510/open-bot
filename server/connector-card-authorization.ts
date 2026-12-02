import { randomUUID } from "node:crypto";
import type { ConnectorCardData } from "../shared/connector-card.ts";
import { commandReceipt, runCommand } from "./commands.ts";
import { MISSING_PRODUCT_PERMISSION } from "../shared/connector-availability.ts";
import { googleProductScope } from "./composio-account-state.ts";
import { redactSecretsInText } from "./redact.ts";

interface Account { id: string; alias?: string; status: string }
interface Service { connected?: boolean; pending?: boolean; status?: string; accounts?: Account[] }
interface Attempt { accountId?: string; replacing?: boolean; before?: { connected?: boolean; ids: string[] } }
type Result = { url: string; accountId?: string };
const receiptKind = "connector.card-authorization";
const active = (status?: string) => /^active$/i.test(status ?? "");
const pending = (status?: string) => /^(initiated|initializing|pending)$/i.test(status ?? "");
const unavailable = (message: string) => Object.assign(new Error(message), { status: 409 });

function accountState(account?: Account): Service {
  return { connected: active(account?.status), pending: pending(account?.status), status: account?.status ?? "not_connected" };
}

function observedAccount(card: ConnectorCardData): string | null | undefined {
  return card.authorizationAttempt ? commandReceipt<string | null>(receiptKind + ".account", card.authorizationAttempt)?.result : undefined;
}

function attemptState(service: Service | undefined, card: ConnectorCardData, attempt: Attempt | undefined): Service {
  const accounts = service?.accounts ?? [];
  const target = attempt?.accountId ?? observedAccount(card);
  if (target) return accountState(accounts.find(row => row.id === target));
  if (target === null) return accountState();
  const alias = !attempt?.replacing && card.alias?.toLowerCase();
  const matches = alias ? accounts.filter(row => row.alias?.trim().toLowerCase() === alias) : accounts;
  const before = attempt?.before;
  if (!before) return alias ? accountState(matches[0]) : service ?? {};
  if (!accounts.length) return !alias && !before.ids.length && before.connected === false ? service ?? {} : accountState();
  if (before.connected === undefined || !card.authorizationAttempt) return accountState();
  const fresh = matches.filter(row => !before.ids.includes(row.id));
  if (!fresh.length) return accountState();
  const picked = runCommand({ kind: receiptKind + ".account", key: card.authorizationAttempt }, () => fresh.length === 1 ? fresh[0]!.id : null);
  return accountState(accounts.find(row => row.id === picked));
}

export function createConnectorCardAuthorization(deps: {
  current(bot: string, thread: string, id: string): { connector?: ConnectorCardData } | null | undefined;
  patch(thread: string, id: string, card: ConnectorCardData): void;
  status(slug: string): Promise<Service | undefined>;
  authorize(slug: string, alias: string | undefined, reconnectAccountId?: string): Promise<Result>;
  resume(thread: string, key: string): unknown;
}) {
  const starting = new Set<string>();
  const current = (bot: string, thread: string, id: string, attempt?: string, includeStopped = false) => {
    const card = deps.current(bot, thread, id)?.connector;
    return card && !card.dismissed && !card.superseded && (includeStopped || !card.stopped) && card.authorizationAttempt === attempt ? card : undefined;
  };
  const receipt = (card: ConnectorCardData) => card.authorizationAttempt
    ? commandReceipt<Attempt>(receiptKind, card.authorizationAttempt)?.result : undefined;
  async function check(bot: string, thread: string, id: string, card: ConnectorCardData) {
    const attempt = receipt(card);
    if (card.authorizationAttempt && !attempt) {
      const live = current(bot, thread, id, card.authorizationAttempt, true);
      if (!live) return { connected: false, pending: false };
      if (starting.has(id)) return { connected: false, pending: true, status: "INITIATED" };
      if (live.status === "authorizing" && !live.stopped) deps.patch(thread, id, { ...live, status: "required" });
      return { connected: false, pending: false, status: live.status === "failed" ? "FAILED" : "not_connected" };
    }
    const service = await deps.status(card.slug);
    const live = current(bot, thread, id, card.authorizationAttempt, true);
    if (!live) return { connected: false, pending: false };
    const state = attemptState(service, live, attempt);
    const missing = state.status === MISSING_PRODUCT_PERMISSION;
    const failed = missing || /failed|expired|revoked|error/i.test(state.status ?? "");
    const next: ConnectorCardData = { ...live, status: state.connected ? "connected" : failed ? "failed" : "authorizing",
      errorCode: missing ? "missing_product_permission" : undefined,
      error: missing ? `Reconnect ${live.label} and select its product permission.` : failed ? `Connection ${state.status}` : undefined };
    if (live.status !== next.status || live.error !== next.error || live.errorCode !== next.errorCode) deps.patch(thread, id, next);
    if (state.connected && !live.stopped) deps.resume(thread, live.resumeKey);
    return { connected: Boolean(state.connected), pending: Boolean(state.pending), status: state.status };
  }
  const checks = new Map<string, ReturnType<typeof check>>();
  return {
    async start(bot: string, thread: string, id: string, card: ConnectorCardData, alias?: string): Promise<Result> {
      if (starting.has(id) || !current(bot, thread, id, card.authorizationAttempt)) throw unavailable("This connection request is no longer available.");
      const previous = receipt(card);
      const previousAccount = card.errorCode === "missing_product_permission" ? previous?.accountId ?? observedAccount(card) ?? undefined
        : card.authorizationAttempt && !previous ? commandReceipt<string>(receiptKind + ".repair", card.authorizationAttempt)?.result : undefined;
      const authorizationAttempt = randomUUID();
      starting.add(id);
      try {
        if (previousAccount) runCommand({ kind: receiptKind + ".repair", key: authorizationAttempt }, () => previousAccount);
        deps.patch(thread, id, { ...card, alias, authorizationAttempt, status: "authorizing", error: undefined, errorCode: undefined });
        const needsBaseline = Boolean(googleProductScope(card.slug));
        const source = needsBaseline ? await deps.status(card.slug).catch(() => undefined) : undefined;
        if (!current(bot, thread, id, authorizationAttempt)) throw unavailable("This connection request ended before sign-in started.");
        const started = await deps.authorize(card.slug, previousAccount ? undefined : alias, previousAccount);
        if (current(bot, thread, id, authorizationAttempt)?.status !== "authorizing") throw unavailable("This connection request ended before sign-in returned.");
        const attempt: Attempt = started.accountId ? { accountId: started.accountId } : needsBaseline
          ? { replacing: Boolean(previousAccount), before: { connected: source?.connected, ids: (source?.accounts ?? []).map(row => row.id) } } : {};
        runCommand({ kind: receiptKind, key: authorizationAttempt }, () => attempt);
        return started;
      } catch (error) {
        const live = current(bot, thread, id, authorizationAttempt);
        if (live) {
          const detail = error instanceof Error ? error.message : "Sign-in could not start.";
          const errorText = redactSecretsInText(detail).replace(/https?:\/\/[^\s)]+/gi, "[link]").slice(0, 180);
          deps.patch(thread, id, { ...live, status: "failed", error: errorText });
        }
        throw error;
      } finally { starting.delete(id); }
    },
    check(bot: string, thread: string, id: string, card: ConnectorCardData) {
      const key = JSON.stringify([thread, id, card.authorizationAttempt]);
      const activeCheck = checks.get(key);
      if (activeCheck) return activeCheck;
      const response = check(bot, thread, id, card).finally(() => checks.delete(key));
      checks.set(key, response);
      return response;
    },
  };
}
