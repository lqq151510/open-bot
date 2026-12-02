import { MISSING_PRODUCT_PERMISSION } from "../../shared/connector-availability";
import type { ConnectorResult } from "@/lib/analytics-allowlist";
import type { ConnectorStatus } from "@/lib/connector-status";
import type { PendingAuthorization } from "@/lib/connector-oauth";

export const CONNECTOR_POLL_MS = 5_000;
export const CONNECTOR_POLL_TRIES = 24;

type PollResult = ConnectorResult | "missing_product_permission";
type ObserveAccount = (state: ConnectorStatus | undefined, tries?: number) => PollResult | null;
export type ConnectorAuthorization = PendingAuthorization & { observe: ObserveAccount };

function terminalResult(status?: string): PollResult | null {
  switch (status?.toUpperCase()) {
    case "ACTIVE": return "connected";
    case "EXPIRED": return "expired";
    case "FAILED": return "failed";
    case MISSING_PRODUCT_PERMISSION: return "missing_product_permission";
    default: return null;
  }
}

/** How the Connect that started from `before` ended, judged on the account it added: an older working account, or one
 * left from an abandoned attempt, says nothing about it. Without an account list, only the app turning connected counts. */
export function watchConnectorAccount(before: ConnectorStatus | undefined, accountId?: string): ObserveAccount {
  const known = new Map((before?.accounts ?? []).map(account => [account.id, account.status.toUpperCase()]));
  let target = accountId;
  let ambiguous = false;
  let result: PollResult | null = null;
  return (state, tries = 0) => {
    if (result) return result;
    const accounts = state?.accounts ?? [];
    if (!target && !ambiguous && accounts.length) {
      const added = accounts.filter(account => !known.has(account.id));
      const candidates = added.length ? added : accounts.filter(account => account.status.toUpperCase() !== known.get(account.id)
        && /^(active|initiated|initializing|pending|missing_product_permission)$/i.test(account.status));
      ambiguous = candidates.length > 1;
      if (candidates.length === 1) target = candidates[0]!.id;
    }
    if (target) result = terminalResult(accounts.find(account => account.id === target)?.status);
    else if (!ambiguous && !known.size && !accounts.length) {
      if (state?.status === MISSING_PRODUCT_PERMISSION && before?.status !== state.status) result = "missing_product_permission";
      else if (state?.connected === true && before?.connected !== true) result = "connected";
    }
    return result ?? (tries >= CONNECTOR_POLL_TRIES ? "timed_out" : null);
  };
}

export function unsettledAuthorizations(current: Record<string, ConnectorAuthorization>, services: Record<string, ConnectorStatus>,
  currentGeneration: (slug: string) => boolean): Record<string, ConnectorAuthorization> {
  const settled = Object.keys(current).filter(slug => currentGeneration(slug) && current[slug]!.observe(services[slug]));
  if (!settled.length) return current;
  return Object.fromEntries(Object.entries(current).filter(([slug]) => !settled.includes(slug)));
}

/** Polls one app after Connect until it ends; `onEnd` runs at most once, and never after `stop()`. */
export function pollConnector(
  observe: ObserveAccount,
  read: () => Promise<ConnectorStatus | undefined>,
  onEnd: (result: PollResult) => void,
): () => void {
  let tries = 0;
  let ended = false;
  const stop = () => {
    ended = true;
    clearInterval(timer);
  };
  const timer = setInterval(() => {
    void read().then((state) => {
      if (ended) return;
      const result = observe(state, ++tries);
      if (!result) return;
      stop();
      onEnd(result);
    });
  }, CONNECTOR_POLL_MS);
  return stop;
}
