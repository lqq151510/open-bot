import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import type { WireBot, WireMessage } from "../shared/wire.ts";
import { SKILL_REVIEW_MARKER } from "./skill-review.ts";

const SKILL_MD = "---\nname: weekly-report\ndescription: Writes the weekly status report.\n---\n\n# Weekly report\n\nWrites the weekly status report from the project notes.\n\n## When to Use\n- \"write the weekly report\"\n\n## Procedure\n1. Read notes/status.md.\n2. Keep it to five bullets.\n\n## Pitfalls\n- Ask which week when the notes span two.\n\n## Verification\n- The report has at most five bullets.\n";

it.each(["auto", "allow", "deny", "conflict"])("reviews a personal conversation after enough steps (%s)", async (mode) => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-skill-review-"));
  const routes = join(scratch, "routes.json");
  writeFileSync(routes, JSON.stringify({
    [SKILL_REVIEW_MARKER]: JSON.stringify({ changes: [{ action: "create", skill_md: SKILL_MD, gist: "Five-bullet weekly report." }], note: "one lesson" }),
  }));
  const fixture = await launchVerificationServer({
    ...process.env,
    FAKE_CLAUDE_TEXT_ROUTES: routes,
    FAKE_CLAUDE_TEXT_DUMP: join(scratch, "one-shot.json"),
    FAKE_CLAUDE_TOOL_CALLS: JSON.stringify([
      { name: "Read", input: { file_path: "notes/status.md" }, ok: true, output: "notes" },
      { name: "Grep", input: { pattern: "done" }, ok: true, output: "3 matches" },
    ]),
  });
  const { url } = fixture.info;
  const api = async <T = any>(path: string, method = "GET", body?: unknown, status = 200): Promise<T> => {
    const response = await fetch(url + path, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(response.status, `${method} ${path}`).toBe(status);
    return response.json() as Promise<T>;
  };
  const turn = async (bot: WireBot, text: string) => {
    await runControlOmb(["send", "--bot", bot.id, "--task", bot.threadId, "--text", text, "--url", url]);
    expect(await runControlOmb(["wait", "--bot", bot.id, "--task", bot.threadId, "--timeout", "30", "--url", url])).toMatchObject({ status: "settled" });
  };
  const messages = async (bot: WireBot) =>
    ((await api<{ bots: Array<WireBot & { messages: WireMessage[] }> }>("/api/bots")).bots.find((candidate) => candidate.id === bot.id)?.messages ?? []);
  try {
    const config = await api("/api/config", "PATCH", { features: { skillReview: true, skillReviewSteps: mode === "deny" ? 10 : 3, skillReviewConfirm: mode === "allow" } });
    expect(config.features).toMatchObject({ skillAuthoring: true, skillReview: true, skillReviewSteps: mode === "deny" ? 10 : 3 });
    const { bot } = await api<{ bot: WireBot }>("/api/bots", "POST", { name: "Reporter" }, 201);

    if (mode === "conflict") await api(`/api/bots/${bot.id}/skill-template`, "POST", {
      name: "status-report", description: "Writes the weekly status report.", enabled: true, source: "test",
      text: SKILL_MD.replace("weekly-report", "status-report").replaceAll("five", "seven"),
    }, 201);
    if (mode === "deny") await api(`/api/bots/${bot.id}`, "PATCH", { skillLearning: { mode: "confirm", steps: 3 } });
    await turn(bot, "Write the weekly report from the notes.");
    const counters = JSON.parse(readFileSync(join(fixture.info.dataDir, "skill-review.json"), "utf8")).counters;
    const progress = `/api/bots/${bot.id}/skill-learning/progress?threadId=`;
    expect(await api(progress + bot.threadId)).toEqual({ steps: 2, threshold: 3, waiting: false, reviewing: false });
    await api(progress + "unknown", "GET", undefined, 404);
    expect(counters).toEqual([expect.objectContaining({ botId: bot.id, threadId: bot.threadId, steps: 2 })]);
    expect((await messages(bot)).some((message) => message.card?.skillRequest)).toBe(false);

    await turn(bot, "Shorter please, five bullets at most.");
    const proposal = async () => (await messages(bot)).find((message) => message.card?.skillRequest)?.card;
    await expect.poll(proposal, { timeout: 20_000 }).toBeDefined();
    const card = (await proposal())!;
    const path = `/api/bots/${bot.id}/skills/weekly-report`;
    if (mode === "auto") {
      expect(card).toMatchObject({ answered: "allow", autoApplied: true, title: 'Skill "weekly-report" enabled' });
    } else {
      expect(Boolean(config.features.skillReviewConfirm)).toBe(mode === "allow");
      expect(card.answered).toBeFalsy();
      if (mode === "conflict") {
        expect(card.skillRequest?.warnings).toContain("Same description as status-report");
        expect((await api(`/api/bots/${bot.id}/skills`)).staged[0].conflicts).toEqual([{ name: "status-report", kind: "duplicate" }]);
      }
      expect(card.skillRequest?.preview).toContain("Keep it to five bullets.");
      await api(path, "GET", undefined, 404);
      const respond = (sha: string, status = 200) => api(`/api/threads/${bot.threadId}/respond`, "POST", {
        requestId: card.requestId, behavior: mode === "conflict" ? "allow" : mode, reviewedSha256: sha,
      }, status);
      if (mode === "allow") await respond("0".repeat(64), 409);
      const sha = card.skillRequest?.sha256;
      if (!sha) throw new Error("Missing skill preview digest");
      await respond(sha);
    }
    if (mode === "deny") await api(path, "GET", undefined, 404);
    else expect((await api(path)).text).toContain("Keep it to five bullets.");

    const listing = await api(`/api/bots/${bot.id}/skills`);
    expect(listing.staged).toEqual([]);
    if (mode === "conflict") expect(listing.skills).toContainEqual(expect.objectContaining({
      name: "weekly-report", conflicts: [{ name: "status-report", kind: "duplicate" }],
    }));
    if (mode !== "deny") expect(listing.skills).toContainEqual(expect.objectContaining({
      name: "weekly-report", source: "learn:automatic review of this conversation", importedAt: expect.any(String), enabled: true,
    }));
    if (mode !== "deny") {
      const history = await api(path + "/history");
      expect(await api(path + "/origin?revision=" + history.current.revision)).toEqual({
        threadId: bot.threadId, messageId: (await messages(bot)).find(m => m.card?.skillRequest)?.id,
      });
      await api(path + "/origin?revision=unknown", "GET", undefined, 404);
    }
    const review = JSON.parse(readFileSync(join(scratch, "one-shot.json"), "utf8")) as { prompt: string };
    expect(review.prompt).toContain("Shorter please, five bullets at most.");
    expect(review.prompt).toContain("[tool] Read");
    const texts = (await messages(bot)).filter((message) => message.kind === "text").map((message) => message.text ?? "");
    expect(texts.some((text) => text.includes(SKILL_REVIEW_MARKER) || text.includes("one lesson"))).toBe(false);
    await expect.poll(() => JSON.parse(readFileSync(join(fixture.info.dataDir, "skill-review.json"), "utf8")).counters[0].steps).toBe(0);
    if (mode === "auto" || mode === "conflict") {
      const target = listing.skills.find((s: { name: string }) => s.name === "weekly-report");
      const other = listing.skills.find((s: { name: string }) => s.name === "status-report");
      const revision = target.feedbackRevision;
      const proposalInput = { revision, threadId: bot.threadId,
        ...(other ? { merge: { name: other.name, revision: other.matchRevision } } : {}) };
      await api(path + "/proposal", "POST", { ...proposalInput, threadId: "missing" }, 409);
      await api(path + "/matching", "POST", { revision, matching: "manual" });
      await api(path + "/matching", "POST", { revision, matching: "invalid" }, 400);
      if (!other) {
        await api(path + "/proposal", "POST", proposalInput, 409);
        await api(path + "/feedback", "POST", { revision, feedback: { rating: "unhelpful", reason: "Limit summaries to three bullets." } });
      } else {
        await api(path + "/proposal", "POST", { ...proposalInput, merge: { name: other.name, revision } }, 409);
      }
      writeFileSync(routes, JSON.stringify({
        [SKILL_REVIEW_MARKER]: JSON.stringify({ changes: [{ action: "update", skill_name: target.name,
          skill_md: SKILL_MD.replaceAll("five", "three"), gist: "Check the three-bullet limit." }] }),
      }));
      const proposed = await api(path + "/proposal", "POST", proposalInput);
      expect(proposed.pending).toBe(true);
      const input = JSON.parse(readFileSync(join(scratch, "one-shot.json"), "utf8")).prompt;
      expect(input).toContain(other ? "seven bullets" : "Limit summaries to three bullets.");
      expect(input).not.toContain("Shorter please");
      await api(path + "/proposal", "POST", proposalInput, 409);
      const request = (await messages(bot)).find(m => m.card?.requestId === proposed.requestId)?.card;
      expect(request?.answered).toBeFalsy();
      expect(request?.skillRequest?.preview).toContain("three bullets");
      if (!other) {
        const trial = path + "/trial";
        const stagedId = request!.skillRequest!.stagedId;
        const cases = [
          { input: "Summarize the release", check: "maxLines", expected: "3" },
          { input: "Summarize one change", check: "contains", expected: "milestone" },
          { input: "No notes supplied", check: "excludes", expected: "invented" },
        ];
        writeFileSync(routes, JSON.stringify({
          OPENBOT_TRIAL_CASES: JSON.stringify({ cases }),
          "three bullets": "Milestone\nTests\nNext",
          "five bullets": "Milestone\nTests\nNext\nRisk\nMore",
        }));
        const before = await messages(bot);
        const draft = { stagedId, baseline: revision };
        const suite = { etag: "", cases, automatic: true };
        await api(path + "/trials", "POST", { ...suite, cases: [{ input: "x", check: "manual", expected: "" }] }, 400);
        const saved = await api(path + "/trials", "POST", suite);
        await api(path + "/trials", "POST", suite, 409);
        expect((await api(path + "/trials")).etag).toBe(saved.etag);
        expect(await api(trial, "POST", { ...draft, action: "generate" })).toEqual({ cases });
        await api(trial, "POST", { ...draft, action: "run", cases: [...cases, cases[0]] }, 400);
        await api(trial, "POST", { ...draft, action: "run", cases: [{ ...cases[0], input: "owner@example.com" }] }, 400);
        await api(trial, "POST", { ...draft, baseline: "0".repeat(64), action: "run", cases }, 409);
        const run = await api(trial, "POST", { ...draft, action: "run", cases });
        expect(run.rows).toHaveLength(3);
        const reports = (await api(path + "/trials")).reports;
        expect(reports[0].results[0]).toEqual({ check: "maxLines", candidate: "pass", baseline: "fail" });
        expect(JSON.stringify(reports)).not.toContain("Summarize");
        expect(JSON.stringify(reports)).not.toContain("Milestone");
        expect(run.rows[0]).toMatchObject({ candidate: { verdict: "pass" }, baseline: { verdict: "fail" } });
        const last = JSON.parse(readFileSync(join(scratch, "one-shot.json"), "utf8")).prompt;
        expect(last).toContain("No notes supplied");
        expect(last).not.toContain("invented");
        expect(await messages(bot)).toEqual(before);
        expect((await api(path + "/history")).current.usage).toEqual({ completed: 0, incomplete: 0 });
      }
      expect((await api(path)).text).toContain("five bullets");
      await api(`/api/threads/${bot.threadId}/respond`, "POST", {
        requestId: proposed.requestId, behavior: "allow", reviewedSha256: request!.skillRequest!.sha256,
      });
      expect((await api(path)).text).toContain("three bullets");
      if (other) expect((await api(`/api/bots/${bot.id}/skills/status-report`)).text).toContain("seven bullets");
      const updated = (await api(`/api/bots/${bot.id}/skills`)).skills.find((s: { name: string }) => s.name === target.name);
      if (!other) {
        const run = { action: "run", cases: [{ input: "Try this", check: "manual", expected: "" }] };
        await api(path + "/trial", "POST", { ...run, stagedId: request!.skillRequest!.stagedId }, 409);
        await api(path + "/trial", "POST", { ...run, revision }, 409);
        const tested = await api(path + "/trial", "POST", { ...run, revision: updated.matchRevision, baseline: revision });
        expect(tested.rows[0]).toMatchObject({ candidate: { verdict: "manual" }, baseline: { verdict: "manual" } });
      }
      expect(updated.matching).toBe("manual");
      expect(updated.feedback).toBeUndefined();
      await api(path + "/matching", "POST", { revision, matching: "auto" }, 409);
      await api(path + "/matching", "POST", { revision: updated.matchRevision, matching: "auto" });
      if (!other) {
        const library = await api(path + "/trials");
        expect(library.cases).toHaveLength(3);
        await api(path + "/trials", "POST", { etag: library.etag, automatic: true, cases: [library.cases[0]] });
        for (const scenario of ["fail", "failed repair", "repair", "pass"]) {
          const fail = scenario !== "pass";
          const repair = scenario.includes("repair");
          if (scenario === "failed repair") {
            const current = await api(path + "/trials");
            await api(path + "/trials", "POST", { etag: current.etag, automatic: true, repair: true, cases: current.cases });
          }
          writeFileSync(routes, JSON.stringify({
            [SKILL_REVIEW_MARKER]: JSON.stringify({ changes: [{ action: "update", skill_name: target.name,
              skill_md: SKILL_MD.replaceAll("five", "two"), gist: "Now two bullets" }] }),
            OPENBOT_TRIAL_REPAIR: SKILL_MD.replaceAll("five", "one"),
            "one bullets": scenario === "repair" ? "A" : "A\nB\nC\nD",
            "two bullets": fail ? "A\nB\nC\nD" : "A\nB", "three bullets": "A\nB\nC",
          }));
          const prior = (await messages(bot)).length;
          await turn(bot, "Please use weekly-report to summarize this week.");
          await turn(bot, "Make weekly-report use two bullets.");
          const cardAfter = async () => (await messages(bot)).slice(prior).find(m => m.card?.skillRequest)?.card;
          await expect.poll(cardAfter, { timeout: 20000 }).toBeDefined();
          const next = (await cardAfter())!;
          const report = (await api(path + "/trials")).reports[0];
          expect(report.automatic).toBe(true);
          expect(Boolean(report.repair)).toBe(repair);
          if (repair) {
            const staged = (await api("/api/bots/" + bot.id + "/skills")).staged[0];
            expect(staged.id === report.candidate).toBe(scenario === "repair");
            expect(staged.id).toBe(next.skillRequest?.stagedId);
            expect(staged.repair).toBeUndefined();
            if (scenario === "repair") {
              expect(next.skillRequest?.repair).toMatchObject({ before: expect.stringContaining("two bullets"), failed: [1], total: 1 });
              expect(next.skillRequest?.preview).toContain("one bullets");
            } else expect(next.skillRequest?.repair).toBeUndefined();
          }
          expect(report.results[0]).toMatchObject({ candidate: fail && scenario !== "repair" ? "fail" : "pass", baseline: "pass" });
          if (fail) {
            const active = (await api("/api/bots/" + bot.id + "/skills")).skills.find((s: { name: string }) => s.name === target.name);
            expect(active).toMatchObject({ checkStatus: "pass", draftStatus: scenario === "repair" ? "pass" : "fail" });
            expect(next.answered).toBeFalsy();
            expect(next.skillRequest?.warnings.join(" ")).toContain("Regression check failed");
            expect((await api(path)).text).toContain("three bullets");
            await api(`/api/threads/${bot.threadId}/respond`, "POST", { requestId: next.requestId, behavior: "deny" });
          } else {
            expect(next.autoApplied).toBe(true);
            expect((await api(path)).text).toContain("two bullets");
          }
        }
      }
    }
    if (mode === "allow") {
      const revision = listing.skills.find((item: { name: string }) => item.name === "weekly-report").feedbackRevision;
      const feedback = { rating: "improve", reason: "Three bullets are easier to read." };
      await api(path + "/feedback", "POST", { revision, feedback: { ...feedback, reason: "owner@example.org" } }, 400);
      expect((await api(path + "/feedback", "POST", { revision, feedback })).feedback).toEqual(feedback);
      expect(await api("/api/bots/" + bot.id + "/skills?health=1")).toEqual({
        alerts: [{ name: "weekly-report", revision: expect.any(String), issue: "negative" }],
      });
      const automatic = await api("/api/config", "PATCH", { features: { skillReview: true, skillReviewSteps: 3, skillReviewConfirm: false } });
      expect(Boolean(automatic.features.skillReviewConfirm)).toBe(false);
      await turn(bot, "/weekly-report Please summarize the notes.");
      expect((await messages(bot)).findLast(m => m.turnTerminal)?.skillUses).toEqual([{ name: "weekly-report", via: "command" }]);
      const current = await api(`/api/bots/${bot.id}/skills`);
      expect(current.skills).toContainEqual(expect.objectContaining({
        name: "weekly-report",
        quality: { trigger: true, procedure: true, verification: true, safeToSave: true },
        usage: { completed: 1, incomplete: 0, lastUsedAt: expect.any(Number) },
      }));
      writeFileSync(routes, JSON.stringify({
        [SKILL_REVIEW_MARKER]: JSON.stringify({ changes: [{
          action: "update", skill_name: "weekly-report", skill_md: SKILL_MD.replaceAll("five", "three"), gist: "Limit reports to three bullets.",
        }] }),
      }));
      await turn(bot, "Three bullets worked better. Keep the report to three from now on.");
      const update = async () => (await messages(bot)).find(message => message.card?.skillRequest?.action === "update")?.card;
      await expect.poll(update, { timeout: 20_000 }).toBeDefined();
      const proposed = (await update())!;
      expect(proposed.answered).toBeFalsy();
      const prompt = JSON.parse(readFileSync(join(scratch, "one-shot.json"), "utf8")).prompt;
      expect(prompt).toContain("Three bullets are easier to read.");
      expect(prompt).toContain("current version: 1 completed turns, 0 incomplete turns");
      expect((await api(path)).text).toContain("five bullets");
      await api(`/api/threads/${bot.threadId}/respond`, "POST", {
        requestId: proposed.requestId, behavior: "allow", reviewedSha256: proposed.skillRequest!.sha256,
      });
      await api(path + "/feedback", "POST", { revision, feedback }, 409);
      const versions = await api(path + "/history");
      expect(versions.current.gist).toContain("three bullets");
      expect(versions.previous[0].usage.completed).toBe(1);
      expect(versions.previous[0].rating).toEqual({ rating: "improve", at: expect.any(Number) });
      expect(versions.previous[0].files[0].content).toContain("five bullets");
      const restore = { expected: versions.current.revision, target: versions.previous[0].revision };
      const restored = await api(path + "/history", "POST", restore);
      expect(restored.current.restoredFrom).toBe(versions.previous[0].importedAt);
      const sourceId = async (id: string) => (await api(path + "/origin?revision=" + id)).messageId;
      expect(await sourceId(versions.current.revision)).toBe((await messages(bot)).find(m => m.card?.requestId === proposed.requestId)?.id);
      expect(await sourceId(restored.current.revision)).toBe(await sourceId(versions.previous[0].revision));
      expect(restored.previous[0].files[0].content).toContain("three bullets");
      const insights = await api(`/api/bots/${bot.id}/skill-learning/insights`);
      expect(insights.events.map((item: { action: string }) => item.action)).toEqual(["restored", "updated", "created"]);
      expect(insights.events[2].rating.rating).toBe("improve");
      expect(Object.values(insights.events[2].daily)).toEqual([{ completed: 1, incomplete: 0 }]);
      expect(JSON.stringify(insights)).not.toContain(feedback.reason);
      expect(JSON.stringify(insights)).not.toContain("SKILL.md");
      await api(path + "/history", "POST", restore, 409);
      expect((await api(path)).text).toContain("five bullets");
      await api(path, "PATCH", { enabled: false });
      await turn(bot, "/weekly-report This command is disabled.");
      const disabled = await api(`/api/bots/${bot.id}/skills`);
      expect(disabled.skills).toContainEqual(expect.objectContaining({
        name: "weekly-report", enabled: false,
        usage: { completed: 0, incomplete: 0 },
      }));
    }
  } finally {
    await fixture.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 90_000);

it("isolates learning thresholds, confirmation and opt-out across personal bots", async () => {
  const fixture = await launchVerificationServer({
    ...process.env,
    FAKE_CLAUDE_TOOL_CALLS: JSON.stringify(Array.from({ length: 3 }, () => ({ name: "Read", input: { file_path: "notes.md" }, ok: true, output: "notes" }))),
  });
  try {
    const { url, dataDir } = fixture.info;
    const api = async <T = unknown>(path: string, method = "GET", body?: unknown, status = 200) => {
      const res = await fetch(url + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      expect(res.status, path).toBe(status);
      return res.json() as Promise<T>;
    };
    await api("/api/config", "PATCH", { features: { skillReview: true, skillReviewSteps: 10 } });
    const create = async (name: string): Promise<WireBot> => (await api<{ bot: WireBot }>("/api/bots", "POST", { name }, 201)).bot;
    const first = await create("First");
    const second = await create("Second");
    const patch = (bot: WireBot, skillLearning: unknown, status = 200) => api(`/api/bots/${bot.id}`, "PATCH", { skillLearning }, status);
    await patch(first, { mode: "confirm", steps: 2 }, 400);
    await patch(first, { mode: "auto" }, 400);
    await patch(first, { mode: "confirm", steps: 5 });
    const bots = (await api<{ bots: WireBot[] }>("/api/bots")).bots;
    expect(bots.find(b => b.id === first.id)?.skillLearning).toEqual({ mode: "confirm", steps: 5 });
    expect(bots.find(b => b.id === second.id)?.skillLearning).toBeUndefined();
    const turn = async (bot: WireBot) => {
      const args = ["--bot", bot.id, "--task", bot.threadId, "--url", url];
      await runControlOmb(["send", ...args, "--text", "Review the notes."]);
      await runControlOmb(["wait", ...args, "--timeout", "30"]);
    };
    await turn(first);
    await turn(second);
    const counters = () => JSON.parse(readFileSync(join(dataDir, "skill-review.json"), "utf8")).counters;
    expect(counters()).toHaveLength(2);
    await patch(first, { mode: "off" });
    await turn(first);
    expect(counters()).toEqual([expect.objectContaining({ botId: second.id, steps: 3 })]);
  } finally {
    await fixture.close();
  }
}, 90_000);

// On Codex, OMB's default engine, the review is Codex's own tool-free `codex exec` call.
it("reviews a Codex bot's conversation through Codex's own background call", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-skill-review-codex-"));
  const routes = join(scratch, "routes.json");
  const textLog = join(scratch, "codex-exec.jsonl");
  writeFileSync(routes, JSON.stringify({
    [SKILL_REVIEW_MARKER]: JSON.stringify({ changes: [{ action: "create", skill_md: SKILL_MD, gist: "Five-bullet weekly report." }], note: "one lesson" }),
  }));
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CODEX_TEXT_ROUTES: routes, FAKE_CODEX_TEXT_LOG: textLog },
    undefined, undefined, undefined, undefined, undefined, ["codex"]);
  const { url } = fixture.info;
  const api = async <T = any>(path: string, method = "GET", body?: unknown, status = 200): Promise<T> => {
    const response = await fetch(url + path, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(response.status, `${method} ${path}`).toBe(status);
    return response.json() as Promise<T>;
  };
  const turn = async (bot: WireBot, text: string) => {
    await runControlOmb(["send", "--bot", bot.id, "--task", bot.threadId, "--text", text, "--url", url]);
    expect(await runControlOmb(["wait", "--bot", bot.id, "--task", bot.threadId, "--timeout", "30", "--url", url])).toMatchObject({ status: "settled" });
  };
  const messages = async (bot: WireBot) =>
    ((await api<{ bots: Array<WireBot & { messages: WireMessage[] }> }>("/api/bots")).bots.find((candidate) => candidate.id === bot.id)?.messages ?? []);
  try {
    await api("/api/config", "PATCH", { features: { skillReview: true, skillReviewSteps: 3 } });
    const { instances } = await api<{ instances: Array<{ instanceId: string; models: { default: string } }> }>("/api/instances");
    const model = instances.find((instance) => instance.instanceId === "codex")!.models.default;
    const { bot } = await api<{ bot: WireBot }>("/api/bots", "POST", { name: "Reporter", modelSelection: { instanceId: "codex", model } }, 201);

    // Each fake Codex turn runs a command and a web search: two tool steps.
    await turn(bot, "Write the weekly report from the notes.");
    await turn(bot, "Shorter please, five bullets at most.");
    await expect.poll(async () => (await messages(bot)).find((message) => message.card?.skillRequest)?.card, { timeout: 20_000 })
      .toMatchObject({ answered: "allow", autoApplied: true, title: 'Skill "weekly-report" enabled' });
    expect((await api<{ text: string }>(`/api/bots/${bot.id}/skills/weekly-report`)).text).toContain("Keep it to five bullets.");
    // SAFETY: the fake CLI appends exactly this shape, one object per line
    const review = readFileSync(textLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { argv: string[]; prompt: string })
      .find((call) => call.prompt.includes(SKILL_REVIEW_MARKER));
    expect(review?.prompt).toContain("Shorter please, five bullets at most.");
    expect(review?.argv).toEqual(expect.arrayContaining(["exec", "--ignore-user-config"]));
    await expect.poll(() => JSON.parse(readFileSync(join(fixture.info.dataDir, "skill-review.json"), "utf8")).counters[0]?.steps ?? 0).toBe(0);
  } finally {
    await fixture.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 90_000);
