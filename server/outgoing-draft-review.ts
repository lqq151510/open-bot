import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import { createPhoneSends } from "./phones/sends.ts";

const disabledSchema = z.record(z.string(), z.string());

export function createDraftReviewPreferences(file: string) {
  let disabled: Map<string, string> | undefined;
  function load(): Map<string, string> {
    if (disabled) return disabled;
    try {
      disabled = new Map(Object.entries(disabledSchema.parse(JSON.parse(readFileSync(file, "utf8")))));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      disabled = new Map();
    }
    return disabled;
  }

  function required(botId: string, owner: string | null): boolean {
    if (!owner) return true;
    try { return load().get(botId) !== owner; } catch { return true; }
  }

  function set(botId: string, owner: string, required: boolean): void {
    const current = load();
    if (required ? !current.has(botId) : current.get(botId) === owner) return;
    const next = new Map(current);
    if (required) next.delete(botId);
    else next.set(botId, owner);
    writeFileAtomic(file, JSON.stringify(Object.fromEntries(next)), { mode: 0o600 });
    disabled = next;
  }
  return { required, set };
}

/** Only a request observed at the owner's authenticated chat ingress may use their opt-out. */
export function createOwnerDraftRequests() {
  const requests = createPhoneSends();
  const key = (owner: string, threadId: string, id: string, text: string) =>
    createHash("sha256").update(JSON.stringify([owner, threadId, id, text])).digest("base64url");
  return {
    note(owner: string, threadId: string, id: string, text: string) { requests.note(key(owner, threadId, id, text)); },
    has(owner: string, threadId: string, line: { id: string; sendId?: string; text?: string }) {
      if (!line.text) return false;
      return requests.has(key(owner, threadId, line.id, line.text)) ||
        Boolean(line.sendId && requests.has(key(owner, threadId, line.sendId, line.text)));
    },
  };
}
