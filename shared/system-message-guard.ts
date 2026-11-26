// Guards against internal runtime harness notifications leaking into user-facing
// assistant responses. When background tasks or subagents finish, ACP runtimes
// (like Google Antigravity or Anthropic harness) inject notifications into the model
// context using <SYSTEM_MESSAGE> wrappers. Confused or echoing models can sometimes
// regurgitate these blocks into the assistant message stream.

const PREAMBLE_REGEX = /^(?:The following is a|Notice: This is a)\s*<SYSTEM_(?:MESSAGE|NOTIFICATION)>[^\n]*\n?/gim;
const SYSTEM_TAG_BLOCK_REGEX = /(?:(?:The following is a|Notice: This is a)\s*<SYSTEM_(?:MESSAGE|NOTIFICATION)>[^\n]*\n*)?<SYSTEM_(?:MESSAGE|NOTIFICATION)>[\s\S]*?<\/SYSTEM_(?:MESSAGE|NOTIFICATION)>/gi;
const UNCLOSED_SYSTEM_TAG_REGEX = /(?:(?:The following is a|Notice: This is a)\s*<SYSTEM_(?:MESSAGE|NOTIFICATION)>[^\n]*\n*)?<SYSTEM_(?:MESSAGE|NOTIFICATION)>[\s\S]*$/gi;
const ORPHANED_TAG_REGEX = /<\/?SYSTEM_(?:MESSAGE|NOTIFICATION)>/gi;

const FILTERS = [SYSTEM_TAG_BLOCK_REGEX, UNCLOSED_SYSTEM_TAG_REGEX, PREAMBLE_REGEX, ORPHANED_TAG_REGEX];
type Removal = { at: number; length: number };

function filterHarnessText(text: string, removed?: Removal[][]): string {
  for (const pattern of FILTERS) {
    if (!removed) {
      text = text.replace(pattern, "");
      continue;
    }
    const step: Removal[] = [];
    text = text.replace(pattern, (match, at: number) => {
      step.push({ at, length: match.length });
      return "";
    });
    if (step.length) removed.unshift(step);
  }
  return text;
}

/** Strips leaked harness system messages and prompt injection preambles from text. */
export function stripLeakedSystemHarnessMessages(text: string | null | undefined): string {
  return typeof text === "string" ? filterHarnessText(text).trim() : "";
}

/** Markdown file requests refer to image positions in the stored message, before notices and whitespace were removed. */
export function messageDisplayText(raw: string): { text: string; originalOffset?: (offset: number) => number } {
  if (!raw.includes("![")) return { text: stripLeakedSystemHarnessMessages(raw) };
  const removed: Removal[][] = [];
  const filtered = filterHarnessText(raw, removed);
  const leading = filtered.length - filtered.trimStart().length;
  const text = filtered.trim();
  if (!leading && !removed.length) return { text };
  return { text, originalOffset(offset) {
    let source = offset + leading;
    for (const step of removed) {
      for (const gap of step) {
        if (gap.at > source) break;
        source += gap.length;
      }
    }
    return source;
  } };
}

/** Returns true if the message text consists entirely of leaked system harness messages. */
export function isPureLeakedSystemHarnessMessage(text: string | null | undefined): boolean {
  if (!text || typeof text !== "string") return false;
  const hasMarkers = /<SYSTEM_(?:MESSAGE|NOTIFICATION)>/i.test(text) || /The following is a <SYSTEM_/i.test(text);
  if (!hasMarkers) return false;
  return stripLeakedSystemHarnessMessages(text).length === 0;
}
