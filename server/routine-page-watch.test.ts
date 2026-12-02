import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { baselinePageWatch, checkPageWatch, loadPageWatch, parsePageWatch } from "./routine-page-watch.ts";
import { RoutineManager } from "./routines.ts";
import { fetchPageText, type PageResult } from "./wait-probes.ts";

const MINUTE = 60_000;
const start = Date.UTC(2026, 11, 2);
const alpha = "https://alpha.example.test/";
const beta = "https://beta.example.test/";
const ok = (text: string): PageResult => ({ ok: true, text });
const blocked: PageResult = { ok: false, refused: false, error: "The page answered 403." };

function deferredPage() {
  let finish!: (page: PageResult) => void;
  const pending = new Promise<PageResult>((resolve) => { finish = resolve; });
  return { pending, finish };
}

function watchFixture(read: (url: string) => Promise<PageResult>, now: () => number, mayRun?: () => boolean) {
  const dir = mkdtempSync(join(tmpdir(), "omb-page-watch-"));
  const file = join(dir, "routines.json");
  const manager = new RoutineManager({ file, now, botState: () => "busy", pageWatch: { read, mayRun },
    isResultsThread: (botId, threadId) => botId === "own-bot" && threadId === "own-chat",
    createTask: () => ({ threadId: "run-chat" }), startTurn: async () => {} });
  const create = (canCommit = () => true) => manager.createPageWatch({
    botId: "own-bot", sourceThreadId: "own-chat", name: "Public pages", instructions: "Summarize changes.", watch: { urls: [alpha, beta] },
  }, canCommit);
  return { manager, create, file, close: () => { manager.close(); rmSync(dir, { recursive: true, force: true }); } };
}

it("stops a withdrawn baseline after its first pending source and saves no routine", async () => {
  const first = deferredPage();
  const read = vi.fn((_url: string) => first.pending);
  const fixture = watchFixture(read, () => start);
  let authorized = true;
  try {
    const creating = fixture.create(() => authorized);
    expect(read.mock.calls).toEqual([[alpha]]);
    authorized = false;
    first.finish(ok("response after withdrawal"));
    await expect(creating).rejects.toMatchObject({ status: 403 });
    expect(read.mock.calls).toEqual([[alpha]]);
    expect(fixture.manager.listRoutines()).toEqual([]);
    expect(fixture.manager.listRuns()).toEqual([]);
  } finally { fixture.close(); }
});

