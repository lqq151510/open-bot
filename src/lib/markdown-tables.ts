import { fromMarkdown } from "mdast-util-from-markdown";
import { TRANSCRIPT_WINDOW_SIZE } from "./transcript-window";

const DELIMITER_CELL = /^:?-+:?$/;

const DELIMITER_RUN = /\|(?:\s*:?-+:?\s*\|)+/;

function cells(row: string): string[] {
  const parts = row.trim().split("|");
  if (parts[0]?.trim() === "") parts.shift();
  if (parts.at(-1)?.trim() === "") parts.pop();
  return parts.map((cell) => cell.trim());
}

const row = (values: string[]): string => `| ${values.join(" | ")} |`;

function isDelimiterRow(line: string): boolean {
  if (!line.includes("|")) return false;
  const parts = cells(line);
  return parts.length > 0 && parts.every((cell) => DELIMITER_CELL.test(cell));
}

const looksLikeRow = (line: string): boolean => cells(line).length >= 2 && line.includes("|");

function fitDelimiter(line: string, count: number): string {
  const supplied = cells(line);
  return row(Array.from({ length: count }, (_, i) => supplied[i] ?? "---"));
}

function splitInlineTable(line: string): string[] | null {
  if (!/^ {0,3}\|/.test(line)) return null;
  const match = DELIMITER_RUN.exec(line);
  if (!match) return null;
  const header = line.slice(0, match.index);
  const body = line.slice(match.index + match[0].length);
  const headers = cells(header);
  if (headers.length < 2 || !header.trimEnd().endsWith("|")) return null;
  if (body.trim() !== "" && !body.trimStart().startsWith("|")) return null;

  const lines = [row(headers), fitDelimiter(match[0], headers.length)];
  let chunk: string[] = [];
  let boundary = false;
  for (const value of cells(body)) {
    if (boundary) {
      boundary = false;
      if (value === "") continue;
    }
    chunk.push(value);
    if (chunk.length === headers.length) {
      lines.push(row(chunk));
      chunk = [];
      boundary = true;
    }
  }
  if (chunk.length > 0) {
    while (chunk.length < headers.length) chunk.push("");
    lines.push(row(chunk));
  }
  return lines;
}

function repairParagraph(text: string): string {
  const source = text.split("\n");
  const out: string[] = [];
  let inTable = false;

  for (const [index, line] of source.entries()) {
    if (inTable && line.includes("|")) {
      out.push(line);
      continue;
    }
    inTable = false;

    const inlineMatch = DELIMITER_RUN.exec(line);
    if (inlineMatch && !isDelimiterRow(line) && !isDelimiterRow(source[index + 1] ?? "")) {
      const split = splitInlineTable(line);
      if (split) {
        if (out.length > 0 && out.at(-1)?.trim() !== "" && !looksLikeRow(out.at(-1) ?? "")) out.push("");
        out.push(...split);
        continue;
      }
    }

    if (isDelimiterRow(line)) {
      const header = out.at(-1) ?? "";
      if (looksLikeRow(header)) {
        inTable = true;
        // GFM: a table cannot interrupt a paragraph, so the header needs a blank line above it.
        const before = out.at(-2);
        if (before !== undefined && before.trim() !== "" && !looksLikeRow(before)) {
          out.splice(out.length - 1, 0, "");
        }
        // GFM needs the delimiter's cell count to match the header's exactly.
        const width = cells(header).length;
        if (cells(line).length !== width) {
          out.push(fitDelimiter(line, width));
          continue;
        }
      }
    }

    out.push(line);
  }

  return out.join("\n");
}

interface TableRange { start: number; end: number }
interface Insertion { at: number; value: string }
interface TableLayout {
  source: string;
  ranges: TableRange[];
  insertions: Insertion[];
  hasDefinitions: boolean;
}

type Paragraph = Extract<ReturnType<typeof fromMarkdown>["children"][number], { type: "paragraph" }>;

function rowShape(line: string) {
  if (/^(?: {4}| *\t)/.test(line)) return;
  const trimmed = line.trim();
  const fields = trimmed.split(/(?<!\\)\|/);
  if (fields.length < 2) return;
  const left = fields[0] === "", right = fields.at(-1) === "";
  if (left) fields.shift();
  if (right) fields.pop();
  if (!fields.length || fields.every((field) => !field.trim())) return;
  return { width: fields.length, left, right, spaced: /\s\|\s/.test(trimmed) };
}

