import { afterEach, beforeEach, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("document", { compatMode: "CSS1Compat" });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.doUnmock("rehype-katex");
  vi.doUnmock("katex/dist/katex.min.css");
  vi.doUnmock("mdast-util-from-markdown");
});

it("renders an unbroken word without a Markdown parse and still parses links, math and image positions", async () => {
  const parser = vi.fn((await vi.importActual<typeof import("mdast-util-from-markdown")>("mdast-util-from-markdown")).fromMarkdown);
  vi.doMock("mdast-util-from-markdown", async (actual) => ({ ...await actual(), fromMarkdown: parser }));
  const { ChatMarkdown, normalizeMathDelimiters, messageNeedsKatex } = await import("./ChatMarkdown");
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const render = (text: string) => renderToStaticMarkup(createElement(ChatMarkdown, { text }));
  const word = "مرحبا".repeat(10_000);
  expect(render(word)).toContain(`<p dir="rtl">${word}</p>`);
  expect(messageNeedsKatex(word)).toBe(false);
  expect(normalizeMathDelimiters("Plain English text with spaces.")).toBe("Plain English text with spaces.");
  expect(parser).not.toHaveBeenCalled();
  expect(render("https://example.com/notes")).toContain('href="https://example.com/notes"');
  expect(messageNeedsKatex("\\(x+1\\)")).toBe(true);
  const offsets = new Map<number, number>();
  const image = "See ![map](map.png)";
  normalizeMathDelimiters(image, offsets);
  expect(offsets.get(image.indexOf("!["))).toBe(image.indexOf("!["));
  expect(parser).toHaveBeenCalled();
});

it("keeps concurrent callers waiting until the stylesheet is ready", async () => {
  let release!: () => void;
  let loading = false;
  const css = new Promise<void>(resolve => { release = resolve; });
  vi.doMock("katex/dist/katex.min.css", async () => {
    loading = true;
    await css;
    return {};
  });
  const { ensureChatKatex } = await import("./ChatMarkdown");
  const first = ensureChatKatex();
  await vi.waitFor(() => expect(loading).toBe(true));
  const second = ensureChatKatex();
  release();
  await Promise.all([first, second]);
  expect(second).toBe(first);
});

it.each(["rehype-katex", "katex/dist/katex.min.css"])("can retry a failed %s download", async moduleName => {
  vi.doMock(moduleName, () => { throw new Error("Download failed"); });
  const { ensureChatKatex } = await import("./ChatMarkdown");
  await expect(ensureChatKatex()).rejects.toThrow();
  vi.doMock(moduleName, async () => moduleName === "rehype-katex"
    ? await vi.importActual(moduleName)
    : {});
  await expect(ensureChatKatex()).resolves.toBeUndefined();
});
