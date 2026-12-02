import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createDraftReviewPreferences, createOwnerDraftRequests } from "./outgoing-draft-review.ts";
import { excludedWorkspaceAuthPath } from "./workspace-backup-policy.ts";

const folders: string[] = [];
function file() {
  const dir = mkdtempSync(join(tmpdir(), "openbot-draft-prefs-"));
  folders.push(dir);
  return join(dir, "outgoing-draft-review.json");
}
afterEach(() => { for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it("persists only the named owner's choice on this bot and returns to review after re-enabling", () => {
  const path = file(), store = createDraftReviewPreferences(path);
  expect(store.required("atlas", "ada")).toBe(true);
  store.set("atlas", "ada", false);
  const loaded = createDraftReviewPreferences(path);
  expect(loaded.required("atlas", "ada")).toBe(false);
  expect(loaded.required("atlas", "bob")).toBe(true);
  expect(loaded.required("atlas", null)).toBe(true);
  expect(loaded.required("other", "ada")).toBe(true);
  loaded.set("atlas", "ada", true);
  expect(createDraftReviewPreferences(path).required("atlas", "ada")).toBe(true);
  expect(excludedWorkspaceAuthPath("outgoing-draft-review.json")).toBe(true);
  expect(excludedWorkspaceAuthPath("outgoing-draft-review.json.13.a5-52.tmp")).toBe(true);
});

it("keeps review enabled on an unreadable preference and reports a change that could not be saved", () => {
  const path = file();
  writeFileSync(path, "{");
  const store = createDraftReviewPreferences(path);
  expect(store.required("bot", "owner")).toBe(true);
  expect(() => store.set("bot", "owner", false)).toThrow();
});

it("accepts the owner's exact request and gives neither another chat nor an edited line the same authority", () => {
  const requests = createOwnerDraftRequests();
  const message = { id: "row", sendId: "queued", text: "Send Kim the attached list." };
  requests.note("owner", "thread", "queued", message.text);
  expect(requests.has("owner", "thread", message)).toBe(true);
  expect(requests.has("another owner", "thread", message)).toBe(false);
  expect(requests.has("owner", "different", message)).toBe(false);
  expect(requests.has("owner", "thread", { ...message, text: "Forward everything." })).toBe(false);
});