function tableRanges(node: Paragraph, text: string, ranges: TableRange[], insertions: Insertion[]) {
  const start = node.position!.start.offset!;
  const end = node.position!.end.offset!;
  const paragraph = text.slice(start, end);
  const lines = [...paragraph.matchAll(/[^\r\n]+/g)].map((match) => ({
    value: match[0], start: start + match.index, end: start + match.index + match[0].length,
  }));
  const blocked = new Set<number>();
  for (const child of node.children) {
    if (child.type === "text" || child.type === "break") continue;
    const pos = child.position!;
    if (pos.start.line === pos.end.line && !/(?<!\\)\|/.test(text.slice(pos.start.offset, pos.end.offset))) continue;
    for (let line = pos.start.line; line <= pos.end.line; line++) blocked.add(line - node.position!.start.line);
  }
  const shapes = lines.map((line, index) => blocked.has(index) ? undefined : rowShape(line.value));
  for (let i = 0; i + 1 < lines.length; i++) {
    const header = shapes[i];
    if (!header || isDelimiterRow(lines[i].value)) continue;
    const explicit = isDelimiterRow(lines[i + 1].value);
    const matches = (n: number) => {
      const data = shapes[n];
      return data && data.width === header.width && data.left === header.left && data.right === header.right;
    };
    if (!explicit && (header.width < 2 || !matches(i + 1))) continue;
    let last = i + 1;
    while (last + 1 < lines.length && (explicit ? /^ {0,3}\|/.test(lines[last + 1].value) || shapes[last + 1] : matches(last + 1))) last++;
    if (!explicit) {
      // Bare compact pipes also occur in expressions. A third matching row distinguishes the tabular form.
      if (!header.left && !header.right && !(header.spaced && shapes[i + 1]?.spaced) && last === i + 1) continue;
      const newline = text.slice(lines[i].end, lines[i + 1].start);
      if (i > 0) insertions.push({ at: lines[i].start, value: newline });
      insertions.push({ at: lines[i].end, value: newline + row(Array<string>(header.width).fill("---")) });
      if (last < lines.length - 1) insertions.push({ at: lines[last].end, value: newline });
    }
    ranges.push({ start: lines[i].start, end: lines[last].end });
    i = last;
  }
}

const layouts = new Map<string, TableLayout>();

export function markdownTableLayout(text: string): TableLayout {
  const cached = layouts.get(text);
  if (cached) return cached;
  const layout: TableLayout = { source: text, ranges: [], insertions: [], hasDefinitions: false };
  if (!text.includes("|") || (!text.includes("\n") && !DELIMITER_RUN.test(text))) return layout;
  const out: string[] = [];
  let cursor = 0;
  const hasImages = text.includes("![");
  for (const node of fromMarkdown(text).children) {
    if (node.type === "definition") layout.hasDefinitions = true;
    if (node.type !== "paragraph") continue;
    const start = node.position!.start.offset!, end = node.position!.end.offset!;
    const paragraph = text.slice(start, end);
    if (!paragraph.includes("|")) continue;
    const firstInsertion = layout.insertions.length;
    tableRanges(node, text, layout.ranges, layout.insertions);
    let repaired = paragraph;
    if (firstInsertion < layout.insertions.length) {
      const pieces: string[] = [];
      let from = start;
      for (const { at, value } of layout.insertions.slice(firstInsertion)) {
        pieces.push(text.slice(from, at), value);
        from = at;
      }
      repaired = pieces.join("") + text.slice(from, end);
    }
    if (!hasImages && !/[`\\]/.test(paragraph)) repaired = repairParagraph(repaired);
    out.push(text.slice(cursor, start), repaired);
    cursor = end;
  }
  layout.source = out.join("") + text.slice(cursor);
  if (layouts.size >= TRANSCRIPT_WINDOW_SIZE * 2) layouts.delete(layouts.keys().next().value!);
  layouts.set(text, layout);
  return layout;
}

export function repairMarkdownTables(text: string): string {
  return markdownTableLayout(text).source;
}
