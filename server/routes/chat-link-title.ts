import { chatLinkTitle } from "../chat-link-title.ts";
import { PASS, type RouteHandler } from "./table.ts";

let active = 0;
export const chatLinkTitleRoutes: RouteHandler = async ({ req, res, path, method, json, readBody }) => {
  if (path !== "/api/chat/link-title" || method !== "POST") return PASS;
  const body = await readBody(req, 8_192);
  if (typeof body?.url !== "string" || body.url.length > 4_096) return json(res, 400, { error: "Expected a web address." });
  if (active >= 8) return json(res, 429, { title: null });
  active++;
  try {
    return json(res, 200, { title: await chatLinkTitle(body.url) });
  } finally {
    active--;
  }
};
