import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";

import type { RoutinePageSource, RoutinePageWatch } from "../shared/routine-page-watch.ts";
import { passivePageUrl } from "../shared/public-page-url.ts";
import { redactSecretsInText } from "./redact.ts";
import type { RoutineCheckResult } from "./routine-manager-options.ts";
import { fetchPageText, type PageResult } from "./wait-probes.ts";

const MINUTE_MS = 60_000;
export const PAGE_WATCH_INTERVAL = 15;
export const PAGE_WATCH_TOTAL_PAGES = 5;
export const PAGE_WATCH_INTERRUPTED = Symbol("page watch interrupted");
const BLOCKED_MS = 24 * 60 * MINUTE_MS;
const MAX_COOLDOWN_MINUTES = 7 * 24 * 60;
const sourceUrl = z.string().max(2048).trim().transform((input, context) => {
  const url = URL.parse(input);
  if (!url || !passivePageUrl(url)) {
    context.addIssue({ code: "custom", message: "Each page must be a public HTTP(S) URL without sign-in details." });
    return z.NEVER;
  }
  url.hash = "";
  return url.href;
});
const cooldown = z.number().int().min(0).max(MAX_COOLDOWN_MINUTES);
const instant = z.number().int().safe().nonnegative();
const definition = z.object({
  urls: z.array(sourceUrl).min(1).max(3),
  cooldownMinutes: cooldown.optional(),
}).strict();
const stored = z.object({
  sources: z.array(z.object({
    url: sourceUrl,
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    readAt: instant,
    pendingAt: instant.optional(),
    blockedSince: instant.optional(),
    pausedAt: instant.optional(),
    pauseNoticeId: z.uuid().optional(),
  })).min(1).max(3),
  cooldownMinutes: cooldown,
  reportedAt: instant.optional(),
});
type Reader = (url: string) => Promise<PageResult>;
const readPublicWatchPage: Reader = (url) => fetchPageText(url, { acceptUrl: passivePageUrl });
const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex");
const hostOf = (source: Pick<RoutinePageSource, "url">) => new URL(source.url).host;

async function readCurrent(url: string, read: Reader, assertActive?: () => void): Promise<PageResult> {
  assertActive?.();
  try { return await read(url); }
  finally { assertActive?.(); }
}

export class PageWatchError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

export function loadPageWatch(value: unknown): RoutinePageWatch | undefined {
  const parsed = stored.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function parsePageWatch(value: unknown): { urls: string[]; cooldownMinutes: number } {
  const parsed = definition.safeParse(value);
  if (!parsed.success) throw new PageWatchError(parsed.error.issues[0]?.message ?? "Provide up to three public pages to watch.");
  const urls = [...new Set(parsed.data.urls)];
  return { urls, cooldownMinutes: parsed.data.cooldownMinutes ?? PAGE_WATCH_INTERVAL };
}

export async function baselinePageWatch(
  input: ReturnType<typeof parsePageWatch>, now: () => number, read: Reader = readPublicWatchPage, assertActive?: () => void,
): Promise<RoutinePageWatch> {
  const sources: RoutinePageSource[] = [];
  for (const url of input.urls) {
    const page = await readCurrent(url, read, assertActive);
    if (!page.ok || !page.text.trim()) throw new PageWatchError(`The public page on ${hostOf({ url })} could not be read. Give me a page I can read without signing in.`, 409);
    sources.push({ url, fingerprint: fingerprint(page.text), readAt: now() });
  }
  return { sources, cooldownMinutes: input.cooldownMinutes };
}

export const watchedHosts = (watch: RoutinePageWatch): string[] => [...new Set(watch.sources.map(hostOf))];

export async function checkPageWatch(watch: RoutinePageWatch, now: number, hold: boolean, read: Reader = readPublicWatchPage, assertActive?: () => void) {
  const updated = structuredClone(watch);
  const paused: string[] = [];
  let noticeId: string | undefined;
  for (const source of updated.sources) {
    if (source.pausedAt !== undefined || now - source.readAt < PAGE_WATCH_INTERVAL * MINUTE_MS) continue;
    const page = await readCurrent(source.url, read, assertActive);
    source.readAt = now;
    if (!page.ok || !page.text.trim()) {
      source.blockedSince ??= now;
      if (page.ok === false && page.refused || now - source.blockedSince >= BLOCKED_MS) {
        source.pausedAt = now;
        noticeId ??= randomUUID();
        source.pauseNoticeId = noticeId;
        paused.push(hostOf(source));
      }
      continue;
    }
    delete source.blockedSince;
    const next = fingerprint(page.text);
    if (next !== source.fingerprint) {
      source.fingerprint = next;
      source.pendingAt ??= now;
    }
  }
  const eligibleAt = (updated.reportedAt ?? 0) + updated.cooldownMinutes * MINUTE_MS;
  const pending = updated.sources.filter((source) => source.pendingAt !== undefined);
  const ready = pending.length > 0 && !hold && (updated.reportedAt === undefined || eligibleAt <= now);
  const changed = ready ? pending.map((source) => source.url) : [];
  if (ready) {
    updated.reportedAt = now;
    for (const source of pending) delete source.pendingAt;
  }
  const wakeAt = !hold && pending.length && !ready ? eligibleAt : undefined;
  const blocked = updated.sources.filter((source) => source.blockedSince !== undefined);
  return {
    watch: updated, changed, paused, wakeAt,
    allPaused: updated.sources.every((source) => source.pausedAt !== undefined) && (ready || !pending.length),
    trouble: blocked.length ? `I couldn't read pages on ${[...new Set(blocked.map(hostOf))].join(", ")}.` : undefined,
  };
}

export function pageWatchCheckResult(prompt: string, page: Awaited<ReturnType<typeof checkPageWatch>>): RoutineCheckResult {
  return {
    trouble: page.trouble, wakeAt: page.wakeAt,
    ...(page.changed.length ? { run: { key: `page-watch:${randomUUID()}`, prompt: `${prompt}\n\nChanged public pages:\n${page.changed.map((url) => `- ${redactSecretsInText(url)}`).join("\n")}` } } : {}),
  };
}