it.each(["paused", "deleted", "cancelled", "owner lost", "edited"] as const)("stops the multi-source check when %s during its first read", async (transition) => {
  const first = deferredPage();
  const read = vi.fn(async (_url: string) => ok("baseline"));
  let now = start, owner = true;
  const fixture = watchFixture(read, () => now, () => owner);
  const { manager } = fixture;
  try {
    const watch = await fixture.create();
    if (transition === "cancelled") manager.update(watch.id, { enabled: false });
    read.mockClear().mockImplementationOnce(() => first.pending);
    now += 15 * MINUTE;
    const manual = transition === "cancelled" ? manager.runNow(watch.id) : null;
    await manager.tick();
    await vi.waitFor(() => expect(read.mock.calls).toEqual([[alpha]]));
    if (manual) await manager.cancelRun(manual.id, "Cancelled in the test");
    else if (transition === "deleted") manager.remove(watch.id);
    else if (transition === "paused") manager.update(watch.id, { enabled: false });
    else if (transition === "edited") manager.update(watch.id, { prompt: "Only use the latest watch definition." });
    else owner = false;
    first.finish(ok("obsolete change"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (transition === "edited") {
      expect(read.mock.calls).toEqual([[alpha], [alpha], [beta]]);
      expect(manager.listRoutines()[0]).toMatchObject({ enabled: true, prompt: "Only use the latest watch definition." });
      expect(manager.listRuns()).toEqual([]);
      return;
    }
    expect(read.mock.calls).toEqual([[alpha]]);
    expect(manager.listRuns().map((run) => run.status)).toEqual(manual ? ["cancelled"] : []);
    const stored = JSON.parse(readFileSync(fixture.file, "utf8")) as { routines: Array<{ enabled: boolean; pageWatch: unknown }> };
    expect(stored.routines).toEqual(transition === "deleted" ? [] : [expect.objectContaining({ enabled: false, pageWatch: watch.pageWatch })]);
  } finally { fixture.close(); }
});

it("takes a baseline, persists a change during cooldown and releases it once without rereading too early", async () => {
  let text = "baseline";
  const read = vi.fn(async () => ok(text));
  const base = await baselinePageWatch(parsePageWatch({ urls: [alpha], cooldownMinutes: 20 }), () => start, read);
  expect((await checkPageWatch(base, start + MINUTE, false, read)).changed).toEqual([]);
  expect(read).toHaveBeenCalledTimes(1);
  text = "first change";
  const first = await checkPageWatch(base, start + 15 * MINUTE, false, read);
  expect(first.changed).toEqual([alpha]);
  text = "during cooldown";
  const pending = await checkPageWatch(first.watch, start + 30 * MINUTE, false, read);
  expect(pending.changed).toEqual([]);
  expect(pending.wakeAt).toBe(start + 35 * MINUTE);
  const restarted = loadPageWatch(JSON.parse(JSON.stringify(pending.watch)))!;
  expect(restarted.sources[0]?.pendingAt).toBe(start + 30 * MINUTE);
  const delivered = await checkPageWatch(restarted, pending.wakeAt!, false, read);
  expect(delivered.changed).toEqual([alpha]);
  expect(read).toHaveBeenCalledTimes(3);
  expect((await checkPageWatch(delivered.watch, pending.wakeAt!, false, read)).changed).toEqual([]);
});

it("pauses a persistently blocked source and lets another page keep reporting", async () => {
  const values: Record<string, PageResult> = { [alpha]: ok("alpha baseline"), [beta]: ok("beta baseline") };
  const read = vi.fn(async (url: string) => values[url]!);
  const base = await baselinePageWatch(parsePageWatch({ urls: [alpha, beta] }), () => start, read);
  values[alpha] = blocked;
  const failing = await checkPageWatch(base, start + 15 * MINUTE, false, read);
  expect(failing.paused).toEqual([]);
  values[beta] = ok("new beta text");
  const paused = await checkPageWatch(failing.watch, start + (24 * 60 + 15) * MINUTE, false, read);
  expect(paused.paused).toEqual(["alpha.example.test"]);
  expect(paused.watch.sources[0]?.pauseNoticeId).toEqual(expect.any(String));
  expect(loadPageWatch(paused.watch)?.sources[0]?.pauseNoticeId).toBe(paused.watch.sources[0]?.pauseNoticeId);
  expect(paused.watch.sources[1]?.pauseNoticeId).toBeUndefined();
  expect(paused.allPaused).toBe(false);
  expect(paused.changed).toEqual([beta]);
  read.mockClear();
  values[beta] = ok("another beta change");
  const next = await checkPageWatch(paused.watch, start + (24 * 60 + 30) * MINUTE, false, read);
  expect(next.changed).toEqual([beta]);
  expect(next.paused).toEqual([]);
  expect(read.mock.calls).toEqual([[beta]]);
});

it("delivers a queued page change after restart without checking away the finding", async () => {
  let now = start;
  const read = vi.fn(async () => ok("baseline"));
  const fixture = watchFixture(read, () => now);
  let restored: RoutineManager | undefined;
  try {
    const watch = await fixture.create();
    read.mockResolvedValue(ok("different"));
    now += 15 * MINUTE;
    await fixture.manager.tick();
    await vi.waitFor(() => expect(fixture.manager.listRuns()[0]?.checkKey).toMatch(/^page-watch:/));
    const queued = fixture.manager.listRuns()[0]!;
    fixture.manager.close();
    now = Math.max(now + MINUTE, queued.retryAt ?? 0);
    const startTurn = vi.fn(async () => {});
    read.mockClear();
    restored = new RoutineManager({ file: fixture.file, now: () => now, botState: () => "ready", pageWatch: { read, mayRun: () => true },
      createTask: () => ({ threadId: "restarted-page-turn" }), startTurn });
    await restored.tick();
    expect(startTurn).toHaveBeenCalledOnce();
    expect(startTurn.mock.calls.flat()).toContainEqual(expect.stringContaining(beta));
    expect(restored.listRuns()).toEqual([expect.objectContaining({ id: queued.id, routineId: watch.id, checkKey: queued.checkKey, status: "running" })]);
    expect(read).not.toHaveBeenCalled();
  } finally { restored?.close(); fixture.close(); }
});

it("uses the protected page reader and classifies a private address as an unusable baseline", async () => {
  const local = createServer((_req, res) => res.end("<p>fixture page</p>"));
  await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(local.address() as { port: number }).port}/`;
  try {
    const input = parsePageWatch({ urls: [url] });
    await expect(baselinePageWatch(input, () => start)).rejects.toThrow("could not be read");
    const read = (page: string) => fetchPageText(page, { allow: ({ address }) => page === url && address === "127.0.0.1" });
    const baseline = await baselinePageWatch(input, () => start, read);
    expect(baseline.sources[0]?.fingerprint).toHaveLength(64);
    expect(JSON.stringify(baseline)).not.toContain("fixture page");
  } finally {
    local.closeAllConnections();
    await new Promise<void>((resolve) => local.close(() => resolve()));
  }
});

it("creates a normal routine only after a readable baseline and owner check, then writes one changed run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-page-watch-"));
  const file = join(dir, "routines.json");
  let now = start, allowed = true;
  let text = "existing text";
  const read = vi.fn(async () => ok(text));
  const botId = "own-bot";
  const sourceThreadId = "own-chat";
  const options = {
    file, now: () => now, botState: () => "busy" as const,
    createTask: () => ({ threadId: "test-run" }), startTurn: async () => {},
    isResultsThread: (_bot: string, thread: string) => thread === sourceThreadId,
    resolveResultsThread: () => ({ threadId: "different-chat" }),
    pageWatch: { read, mayRun: () => allowed },
  };
  const manager = new RoutineManager(options);
  const create = (urls: string[], canCommit = () => true) => manager.createPageWatch({
    botId, sourceThreadId, name: "Product pages", instructions: "Summarize relevant changes.", watch: { urls },
  }, canCommit);
  try {
    await expect(create([alpha], () => false)).rejects.toMatchObject({ status: 403 });
    expect(read).not.toHaveBeenCalled();
    const made = await create([alpha]);
    expect(made).toMatchObject({ enabled: true, nextRunAt: start + 15 * MINUTE, sourceThreadId, resultsThreadId: sourceThreadId });
    expect(manager.listRuns()).toEqual([]);
    expect(JSON.stringify(readFileSync(file, "utf8"))).not.toContain(text);
    const restored = new RoutineManager(options);
    try {
      expect(restored.listRoutines()[0]?.pageWatch).toEqual(made.pageWatch);
    } finally { restored.close(); }

    now += 15 * MINUTE;
    text = "updated fixture text";
    await manager.tick();
    await vi.waitFor(() => expect(manager.listRuns()).toHaveLength(1));
    expect(manager.listRuns()[0]).toMatchObject({ routineId: made.id, resultsThreadId: sourceThreadId, prompt: expect.stringContaining(alpha) });
    expect(manager.listRuns()[0]?.prompt).not.toContain(text);

    now += 15 * MINUTE;
    allowed = false;
    const before = read.mock.calls.length;
    await manager.tick();
    await vi.waitFor(() => expect(manager.listRoutines()[0]?.enabled).toBe(false));
    expect(read).toHaveBeenCalledTimes(before);
  } finally {
    manager.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
