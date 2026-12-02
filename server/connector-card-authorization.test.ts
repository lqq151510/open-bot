import { beforeEach, expect, it, vi } from "vitest";
import type { ConnectorCardData } from "../shared/connector-card.ts";
import { createConnectorCardAuthorization } from "./connector-card-authorization.ts";

const results = vi.hoisted(() => new Map<string, unknown>());
vi.mock("./commands.ts", () => ({
  runCommand({ kind, key }: { kind: string; key: string }, apply: () => unknown) {
    const id = kind + key;
    if (!results.has(id)) results.set(id, apply());
    return results.get(id);
  },
  commandReceipt(kind: string, key: string) {
    return results.has(kind + key) ? { result: results.get(kind + key) } : null;
  },
}));
beforeEach(() => results.clear());

function fixture() {
  let card: ConnectorCardData = { slug: "googledocs", label: "Google Docs", status: "required", resumeKey: "job", description: "" };
  const accounts: Array<{ id: string; status: string }> = [];
  const authorize = vi.fn<Parameters<typeof createConnectorCardAuthorization>[0]["authorize"]>().mockResolvedValue({ url: "https://example.test/connect" });
  const status = vi.fn(async () => ({ accounts: [...accounts], connected: accounts.some(a => a.status === "ACTIVE") }));
  const resume = vi.fn();
  const deps = { current: () => ({ connector: card }), patch: (_thread: string, _id: string, value: ConnectorCardData) => { card = value; }, status, authorize, resume };
  let api = createConnectorCardAuthorization(deps);
  return { accounts, authorize, resume, status, card: () => card, start: () => api.start("bot", "thread", "card", card),
    check: () => api.check("bot", "thread", "card", card), stop: () => { card = { ...card, stopped: true }; },
    restart: () => { api = createConnectorCardAuthorization(deps); } };
}

it("keeps the first identified account across later polls when a broker returns only a URL", async () => {
  const f = fixture();
  f.accounts.push({ id: "old", status: "ACTIVE" });
  await f.start();
  expect(await f.check()).toMatchObject({ connected: false });
  const added = { id: "new", status: "INITIATED" };
  f.accounts.push(added);
  expect(await f.check()).toMatchObject({ pending: true });
  f.restart();
  f.accounts.push({ id: "another", status: "ACTIVE" });
  added.status = "MISSING_PRODUCT_PERMISSION";
  expect(await f.check()).toMatchObject({ connected: false, status: added.status });
  expect(f.card()).toMatchObject({ status: "failed", errorCode: "missing_product_permission" });
  expect(f.resume).not.toHaveBeenCalled();
  await f.start();
  expect(f.authorize).toHaveBeenLastCalledWith("googledocs", undefined, added.id);
});

it("keeps waiting when two new accounts appear at once without an account ID in the link", async () => {
  const f = fixture();
  await f.start();
  f.accounts.push({ id: "one", status: "ACTIVE" }, { id: "two", status: "ACTIVE" });
  expect(await f.check()).toMatchObject({ connected: false });
  f.accounts.pop();
  f.restart();
  expect(await f.check()).toMatchObject({ connected: false });
  expect(f.card().status).toBe("authorizing");
  expect(f.resume).not.toHaveBeenCalled();
});

it("can retry the same partial account after the provider fails to open a repair link", async () => {
  const f = fixture();
  f.authorize.mockResolvedValueOnce({ url: "https://example.test/connect", accountId: "partial" });
  await f.start();
  f.accounts.push({ id: "partial", status: "MISSING_PRODUCT_PERMISSION" });
  await f.check();
  f.authorize.mockRejectedValueOnce(new Error("HTTP 503 at https://example.test/private-ticket"));
  await expect(f.start()).rejects.toThrow("HTTP 503");
  expect(f.card().error).toContain("HTTP 503");
  expect(f.card().errorCode).toBeUndefined();
  expect(f.card().error).not.toContain("private-ticket");
  f.restart();
  expect(await f.check()).toMatchObject({ status: "FAILED" });
  await f.start();
  expect(f.authorize).toHaveBeenLastCalledWith("googledocs", undefined, "partial");
});

it("records a completed sign-in when a job stops during the poll without resuming its work", async () => {
  const f = fixture();
  f.authorize.mockResolvedValue({ url: "https://example.test", accountId: "new" });
  await f.start();
  f.accounts.push({ id: "new", status: "ACTIVE" });
  const response = f.check();
  f.stop();
  expect(await response).toMatchObject({ connected: true });
  expect(f.card()).toMatchObject({ stopped: true, status: "connected" });
  expect(f.resume).not.toHaveBeenCalled();
});

it("uses the returned account ID when the initial inventory was unavailable and joins overlapping checks", async () => {
  const f = fixture();
  f.status.mockRejectedValueOnce(new Error("Inventory unavailable"));
  f.authorize.mockResolvedValue({ url: "https://example.test/connect", accountId: "new" });
  await f.start();
  f.accounts.push({ id: "new", status: "ACTIVE" });
  f.status.mockClear();
  const [one, two] = await Promise.all([f.check(), f.check()]);
  expect(one).toMatchObject({ connected: true });
  expect(one).toEqual(two);
  expect(f.status).toHaveBeenCalledTimes(1);
  expect(f.resume).toHaveBeenCalledTimes(1);
});

it("offers to connect again after a restart interrupts link creation and ignores the abandoned reply", async () => {
  const f = fixture();
  let finish!: (value: { url: string; accountId: string }) => void;
  f.authorize.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const interrupted = f.start();
  await vi.waitFor(() => expect(f.authorize).toHaveBeenCalledTimes(1));
  expect(await f.check()).toMatchObject({ pending: true });
  f.restart();
  expect(await f.check()).toMatchObject({ connected: false, pending: false });
  expect(f.card().status).toBe("required");
  f.authorize.mockResolvedValue({ url: "https://example.test/connect", accountId: "new" });
  await f.start();
  finish({ url: "https://example.test/abandoned", accountId: "old" });
  await expect(interrupted).rejects.toThrow(/ended/);
  f.accounts.push({ id: "old", status: "ACTIVE" });
  expect(await f.check()).toMatchObject({ connected: false });
});
