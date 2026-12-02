// Security: Shiki's output is generator-escaped; nothing else reaches the DOM as HTML.
import { useEffect, useMemo, useRef, useState } from "react";
import { highlightFence, HIGHLIGHT_MAX_LINE } from "@/lib/code-highlighter";
import { backgroundHighlight, needsBackgroundHighlight } from "@/lib/code-highlight-queue";
import { Check, Copy, Download, MoreHorizontal, WrapText, X } from "lucide-react";

import { cn } from "@/lib/cn";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useNearScreen } from "@/lib/on-screen";
import { countLines, downloadSnippetFile, formatLineCount, getLanguageDisplayName, getSnippetFileName } from "../lib/code-block";
import { SidebarPopoverMenu, type SidebarMenuItem } from "./SidebarPopoverMenu";

const highlightCache = new Map<string, string>();
export const HIGHLIGHT_CACHE_MAX = 200;
export const HIGHLIGHT_CACHE_MAX_CHARS = 4 * 1024 * 1024;
function rememberHighlight(key: string, html: string) {
  if (html.length > HIGHLIGHT_CACHE_MAX_CHARS) return;
  highlightCache.set(key, html);
  let chars = 0;
  for (const cached of highlightCache.values()) chars += cached.length;
  for (const [oldest, oldestHtml] of highlightCache) {
    if (highlightCache.size <= HIGHLIGHT_CACHE_MAX && chars <= HIGHLIGHT_CACHE_MAX_CHARS) break;
    highlightCache.delete(oldest);
    chars -= oldestHtml.length;
  }
}

/** A short stable hash for cache keys. */
export const codeHash = (s: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
};

const highlightKey = (lang: string, code: string) => `${lang}:${codeHash(code)}`;
// Shiki tokenizes on the renderer's main thread: 100 KB of TypeScript took 1.1 s, 1 MB took 12 s.
export const HIGHLIGHT_MAX_CHARS = 100_000;

export interface CodeBlockProps {
  code: string;
  lang: string;
  initialWrap?: boolean;
}

const PLATE_BUTTON = "inline-flex size-7 items-center justify-center rounded-full text-ink-secondary transition-colors hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60";

/** Simple mode's hover plate on a code block or diagram: Copy, and a ⋯ menu for the rest. It shows on hover, on
 * keyboard focus and always on touch screens, and stays while its menu is open. */
export function CodePlate({ copied, onCopy, copyLabel, items }: {
  copied: "idle" | "copied" | "failed";
  onCopy: () => void;
  copyLabel: string;
  items: SidebarMenuItem[];
}) {
  return (
    <div data-code-plate className="absolute end-1 top-1 z-[1] flex gap-0.5 rounded-full bg-composer p-0.5 opacity-0 ring-[0.5px] ring-ink/10 transition-opacity focus-within:opacity-100 group-hover/code:opacity-100 touch:opacity-100 has-[[aria-expanded=true]]:opacity-100">
      <button type="button" onClick={onCopy} className={PLATE_BUTTON}
        title={copied === "copied" ? t("code.copiedTitle") : copied === "failed" ? t("common.copyFailed") : copyLabel}
        aria-label={copied === "copied" ? t("code.copiedTitle") : copied === "failed" ? t("common.copyFailed") : copyLabel}>
        {copied === "failed" ? <X size={14} className="text-danger" aria-hidden="true" />
          : copied === "copied" ? <Check size={14} className="text-success" aria-hidden="true" />
            : <Copy size={14} aria-hidden="true" />}
      </button>
      {copied !== "idle" && <span role="status" className="sr-only">{copied === "failed" ? t("common.copyFailed") : t("code.copiedTitle")}</span>}
      <SidebarPopoverMenu items={items} ariaLabel={t("chat.more")} placement="below" triggerClassName="rounded-full" triggerTitle={t("chat.more")}
        renderTrigger={() => <span className={PLATE_BUTTON}><MoreHorizontal size={14} aria-hidden="true" /></span>} />
    </div>
  );
}

