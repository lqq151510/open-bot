import { z } from "zod";
import { MISSING_PRODUCT_PERMISSION } from "../shared/connector-availability.ts";

const products = new Map([
  ["googledocs", { scope: "documents", name: "Google Docs" }],
  ["googlesheets", { scope: "spreadsheets", name: "Google Sheets" }],
  ["googleslides", { scope: "presentations", name: "Google Slides" }],
]);

export function googleProductScope(toolkit: string): string | undefined {
  const product = products.get(toolkit);
  return product && `https://www.googleapis.com/auth/${product.scope}`;
}

/** Composio v3.1 returns the provider's OAuth scope in state.val.scope. requested_scopes describes the consent request. */
export const accountGrantSchema = z.object({
  authScheme: z.string().optional(),
  val: z.object({
    scope: z.union([z.string(), z.array(z.string())]).nullish().catch(undefined),
    status: z.string().optional(),
  }).optional(),
}).nullish().catch(undefined);

export function hasGoogleProductScope(toolkit: string, value: unknown): boolean | undefined {
  const expected = googleProductScope(toolkit);
  const values = typeof value === "string" ? [value] : value;
  if (!expected || !Array.isArray(values) || !values.every((item): item is string => typeof item === "string")) return undefined;
  const scopes = values.flatMap(item => item.split(/[\s,]+/)).filter(Boolean);
  if (scopes.some(scope => scope === expected || scope === expected + ".readonly")) return true;
  // Composio masks short credential values as REDACTED and longer ones as their first four characters plus "...".
  const masked = scopes.some(scope => /^(?:[[<{«*]*(?:redacted|masked)\b|[*•]+$)|(?:\.{3}|…)$/i.test(scope));
  return masked ? undefined : false;
}

export function accountStatus(toolkit: string, account: { status?: string; state?: z.infer<typeof accountGrantSchema> }): string {
  const status = account.status || "UNKNOWN";
  const val = account.state?.val;
  if (!/^active$/i.test(status) || account.state?.authScheme !== "OAUTH2" || (val?.status && !/^active$/i.test(val.status))) return status;
  return hasGoogleProductScope(toolkit, val?.scope) === false ? MISSING_PRODUCT_PERMISSION : status;
}

export interface ConnectedAccountSummary {
  id: string;
  alias?: string;
  status: string;
}

export const printableAliasSchema = z.string().min(1).max(64).refine((value) => {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined || codePoint < 32 || codePoint === 127) return false;
  }
  return true;
});

export function productReconnectAlias(toolkit: string, original: ConnectedAccountSummary | undefined, accounts: readonly ConnectedAccountSummary[]): string {
  const parsed = printableAliasSchema.safeParse(original?.alias?.trim());
  const previous = parsed.success ? parsed.data : undefined;
  const label = previous && !/^omb-retry-[\da-f-]{36}$/i.test(previous) ? previous : products.get(toolkit)?.name ?? toolkit;
  const base = label.replace(/ \(\d+\)$/, "") || label;
  const used = new Set(accounts.map(account => account.alias?.trim().toLowerCase()));
  for (let index = 2; ; index++) {
    const suffix = ` (${index})`;
    const prefix = base.slice(0, 64 - suffix.length).replace(/[\uD800-\uDBFF]$/u, "").trimEnd();
    const alias = prefix + suffix;
    if (!used.has(alias.toLowerCase())) return alias;
  }
}

export interface ConnectorServiceState {
  connected: boolean;
  pending: boolean;
  status: string;
  accounts: ConnectedAccountSummary[];
}

const accountId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export function validAccountId(id: unknown): id is string {
  return typeof id === "string" && accountId.test(id);
}

export function serviceStateFromAccounts(accounts: ConnectedAccountSummary[]): ConnectorServiceState {
  const active = accounts.find(account => /^active$/i.test(account.status));
  const pending = accounts.find(account => /^(initiated|initializing|pending)$/i.test(account.status));
  const partial = accounts.find(account => account.status === MISSING_PRODUCT_PERMISSION);
  return {
    connected: Boolean(active),
    pending: Boolean(pending),
    status: (active ?? pending ?? partial ?? accounts[0])?.status ?? "not_connected",
    accounts: accounts.map(({ id, alias, status }) => ({ id, ...(alias ? { alias } : {}), status })),
  };
}

type ToolkitStatus = { is_no_auth?: boolean; connected_account?: { id?: string; status?: string } | null };
export function serviceStateWithToolkit(accounts: ConnectedAccountSummary[], toolkit?: ToolkitStatus): ConnectorServiceState {
  const selected = toolkit?.connected_account;
  const merged = selected && validAccountId(selected.id) && !accounts.some(account => account.id === selected.id)
    ? [...accounts, { id: selected.id, status: selected.status ?? "ACTIVE" }] : accounts;
  const state = serviceStateFromAccounts(merged);
  if (merged.some(account => account.status === MISSING_PRODUCT_PERMISSION)) return state;
  const status = toolkit?.is_no_auth ? "ACTIVE" : selected?.status ?? state.status;
  return { ...state, status, connected: state.connected || /^active$/i.test(status), pending: state.pending || /^(initiated|initializing|pending)$/i.test(status) };
}

export const brokerServiceSchema = z.object({
  connected: z.boolean(),
  pending: z.boolean().optional(),
  status: z.string().optional(),
  accounts: z.array(z.object({ id: z.string(), alias: z.string().optional(), status: z.string(), state: accountGrantSchema })).optional(),
});

type BrokerServiceState = Pick<ConnectorServiceState, "connected"> & Partial<Omit<ConnectorServiceState, "connected">>;

export function brokerServiceState(slug: string, service: z.infer<typeof brokerServiceSchema>): BrokerServiceState {
  const accounts = service.accounts?.map(account => ({
    id: account.id, ...(account.alias ? { alias: account.alias } : {}), status: accountStatus(slug, account),
  }));
  if (accounts?.some(account => account.status === MISSING_PRODUCT_PERMISSION)) return serviceStateFromAccounts(accounts);
  if (service.status === MISSING_PRODUCT_PERMISSION) {
    const active = accounts?.filter(account => /^active$/i.test(account.status));
    const status = active?.length === 1 ? MISSING_PRODUCT_PERMISSION : "UNKNOWN";
    const checked = accounts?.map(account => /^active$/i.test(account.status) ? { ...account, status } : account);
    return { ...service, connected: false, pending: false, ...(checked ? { accounts: checked } : {}) };
  }
  return { ...service, ...(accounts ? { accounts } : {}) };
}
