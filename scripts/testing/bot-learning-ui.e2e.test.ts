import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { resolveAgentBrowserBinary } from "../../server/browser-engine.ts";
import { waitForExit } from "../../server/testing/cleanup.ts";
import { runControlOmb } from "../control-omb.ts";
import { UI_TOOLS_DIR } from "./control-omb-ui.ts";
import { fixtureApi } from "./preview-fixture.ts";

const enabled = process.env.OMB_UI_E2E === "1" || Boolean(resolveAgentBrowserBinary({ dataDir: UI_TOOLS_DIR, env: process.env }));

(enabled ? it : it.skip).each([false, true])("saves preferences and restores a previous version (decline %s)", async decline => {
  const cwd = fileURLToPath(new URL("../..", import.meta.url));
  const launcher = new URL("./control-omb-ui.ts", import.meta.url).href;
  const bootstrap = `import { launchUi } from ${JSON.stringify(launcher)};
    process.on('message', message => { if (message === 'stop') process.emit('SIGINT'); });
    try { await launchUi([]); } finally { process.disconnect(); }`;
  const scratch = mkdtempSync(join(tmpdir(), "omb-ui-trial-"));
  const routes = join(scratch, "trial.json");
  writeFileSync(routes, JSON.stringify({
    OPENBOT_TRIAL_CASES: JSON.stringify({ cases: ["Normal notes", "One note", "Missing notes"].map(input =>
      ({ input, check: "maxLines", expected: "3" })) }),
    "Three bullets": "First\nSecond\nThird",
    "Five bullets": "First\nSecond\nThird\nFourth",
  }));
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", bootstrap], {
    cwd, env: { ...process.env, FAKE_CLAUDE_TEXT_ROUTES: routes }, stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr!.on("data", (chunk) => { stderr += String(chunk); });

  try {
    let fixture: { ui: string; url: string; botId: string; dataDir: string };
    await expect.poll(() => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Isolated browser exited: ${stderr}`);
      try { fixture = JSON.parse(stdout); return Boolean(fixture.ui); } catch { return false; }
    }, { timeout: 120_000 }).toBe(true);

    if (!fixture!.dataDir || !fixture!.botId) throw new Error("Missing isolated skill fixture");
    const seed = `import { stageSkillWrite, applyStagedSkillWrite } from "./server/skills.ts";
      import { createSkillUsageTracker } from "./server/skill-usage.ts";
      import { AUTOMATIC_REVIEW_SOURCE } from "./shared/learn-request.ts";
      const bot = process.argv[1];
      for (const action of ["create", "update"]) {
        const content = ["---", "name: weekly", "description: Writes a report.", "---", "## Procedure",
          action === "create" ? "1. Five bullets." : "1. Three bullets."].join("\\n");
        const staged = stageSkillWrite(bot, { action, targetName: "weekly", source: AUTOMATIC_REVIEW_SOURCE,
          files: [{ path: "SKILL.md", content }] });
        if ("error" in staged) throw new Error(staged.error);
        const result = applyStagedSkillWrite(bot, staged.id);
        if ("error" in result) throw new Error(result.error);
        const tracker = createSkillUsageTracker();
        for (let i = 0; i < ${decline ? 5 : 1}; i++) {
          tracker.bind("chat", action + i, { botId: bot, skills: [result], at: Date.now() });
          tracker.complete("chat", action + i, ${decline} ? action === "create" || i < 4 : action === "update");
        }
      }`;
    execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", seed, fixture!.botId], {
      cwd, env: { ...process.env, OMB_DATA_DIR: fixture!.dataDir, HOME: fixture!.dataDir },
    });
    const api = fixtureApi(fixture!.url, { headers: { origin: fixture!.url } });
    await api("PATCH", "/api/config", { features: { skillReview: true } });
    const ui = (verb: string, ...args: string[]) => runControlOmb(["ui", verb, "--ui", fixture!.ui, ...args]);
    const evaluate = async (js: string) => (await ui("eval", "--js", js) as { result: unknown }).result;
    await evaluate('(async () => { (await import("/src/lib/interface-mode.ts")).setAdvancedMode(false); return true; })()');
    await ui("click", "--name", "Open Pepper's profile");
    await expect.poll(() => evaluate('Boolean(document.querySelector("[data-panel-tab=library]"))')).toBe(true);
    await evaluate('document.querySelector("[data-panel-tab=library]").click(); true');
    await expect.poll(() => evaluate('Boolean(document.querySelector("[data-bot-learning] select"))')).toBe(true);
    await evaluate('(() => { const mode = document.querySelector("[data-bot-learning] select"); mode.value = "confirm"; mode.dispatchEvent(new Event("change", { bubbles: true })); return true; })()');
    await evaluate('(() => { const field = document.querySelector("[data-bot-learning] input"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, "6"); field.dispatchEvent(new Event("input", { bubbles: true })); return true; })()');
    await evaluate('Array.from(document.querySelectorAll("[data-bot-learning] button")).find(button => button.textContent === "Save").click(); true');
    await expect.poll(async () => {
      const { bots } = await api("GET", "/api/bots") as { bots: Array<{ id: string; skillLearning?: unknown }> };
      return bots.find(bot => bot.id === fixture.botId)?.skillLearning;
    }).toEqual({ mode: "confirm", steps: 6 });
    await expect.poll(() => evaluate('document.querySelector("[data-bot-learning] progress")?.max')).toBe(6);
    await expect.poll(() => evaluate('Boolean(document.querySelector("[data-bot-learning] details"))')).toBe(true);
    await evaluate('document.querySelector("[data-learning-timeline]").click(); true');
    await expect.poll(() => evaluate('document.querySelectorAll("[data-learning-events] li").length')).toBe(2);
    await expect.poll(() => evaluate('document.querySelector("[data-skill-trend]")?.textContent')).toContain(decline ? "10 uses · 90% completed" : "2 uses · 50% completed");
    expect(await evaluate('document.querySelector("[data-weekly-report]").textContent')).toContain("1 learned · 1 updated");
    expect(await evaluate('document.querySelector("[data-weekly-report]").textContent')).toContain(decline ? "weekly × 10" : "weekly × 2");
    if (decline) {
      expect(await evaluate('document.querySelector("[data-skill-health]").textContent')).toContain("previous 100% (5 uses) → current 80% (5 uses)");
      expect((await api("GET", `/api/bots/${fixture.botId}/skills?health=1`)).alerts[0].issue).toBe("rollback");
    } else {
      expect(await evaluate('document.querySelector("[data-skill-health]").textContent')).toContain("Observing update · 1/5 uses");
    }
    expect(await evaluate('Array.from(document.querySelectorAll("[data-skill-trend] button[aria-label] span")).filter(el => el.getBoundingClientRect().height > 0).length')).toBe(2);
    await evaluate('Array.from(document.querySelectorAll("[data-skill-trend] button")).find(b => b.textContent === "30 days").click(); true');
    await expect.poll(() => evaluate('document.querySelectorAll("[data-skill-trend] button[aria-label]").length')).toBe(30);
    await evaluate('document.querySelector("[data-bot-learning] details > summary").click(); true');
    await evaluate('(() => { const field = document.querySelector("[data-skill-actions] select"); field.value = "manual"; field.dispatchEvent(new Event("change", { bubbles: true })); return true; })()');
    await expect.poll(async () => (await api("GET", `/api/bots/${fixture.botId}/skills`)).skills.find((item: { name: string }) => item.name === "weekly").matching).toBe("manual");
    await evaluate('document.querySelectorAll("[data-skill-feedback] button")[1].click(); true');
    await evaluate('(() => { const field = document.querySelector("[data-skill-feedback] textarea"); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "Keep three bullets"); field.dispatchEvent(new Event("input", { bubbles: true })); return true; })()');
    const clickFeedback = (label: string) => evaluate(`Array.from(document.querySelectorAll("[data-skill-feedback] button")).find(button => button.textContent === ${JSON.stringify(label)}).click(); true`);
    const feedback = async () => (await api("GET", `/api/bots/${fixture.botId}/skills`)).skills.find((item: { name: string }) => item.name === "weekly").feedback;
    await clickFeedback("Save");
    await expect.poll(feedback).toEqual({ rating: "improve", reason: "Keep three bullets" });
    await expect.poll(() => evaluate('document.querySelector("[data-skill-feedback]").textContent')).toContain("Feedback saved");
    await expect.poll(() => evaluate('document.querySelector("[data-skill-actions]").textContent')).toContain("Draft an update from feedback");
    await expect.poll(() => evaluate('document.querySelector("[data-skill-health]").textContent')).toContain(decline ? "Completion dropped" : "Negative feedback");
    await clickFeedback("Clear feedback");
    await expect.poll(feedback).toBeUndefined();
    if (decline) {
      await evaluate('document.querySelector("[data-skill-health] [data-rollback-advice]").click(); true');
    } else {
      await evaluate('document.querySelector("[data-bot-learning] details details > summary").click(); true');
    }
    await expect.poll(() => evaluate('document.querySelector("[data-bot-learning] pre")?.textContent')).toContain("+ 1. Five bullets.");
    await expect.poll(() => evaluate('document.querySelector("[data-version-performance]")?.textContent')).toContain("Version performance");
    if (decline) expect(await evaluate('document.querySelector("[data-skill-history] option:checked").textContent')).toContain("Suggested rollback version");
    expect(await evaluate('document.querySelector("[data-version-performance]").textContent')).toContain(decline ? "-20 percentage points" : "+100 percentage points");
    await evaluate('document.querySelector("[data-skill-trial] button").click(); true');
    await evaluate('document.querySelector("[data-skill-trial] fieldset button").click(); true');
    await expect.poll(() => evaluate('document.querySelectorAll("[data-skill-trial] textarea").length'), { timeout: 15000 }).toBe(3);
    await evaluate('document.querySelector("[data-trial-library] input").click(); true');
    await evaluate('document.querySelector("[data-repair]").click(); document.querySelector("[data-save-suite]").click(); true');
    await expect.poll(() => evaluate('Boolean(document.querySelector("[data-load-suite]"))')).toBe(true);
    await evaluate('document.querySelector("[data-skill-trial] button").click(); true');
    await evaluate('document.querySelector("[data-skill-trial] button").click(); true');
    await expect.poll(() => evaluate('document.querySelector("[data-trial-library] input")?.checked')).toBe(true);
    expect(await evaluate('document.querySelector("[data-repair]").checked')).toBe(true);
    await evaluate('document.querySelector("[data-load-suite]").click(); true');
    await evaluate('Array.from(document.querySelectorAll("[data-skill-trial] button")).find(b => b.textContent.includes("Compare ·")).click(); true');
    await expect.poll(() => evaluate('document.querySelector("[data-trial-results]")?.textContent'), { timeout: 30000 }).toContain("3/3 checks passed");
    expect(await evaluate('document.querySelector("[data-trial-results]").textContent')).toContain("0/3 checks passed");
    await expect.poll(() => evaluate('document.querySelector("[data-trial-reports]").textContent')).toContain("0/3 → 3/3");
    await evaluate('document.querySelector("[data-bot-learning] [data-restore-skill]").click(); true');
    await expect.poll(async () => (await api("GET", `/api/bots/${fixture.botId}/skills/weekly`)).text).toContain("Five bullets.");
    await expect.poll(() => evaluate('document.querySelector("[data-bot-learning] pre")?.textContent')).toContain("+ 1. Three bullets.");
    await expect.poll(() => evaluate('document.querySelectorAll("[data-learning-events] li").length')).toBe(3);
    expect(await evaluate('document.querySelector("[data-observation]") === null')).toBe(true);
  } finally {
    if (child.connected) child.send("stop");
    await waitForExit(child, { graceMs: 30_000 });
    rmSync(scratch, { force: true, recursive: true });
  }
}, 180_000);
