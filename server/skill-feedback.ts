import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { memoryBodyRefused } from "./memory-secret.ts";
import { redactSecretsInText } from "./redact.ts";
import { scanSkillText } from "../shared/skill-md.ts";
import type { SkillFeedback } from "../shared/skill-insights.ts";

const storedFeedback = z.object({
  rating: z.enum(["helpful", "unhelpful", "improve"]),
  reason: z.string().trim().max(240),
}).strict();
const feedback = storedFeedback.refine(({ reason }) =>
  !memoryBodyRefused(reason) && !scanSkillText(reason).length && redactSecretsInText(reason) === reason);
export const feedbackRequest = z.object({
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  feedback: feedback.nullable(),
}).strict();

const path = (botId: string) => join(DATA_DIR, "skill-state", botId, "feedback.json");
const schema = z.record(z.string(), z.object({ revision: z.string(), feedback: storedFeedback, at: z.number().optional() }));
function read(botId: string): z.infer<typeof schema> {
  try {
    return schema.parse(JSON.parse(readFileSync(path(botId), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

export function feedbackForBot(botId: string) {
  try {
    const entries = read(botId);
    return (name: string, revision?: string) => revision && entries[name]?.revision === revision ? feedback.safeParse(entries[name]?.feedback).data : undefined;
  } catch {
    return () => undefined;
  }
}

export function ratingsForBot(botId: string) {
  try {
    const entries = read(botId);
    return (name: string, revision: string) => {
      const entry = entries[name];
      return entry?.revision === revision ? { rating: entry.feedback.rating, at: entry.at } : undefined;
    };
  } catch {
    return () => undefined;
  }
}

export function saveFeedback(botId: string, name: string, revision: string, value: SkillFeedback | null) {
  const entries = read(botId);
  if (value) entries[name] = { revision, feedback: feedback.parse(value), at: Date.now() };
  else {
    if (!Object.hasOwn(entries, name)) return;
    delete entries[name];
  }
  writeFileAtomic(path(botId), JSON.stringify(entries), { mode: 0o600 });
}
