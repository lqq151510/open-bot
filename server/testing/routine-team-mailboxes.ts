import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

interface Mailbox {
  id: string;
  account: string;
  connected: boolean;
  calls: string[];
  accountsRead: unknown[];
  subject?: string;
}

export async function startRoutineMailboxes(connectorReply?: (installationId: string, path: string, req: IncomingMessage) => Promise<unknown>) {
  const mailboxes = new Map<string, Mailbox>();
  const authorized: Mailbox[] = [];
  const server = createServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    const send = (body: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.method === "POST" && path === "/v1/installations") {
      const next = mailboxes.size + 1, token = next.toString(16).padStart(64, "0");
      const id = "routine-mailbox-" + next;
      mailboxes.set(token, { id, account: "ca_" + id, connected: true, calls: [], accountsRead: [] });
      return send({ token, installationId: id }, 201);
    }
    const box = mailboxes.get(req.headers.authorization?.slice("Bearer ".length) ?? "");
    if (!box) return send({ error: "Unknown test installation" }, 401);
    const reply = await connectorReply?.(box.id, path ?? "", req);
    if (reply !== undefined) return send(reply);
    if (path === "/v1/me") return send({ installationId: box.id });
    if (path === "/v1/events") {
      await new Promise(resolve => setTimeout(resolve, 100));
      return send({ events: [], cursor: 0 });
    }
    if (path === "/v1/connectors/gmail/authorize") {
      authorized.push(box);
      return send({ url: "https://auth.composio.dev/fixture-gmail" });
    }
    if (path === "/v1/connectors" || path === "/v1/connectors/connected") {
      return send({ services: { gmail: { connected: box.connected,
        accounts: box.connected ? [{ id: box.account, status: "ACTIVE" }] : [] } } });
    }
    if (path !== "/v1/mcp") return send({ error: "Unexpected fake service route" }, 404);
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const frame = JSON.parse(raw);
    const respond = (result: unknown) => send({ jsonrpc: "2.0", id: frame.id, result });
    if (frame.method === "initialize") {
      res.setHeader("mcp-session-id", box.id);
      return respond({ protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fixture", version: "1" } });
    }
    if (frame.method === "notifications/initialized") return send({}, 202);
    if (frame.method === "tools/list") return respond({ tools: [{ name: "COMPOSIO_MULTI_EXECUTE_TOOL", inputSchema: { type: "object" } }] });
    if (frame.method !== "tools/call") return send({ error: "Unexpected fake MCP method" }, 400);
    const tools = frame.params.arguments.tools ?? [{ tool_slug: frame.params.name }];
    const results = tools.map((item: { tool_slug: string; account?: unknown }) => {
      const tool = item.tool_slug;
      box.calls.push(tool);
      box.accountsRead.push(item.account);
      const data = tool === "GMAIL_GET_PROFILE" ? { emailAddress: box.id + "@example.test" }
        : tool === "GMAIL_FETCH_EMAILS" ? { messages: box.subject ? [{
          messageId: "owner-message", threadId: "owner-thread", subject: box.subject, sender: "Ada <ada@example.test>",
          messageTimestamp: new Date().toISOString(), preview: { body: "Confirm the new schedule." },
        }] : [] } : null;
      return { tool_slug: tool, response: { successful: data !== null, data, error: data === null ? "Unsupported test tool" : null } };
    });
    return respond({ content: [{ type: "text", text: JSON.stringify({ successful: true, data: { results } }) }] });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, mailboxes, authorized,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}
