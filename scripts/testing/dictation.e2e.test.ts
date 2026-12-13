import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { resolveAgentBrowserBinary } from "../../server/browser-engine.ts";
import { waitForExit } from "../../server/testing/cleanup.ts";
import { runControlOmb } from "../control-omb.ts";
import { UI_TOOLS_DIR } from "./control-omb-ui.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const enabled = process.env.OMB_UI_E2E === "1" || Boolean(resolveAgentBrowserBinary({ dataDir: UI_TOOLS_DIR, env: process.env }));

describe("dictation in the isolated real browser", () => {
  let child: ChildProcess | undefined;
  afterAll(async () => { await waitForExit(child, { signal: "SIGINT", graceMs: 30_000 }); });

  (enabled ? it : it.skip)("keeps the same dictation control through listening, draft updates, and Send", async () => {
    let output = "";
    let errors = "";
    let info: { ui: string; url: string; botId: string };
    child = spawn(process.execPath, ["--experimental-strip-types", join(root, "scripts/control-omb.ts"), "ui", "launch", "--entry", "dictation"], {
      cwd: root, env: process.env, stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", chunk => { output += String(chunk); });
    child.stderr!.on("data", chunk => { errors += String(chunk); });
    child.on("error", error => { errors += error.message; });
    await expect.poll(() => {
      if (child!.exitCode !== null || child!.signalCode !== null) throw new Error(`Fixture exited: ${errors}`);
      try { info = JSON.parse(output); return Boolean(info.ui); } catch { return false; }
    }, { timeout: 180_000 }).toBe(true);
    const ui = (verb: string, ...args: string[]) => runControlOmb(["ui", verb, "--ui", info.ui, ...args]) as Promise<Record<string, any>>;
    const evaluate = async (js: string) => (await ui("eval", "--js", js)).result;
    const input = () => evaluate('document.querySelector("textarea")?.value');
    const button = (label: string) => evaluate(`Boolean(document.querySelector('button[aria-label="${label}"]'))`);
    const click = (label: string) => ui("click", "--name", label);
    const timer = () => evaluate('document.querySelector("[data-dictation-timer]")?.textContent ?? ""');
    const heights = () => evaluate('Array.from(document.querySelectorAll("[data-dictation-waveform] > span"), bar => bar.style.transform)');
    await expect.poll(() => button("Start dictation"), { timeout: 20_000 }).toBe(true);
    await evaluate('window.dictationButton = document.querySelector(\'button[aria-label="Start dictation"]\'); true');
    await click("Start dictation");
    expect(await evaluate('document.querySelector(\'button[aria-label="Stop dictation"]\') === window.dictationButton')).toBe(true);
    await expect.poll(timer, { timeout: 5_000 }).toMatch(/^(?:[1-9]\d*:\d{2}|0:(?!00$)\d{2})$/);
    const silentHeights = await heights();
    expect(silentHeights).toHaveLength(5);
    await evaluate("window.dictationFixture.level(0.2); true");
    await expect.poll(heights).not.toEqual(silentHeights);
    await evaluate("for (let i = 0; i < 5; i++) window.dictationFixture.level(0); true");
    await expect.poll(heights).toEqual(silentHeights);
    await evaluate('window.dictationFixture.hear({text:"架空の一文目。",partial:true,utteranceFinal:true,speechStart:0}); true');
    await expect.poll(input).toBe("架空の一文目。");
    await evaluate('window.dictationFixture.hear({text:"架空の二文目。",partial:true,utteranceFinal:true,speechStart:5}); true');
    await expect.poll(input).toBe("架空の一文目。 架空の二文目。");
    await evaluate('window.dictationFixture.hear({text:"",partial:true}); true');
    expect(await input()).toBe("架空の一文目。 架空の二文目。");
    expect(await button("Stop dictation")).toBe(true);
    await evaluate('document.querySelector("main").style.maxWidth = "320px"; true');
    await expect.poll(() => evaluate('getComputedStyle(document.querySelector("[data-dictation-waveform]")).display')).toBe("none");
    await expect.poll(() => evaluate('window.dictationButton.getAnimations().length')).toBe(0);
    expect(await evaluate(`(() => {
      const mic = window.dictationButton.getBoundingClientRect();
      const row = document.querySelector("[data-composer-row]").getBoundingClientRect();
      return mic.width >= 48 && mic.left >= row.left && mic.right <= row.right + 1;
    })()`)).toBe(true);
    await expect.poll(() => evaluate(`(() => {
      const send = document.querySelector('button[aria-label="Send message"]');
      if (!send || send.disabled) return false;
      const box = send.getBoundingClientRect();
      return send.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    })()`)).toBe(true);
    await evaluate(`document.addEventListener("click", event => {
      window.dictationClickTarget = event.target.closest("button")?.getAttribute("aria-label") ?? event.target.tagName;
    }, { capture: true, once: true }); true`);
    await click("Send message");
    expect(await evaluate("window.dictationClickTarget")).toBe("Send message");
    await expect.poll(input).toBe("");
    expect(await timer()).toBe("");
    expect((await evaluate("window.dictationFixture.stats()")).capturing).toBe(false);
    await evaluate('window.dictationFixture.late("架空の一文目。 架空の二文目。"); window.dictationFixture.hear({text:"送信後の独り言。",partial:true}); true');
    expect(await input()).toBe("");
    await expect.poll(async () => {
      const result = await runControlOmb(["messages", "--url", info.url, "--bot", info.botId]) as { messages: Array<{ role: string; text?: string }> };
      return result.messages.filter(message => message.role === "user").map(message => message.text);
    }, { timeout: 20_000 }).toEqual(["架空の一文目。 架空の二文目。"]);
  }, 240_000);
});
