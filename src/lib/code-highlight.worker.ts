import { createHighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import type { workerFenceRequest } from "./code-highlighter";

self.onmessage = async ({ data }: MessageEvent<Awaited<ReturnType<typeof workerFenceRequest>>>) => {
  try {
    const highlighter = await createHighlighterCore({ themes: data.themes, langs: data.grammars, engine: createJavaScriptRegexEngine() });
    self.postMessage(highlighter.codeToHtml(data.code, data.options));
  }
  catch { self.postMessage(null); }
};
