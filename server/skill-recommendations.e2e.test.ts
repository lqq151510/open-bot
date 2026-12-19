import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { fixtureApi } from "../scripts/testing/preview-fixture.ts";
import type { WireBot, WireMessage } from "../shared/wire.ts";

it("requires target approval, isolates copied skills and archives only idle revisions", async () => {
  const fixture = await launchVerificationServer({ ...process.env });
  try {
    const { url, dataDir } = fixture.info;
    const api = fixtureApi(url);
    const create = async (name: string): Promise<WireBot> => (await api("POST", "/api/bots", { name })).bot;
    const source = await create("Source"), target = await create("Target");
    const path = "/api/bots/" + source.id + "/skills";
    const other = "/api/bots/" + target.id + "/skills";
    const seed = `import { stageSkillWrite, applyStagedSkillWrite } from "./server/skills.ts";
      import { createSkillUsageTracker } from "./server/skill-usage.ts";
      import { AUTOMATIC_REVIEW_SOURCE } from "./shared/learn-request.ts";
      const bot = process.argv[1];
      const now = Date.now();
      Date.now = () => now - 35 * 86400000;
      const RealDate = Date;
      globalThis.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : [now - 35 * 86400000])); } };
      for (const name of ["weekly", "idle"]) {
        const content = ["---", "name: " + name, "description: Writes a report.", "---", "## Procedure", "1. Summarize notes."].join("\\n");
        const staged = stageSkillWrite(bot, { action: "create", source: AUTOMATIC_REVIEW_SOURCE,
          files: [{ path: "SKILL.md", content }, { path: "references/format.md", content: "Short summary" }] });
        if ("error" in staged) throw new Error(staged.error);
        const result = applyStagedSkillWrite(bot, staged.id);
        if ("error" in result) throw new Error(result.error);
        if (name === "idle") continue;
        const tracker = createSkillUsageTracker();
        for (let i = 0; i < 5; i++) {
          tracker.bind("chat", String(i), { botId: bot, skills: [result], at: now });
          tracker.complete("chat", String(i), true);
        }
      }`;
    execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", seed, source.id], {
      env: { ...process.env, OMB_DATA_DIR: dataDir, HOME: dataDir },
    });
    const get = async (name: string) => (await api("GET", path)).skills.find((s: { name: string }) => s.name === name);
    const weekly = await get("weekly"), idle = await get("idle");
    const copy = { revision: weekly.matchRevision, action: "reuse", target: target.id };
    const endpoint = path + "/weekly/recommendation";
    await expect(api("POST", endpoint, copy)).rejects.toThrow();
    await api("POST", path + "/weekly/feedback", { revision: weekly.feedbackRevision, feedback: { rating: "helpful", reason: "Private note" } });
    await expect(api("POST", endpoint, { ...copy, target: source.id })).rejects.toThrow();
    await expect(api("POST", endpoint, { ...copy, revision: idle.matchRevision })).rejects.toThrow();
    const { requestId } = await api("POST", endpoint, copy);
    await expect(api("POST", endpoint, copy)).rejects.toThrow();
    const pending = await api("GET", other);
    expect(pending.skills.some((s: { name: string }) => s.name === "weekly")).toBe(false);
    const messages: WireMessage[] = (await api("GET", "/api/bots")).bots.find((b: WireBot) => b.id === target.id).messages;
    const card = messages.find(m => m.card?.requestId === requestId)!.card!;
    expect(JSON.stringify(card)).not.toContain("Private note");
    expect(card.skillRequest?.references?.[0]?.content).toContain("Short summary");
    await api("POST", "/api/threads/" + target.threadId + "/respond", {
      requestId, behavior: "allow", reviewedSha256: card.skillRequest!.sha256,
    });
    const copied = (await api("GET", other)).skills.find((s: { name: string }) => s.name === "weekly");
    expect(copied.usage.completed).toBe(0);
    expect(copied.feedback).toBeUndefined();
    await expect(api("POST", endpoint, { action: "archive", revision: weekly.matchRevision })).rejects.toThrow();
    await api("POST", path + "/idle/recommendation", { action: "archive", revision: idle.matchRevision });
    expect(await get("idle")).toMatchObject({ enabled: false, archivedAt: expect.any(Number) });
    await api("PATCH", path + "/idle", { enabled: true });
    expect((await get("idle")).archivedAt).toBeUndefined();
    expect((await get("idle")).matchRevision).toBe(idle.matchRevision);
    await expect(api("POST", path + "/idle/recommendation", { action: "archive", revision: idle.matchRevision })).rejects.toThrow();
  } finally {
    await fixture.close();
  }
}, 60000);
