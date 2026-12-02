import assert from "node:assert/strict";
import { expect, it } from "vitest";
import { launchCloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { startRoutineMailboxes } from "./testing/routine-team-mailboxes.ts";

it("a member repairs only their own Google account, even when the other member is an admin", async () => {
  const accounts = new Map<string, Array<{ id: string; alias?: string; scope: string }>>();
  const broker = await startRoutineMailboxes(async (installation, path, request) => {
    const mine = accounts.get(installation) ?? [];
    if (path === "/v1/connectors/googledocs/authorize") {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const alias = raw ? JSON.parse(raw).alias : undefined;
      const id = `ca_docs_${installation}_${mine.length + 1}`;
      mine.push({ id, alias, scope: "email" });
      accounts.set(installation, mine);
      return { url: "https://connect.composio.dev/fixture-docs", accountId: id };
    }
    if (path === "/v1/connectors" || path === "/v1/connectors/connected") {
      return { services: { googledocs: { connected: mine.length > 0, accounts: mine.map(row => ({
        id: row.id, alias: row.alias, status: "ACTIVE", state: { authScheme: "OAUTH2", val: { scope: row.scope } },
      })) } } };
    }
  });
  try {
    const fixture = await launchCloudSendFixture({ onePasswordToken: "fixture-unused", team: { id: "test-docs-team", name: "Test Docs",
      env: { OMB_BOT_BOX: "0", OMB_COMPOSIO_BROKER_URL: broker.url } } });
    try {
      const team = fixture.team!;
      const ada = (await team.pair({ email: "ada@docs.example", role: "member" })).token;
      const ben = (await team.pair({ email: "ben@docs.example", role: "admin" })).token;
      assert(ada && ben);
      expect((await team.as(ben, "PUT", "/api/team/connection-scopes", { kind: "app", id: "googledocs", scope: "person" })).status).toBe(200);
      const connect = (token: string, accountId?: string) => team.as(token, "POST", "/api/team/my-connections/apps/googledocs/connect",
        accountId ? { reconnectAccountId: accountId } : {});
      const start = async (token: string) => {
        const res = await connect(token);
        expect(res.status).toBe(200);
        assert(typeof res.body.accountId === "string");
        return res.body.accountId;
      };
      const a = await start(ada), b = await start(ben);
      expect(a).not.toBe(b);
      const list = async (token: string) => {
        const result = await team.as(token, "GET", "/api/team/my-connections");
        expect(result.status).toBe(200);
        return result.body.apps.find((app: { slug: string }) => app.slug === "googledocs");
      };
      expect(await list(ada)).toMatchObject({ connected: false, accounts: [{ id: a, status: "MISSING_PRODUCT_PERMISSION" }] });
      expect(await list(ben)).toMatchObject({ connected: false, accounts: [{ id: b, status: "MISSING_PRODUCT_PERMISSION" }] });
      expect((await connect(ada, b)).status).toBe(409);
      expect((await connect(ben, a)).status).toBe(409);
      expect([...accounts.values()].map(rows => rows.length)).toEqual([1, 1]);
      const repaired = await connect(ada, a);
      expect(repaired.status).toBe(200);
      const replacement = [...accounts.values()].flat().find(row => row.id === repaired.body.accountId);
      assert(replacement);
      expect(replacement.alias).toBe("Google Docs (2)");
      replacement.scope = "https://www.googleapis.com/auth/documents";
      expect(await list(ada)).toMatchObject({ connected: true, accounts: [{ id: a, status: "MISSING_PRODUCT_PERMISSION" }, { id: replacement.id, status: "ACTIVE" }] });
      expect(await list(ben)).toMatchObject({ connected: false, accounts: [{ id: b, status: "MISSING_PRODUCT_PERMISSION" }] });
      expect([...accounts.values()].map(rows => rows.length)).toEqual([2, 1]);
    } finally { await fixture.close(); }
  } finally { await broker.close(); }
}, hostTimeout(120_000));
