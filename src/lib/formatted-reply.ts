import { markdownTableLayout } from "./markdown-tables";

const TABLE_DIVIDER = /^ {0,3}\|? *:?-{3,}:? *\|/m;
const BLOCK_MARKDOWN = [
  /^ {0,3}(?:[-*+]|\d{1,3}[.)]) \S/m,
  /^ {0,3}#{1,6} \S/m,
  /^ {0,3}(?:```|~~~)/m,
  /^ {0,3}> ?\S/m,
  TABLE_DIVIDER,
];

/** A reply with block markdown (a list, heading, code, quote or table) reads as a document, not a chat line. */
export function isFormattedReply(text: string): boolean {
  return BLOCK_MARKDOWN.some((pattern) => pattern.test(text)) || markdownTableLayout(text).ranges.length > 0;
}

/** A formatted reply reads at prose width; one with a table takes the message's full width so every column shows,
 * and its prose stays at reading width (`.chat-wide` in styles.css). */
export function formattedReplyWidth(text: string): string {
  return TABLE_DIVIDER.test(text) || markdownTableLayout(text).ranges.length > 0
    ? "chat-wide w-full max-w-[var(--chat-card-pct)]"
    : "w-full max-w-[min(var(--chat-prose-max),var(--chat-card-pct))]";
}

export interface ReplyBlock {
  kind: "prose" | "table";
  text: string;
  sourceOffset?: number;
}

export function splitReplyBlocks(text: string): ReplyBlock[] {
  const { ranges, hasDefinitions } = markdownTableLayout(text);
  if (!ranges.length) return [{ kind: "prose", text }];
  // Markdown reference definitions are scoped to the whole document.
  if (hasDefinitions || /<(?:think|thought)>/i.test(text)) return [{ kind: "table", text }];
  const blocks: ReplyBlock[] = [];
  const push = (kind: ReplyBlock["kind"], start: number, end: number) => {
    const slice = text.slice(start, end);
    const body = slice.replace(/^[\r\n]+|[\r\n]+$/g, "");
    if (!body.trim()) return;
    const offset = start + slice.indexOf(body);
    blocks.push({ kind, text: body, ...(offset && body.includes("![") ? { sourceOffset: offset } : {}) });
  };
  let start = 0;
  for (const range of ranges) {
    push("prose", start, range.start);
    push("table", range.start, range.end);
    start = range.end;
  }
  push("prose", start, text.length);
  return blocks;
}
