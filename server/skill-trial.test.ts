import { expect, it, vi } from "vitest";
import { judgeTrial, skillTrial, trialRequest } from "./skill-trial.ts";

const revision = "a".repeat(64);
const example = { input: "Summarize the notes", expected: "3", check: "maxLines" as const };
const run = { action: "run" as const, revision, cases: [example] };

it("scores observable checks and keeps unscored examples separate", () => {
  expect(judgeTrial("A\n\nB\r\nC", example).verdict).toBe("pass");
  expect(judgeTrial("A\nB\nC\nD", example).verdict).toBe("fail");
  expect(judgeTrial("ＡＢＣ", { ...example, check: "contains", expected: "abc" }).verdict).toBe("pass");
  expect(judgeTrial("ABC", { ...example, check: "excludes", expected: "abc" }).verdict).toBe("fail");
  expect(judgeTrial("ABC", { ...example, check: "manual", expected: "" }).verdict).toBe("manual");
});

it("rejects unsafe, oversized, ambiguous and empty inputs", () => {
  for (const patch of [{ input: " " }, { input: "owner@example.com" }, { input: "x".repeat(1201) },
    { expected: "0" }, { expected: "100" }, { check: "excludes", expected: "" }]) {
    expect(trialRequest.safeParse({ ...run, cases: [{ ...example, ...patch }] }).success).toBe(false);
  }
  expect(trialRequest.safeParse({ ...run, stagedId: "12345678-1234-4123-9123-123456789012" }).success).toBe(false);
});

it("does not grade a malformed generator response or repeat duplicate tests", async () => {
  const request = trialRequest.parse({ action: "generate", revision });
  for (const output of ["invalid", JSON.stringify({ cases: [example, example, example] })]) {
    await expect(skillTrial({ generateText: async () => output }, { primary: "example" }, request, new AbortController().signal)).rejects.toThrow();
  }
});

it("cancels the remaining calls even if the adapter ignores the signal", async () => {
  const controller = new AbortController();
  const generateText = vi.fn(() => new Promise<string>(() => {}));
  const result = skillTrial({ generateText }, { primary: "a", previous: "b" }, run, controller.signal);
  controller.abort();
  await expect(result).rejects.toThrow();
  expect(generateText).toHaveBeenCalledOnce();
});

it("gives each revision the same inputs without exposing the grading rule", async () => {
  const prompts: string[] = [];
  const test = { ...example, check: "contains" as const, expected: "check-marker" };
  const result = await skillTrial({ generateText: async prompt => {
    prompts.push(prompt);
    return prompt.includes("old-body") ? "check-marker" : "other";
  } }, { primary: "new-body", previous: "old-body" }, { ...run, cases: [test] }, new AbortController().signal);
  expect(prompts).toHaveLength(2);
  for (const prompt of prompts) {
    expect(prompt).toContain(test.input);
    expect(prompt).not.toContain(test.expected);
  }
  expect(result).toMatchObject({ rows: [{ candidate: { verdict: "fail" }, baseline: { verdict: "pass" } }] });
});