export function CodeBlock({ code, lang, initialWrap = false }: CodeBlockProps) {
  const simple = !useAdvancedMode();
  const frame = useRef<HTMLDivElement>(null);
  // A long chat can hold dozens of blocks: coloured ones are thousands of spans to style and lay out on every switch,
  // so a block is coloured only once it comes near the screen.
  const near = useNearScreen(frame);
  const highlightable = code.length <= HIGHLIGHT_MAX_CHARS && (code.length < HIGHLIGHT_MAX_LINE || /[\r\n]/.test(code));
  const key = useMemo(() => near && highlightable ? highlightKey(lang, code) : null, [near, highlightable, lang, code]);
  const [paint, setPaint] = useState<{ key: string; html: string } | null>(null);
  const html = key && (paint?.key === key ? paint.html : highlightCache.get(key));
  // React compares dangerouslySetInnerHTML by identity: a fresh object each render rebuilds the highlighted DOM.
  const markup = useMemo(() => (html ? { __html: html } : null), [html]);
  const { state: copied, copy } = useCopyFeedback(code);
  const [wrapLines, setWrapLines] = useState(initialWrap);
  useEffect(() => {
    setWrapLines(initialWrap);
  }, [initialWrap]);

  useEffect(() => {
    if (!key || highlightCache.has(key)) return;
    const controller = new AbortController();
    const result = needsBackgroundHighlight(code) ? backgroundHighlight(code, lang, controller.signal) : highlightFence(code, lang || "text");
    result
      .then((out) => {
        if (controller.signal.aborted || !out) return;
        rememberHighlight(key, out);
        setPaint({ key, html: out });
      })
      .catch(() => {
      });
    return () => {
      controller.abort();
    };
  }, [code, lang, key]);

  const download = () => {
    const filename = getSnippetFileName(lang);
    downloadSnippetFile(filename, code);
  };

  const displayLanguage = getLanguageDisplayName(lang);
  const lineCount = countLines(code);
  const body = (pad: string, plainInk: string) => markup ? (
    <div
      className={cn(`text-[13px] [&_pre]:!bg-transparent [&_pre]:m-0 ${pad}`, wrapLines
        ? "whitespace-pre-wrap break-words overflow-x-hidden [&_pre]:!whitespace-pre-wrap [&_pre]:!break-words [&_code]:!whitespace-pre-wrap [&_code]:!break-words"
        : "overflow-x-auto")}
      dangerouslySetInnerHTML={markup}
    />
  ) : (
    <pre className={cn(`text-[13px] ${pad.replaceAll("[&_pre]:", "")}`, plainInk, wrapLines ? "whitespace-pre-wrap break-words overflow-x-hidden" : "overflow-x-auto")}>
      {code}
    </pre>
  );

  if (simple) {
    return (
      <div ref={frame} dir="ltr" className="chat-code-block group/code relative my-2.5 overflow-hidden rounded-lg bg-ink/[0.04]">
        <CodePlate copied={copied} onCopy={copy} copyLabel={t("code.copyTitle")} items={[
          { key: "wrap", label: t("code.wrapLines"), icon: <WrapText size={14} aria-hidden="true" />, active: wrapLines, onSelect: () => setWrapLines((wrap) => !wrap) },
          { key: "save", label: t("code.saveAsFile"), icon: <Download size={14} aria-hidden="true" />, onSelect: download },
          { key: "about", label: t("code.caption", { language: displayLanguage, lines: formatLineCount(lineCount) }), disabled: true, separatorBefore: true, onSelect: () => {} },
        ]} />
        {body("leading-5 [&_pre]:px-3 [&_pre]:py-2", "text-ink-secondary")}
      </div>
    );
  }

  return (
    <div ref={frame} dir="ltr" className="chat-code-block my-2 overflow-hidden rounded-lg border border-hairline/40 bg-inset">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline/30 bg-raised/30 px-3 py-1.5 text-xs">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span title={displayLanguage} className="min-w-0 truncate rounded border border-hairline/40 bg-raised px-1.5 py-0.5 text-[11px] font-medium tracking-wide text-ink select-none">
            {displayLanguage}
          </span>
          {lineCount > 0 && (
            <span className="shrink-0 whitespace-nowrap text-[11px] text-ink-secondary select-none">
              {formatLineCount(lineCount)}
            </span>
          )}
        </div>
        <div className="chat-code-actions flex shrink-0 items-center gap-1 whitespace-nowrap">
          <button
            type="button"
            onClick={() => setWrapLines((w) => !w)}
            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors ${
              wrapLines
                ? "bg-accent/15 text-accent font-medium"
                : "text-ink-secondary hover:bg-raised hover:text-ink"
            }`}
            title={wrapLines ? t("code.unwrapLong") : t("code.wrapLong")}
            aria-label={wrapLines ? t("code.unwrapLong") : t("code.wrapLong")}
            aria-pressed={wrapLines}
          >
            <WrapText size={12} aria-hidden="true" />
            <span>{wrapLines ? t("code.unwrap") : t("code.wrap")}</span>
          </button>
          <button
            type="button"
            onClick={download}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-raised hover:text-ink transition-colors"
            title={t("code.saveTitle")}
            aria-label={t("code.saveTitle")}
          >
            <Download size={12} aria-hidden="true" />
            <span>{t("code.save")}</span>
          </button>
          <button
            type="button"
            onClick={copy}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-raised hover:text-ink transition-colors"
            title={copied === "copied" ? t("code.copiedTitle") : copied === "failed" ? t("common.copyFailed") : t("code.copyTitle")}
            aria-label={copied === "copied" ? t("code.copiedAria") : copied === "failed" ? t("common.copyFailed") : t("code.copyAria")}
          >
            {copied === "failed" ? <X size={12} className="text-danger" aria-hidden="true" />
              : copied === "copied" ? <Check size={12} className="text-success" aria-hidden="true" />
                : <Copy size={12} aria-hidden="true" />}
            <span aria-hidden="true" className="hidden max-sm:inline touch:inline">{t("code.copy")}</span>
            <span role="status" className={`max-sm:sr-only touch:sr-only ${copied === "failed" ? "text-danger font-medium" : copied === "copied" ? "text-success font-medium" : ""}`}>
              {copied === "failed" ? t("common.copyFailed") : copied === "copied" ? t("code.copied") : t("code.copy")}
            </span>
          </button>
        </div>
      </div>
      {body("leading-relaxed [&_pre]:p-3", "text-ink")}
    </div>
  );
}
