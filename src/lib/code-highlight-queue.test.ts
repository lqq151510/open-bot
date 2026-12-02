import { afterEach, expect, it, vi } from "vitest";
import { backgroundHighlight, needsBackgroundHighlight } from "./code-highlight-queue";
import { highlightFence, HIGHLIGHT_MAX_LINE } from "./code-highlighter";

afterEach(() => vi.unstubAllGlobals());

it("keeps a very long line intact and still colours the shorter lines around it", async () => {
  const long = "z".repeat(HIGHLIGHT_MAX_LINE);
  const html = await highlightFence(`const before = 1;\n${long}\nconst after = 2;`, "ts");
  const lines = html.split("\n");
  expect(lines).toHaveLength(3);
  expect(lines[0]).toContain('style="color:');
  expect(lines[1]!.replace(/<[^>]+>/g, "")).toBe(long);
  expect(lines[1]).not.toContain("light-dark(");
  expect(lines[2]).toContain("light-dark(");
});

it("detects long lines independently of total size or CRLF line endings", () => {
  const short = "x".repeat(1023);
  expect(needsBackgroundHighlight([short, short, short].join("\r\n"))).toBe(false);
  expect(needsBackgroundHighlight(`header\r${short}x\nfooter`)).toBe(true);
});

it("terminates a departed block and skips cancelled jobs before starting the next one", async () => {
  const workers: TestWorker[] = [];
  class TestWorker {
    terminate = vi.fn();
    postMessage = vi.fn();
    onmessage?: (event: { data: string }) => void;
    constructor() { workers.push(this); }
  }
  vi.stubGlobal("Worker", TestWorker);
  const active = new AbortController(), skipped = new AbortController();
  const first = backgroundHighlight("left the screen", "js", active.signal);
  const second = backgroundHighlight("replaced", "ts", skipped.signal);
  const third = backgroundHighlight("still visible", "js", new AbortController().signal);
  expect(workers).toHaveLength(1);
  skipped.abort();
  await expect(second).resolves.toBeNull();
  expect(workers).toHaveLength(1);
  active.abort();
  await expect(first).resolves.toBeNull();
  expect(workers[0]!.terminate).toHaveBeenCalledOnce();
  expect(workers).toHaveLength(2);
  await vi.waitFor(() => expect(workers[1]!.postMessage).toHaveBeenCalledWith(expect.objectContaining({
    code: "still visible", options: expect.objectContaining({ lang: "javascript" }),
    grammars: expect.arrayContaining([expect.objectContaining({ name: "javascript" })]),
  })));
  workers[1]!.onmessage!({ data: "<pre>coloured</pre>" });
  await expect(third).resolves.toBe("<pre>coloured</pre>");
  expect(workers[1]!.terminate).toHaveBeenCalledOnce();
});
