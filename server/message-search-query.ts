import type { DatabaseSync } from "node:sqlite";
import { MAX_ANSWER_ECHO, parseAskQuestions, pickedOptionLabels, questionAnswersByQuestion } from "../shared/ask-question.ts";
import type { WireMessage } from "../shared/wire.ts";
import { redactSecretsInText } from "./redact.ts";

export interface SearchHit {
  threadId: string;
  messageId: string;
  at: number;
  role: string;
  kind: string;
  snippet: string;
  matchStart: number;
  matchLength: number;
  from?: string;
}

export function searchMessagesInDatabase(database: DatabaseSync, query: string, limit = 40, threadId?: string): SearchHit[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const pattern = `%${needle.replace(/([\\%_])/g, "\\$1")}%`;
  const scope = threadId ? "thread_id = ? AND " : "";
  const statement = database.prepare(
    "SELECT thread_id, id, at, role, kind, text, json_extract(json, '$.tool.name') AS tool_name, json_extract(json, '$.from.name') AS from_name FROM messages " +
      `WHERE ${scope}((kind = 'text' AND text IS NOT NULL AND lower(text) LIKE ? ESCAPE '\\') ` +
      "   OR (kind = 'activity' AND tool_name IS NOT NULL AND lower(tool_name) LIKE ? ESCAPE '\\')) " +
      "ORDER BY at DESC LIMIT ?",
  );
  const rows = (threadId
    ? statement.all(threadId, pattern, pattern, limit)
    : statement.all(pattern, pattern, limit)) as Array<{
    thread_id: string;
    id: string;
    at: number;
    role: string;
    kind: string;
    text: string | null;
    tool_name: string | null;
    from_name: string | null;
  }>;
  return rows.map((row) => {
    const haystack = row.kind === "activity" ? (row.tool_name ?? "") : (row.text ?? "");
    const hitAt = Math.max(0, haystack.toLowerCase().indexOf(needle));
    const start = Math.max(0, hitAt - 60);
    const end = Math.min(haystack.length, hitAt + needle.length + 90);
    const head = start > 0 ? "…" : "";
    const body = haystack.slice(start, end).replace(/\s+/g, " ").trim();
    const snippet = head + body + (end < haystack.length ? "…" : "");
    const folded = needle.replace(/\s+/g, " ");
    const matchStart = snippet.toLowerCase().indexOf(folded);
    return {
      threadId: row.thread_id,
      messageId: row.id,
      at: row.at,
      role: row.role,
      kind: row.kind,
      snippet,
      matchStart: matchStart < 0 ? head.length : matchStart,
      matchLength: matchStart < 0 ? 0 : folded.length,
      ...(row.from_name ? { from: row.from_name } : {}),
    };
  });
}

export const PEER_NOTE_HEAD_CHARS = 160;
export const SNIPPET_TOKENS = 48;

export const CJK_TEXT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const cjkBoundary = /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}]/u.source;
const STARTS_WITH_CJK = new RegExp(`^${cjkBoundary}`, "u");
const ENDS_WITH_CJK = new RegExp(`${cjkBoundary}$`, "u");

export function conversationQuery(query: string): string {
  if (!CJK_TEXT.test(query)) return query;
  return query.split(/(\p{P}+)/u).map((part, index, parts) => {
    if (index % 2 === 0) return part;
    const previous = parts[index - 1], next = parts[index + 1];
    if (/^[，。！？；：、]+$/u.test(part)) return " ";
    const edge = !previous || !next || /\s$/u.test(previous) || /^\s/u.test(next);
    if (edge && /^[\p{Ps}\p{Pe}\p{Pi}\p{Pf}.,!?;:'"…]+$/u.test(part)) return " ";
    const left = ENDS_WITH_CJK.test(previous);
    const right = STARTS_WITH_CJK.test(next);
    if (left && right && /^[・･·]$/u.test(part)) return part;
    return left || right ? " " : part;
  }).join("");
}

export interface RecallRange {
  since?: number;
  until?: number;
}

export function rangeClause(range: RecallRange | undefined, column: string): { sql: string; params: number[] } {
  const parts: string[] = [];
  const params: number[] = [];
  if (range?.since !== undefined) {
    parts.push(`${column} >= ?`);
    params.push(range.since);
  }
  if (range?.until !== undefined) {
    parts.push(`${column} <= ?`);
    params.push(range.until);
  }
  return { sql: parts.map((part) => ` AND ${part}`).join(""), params };
}

// SQLite lower() folds ASCII only without its optional ICU extension.
const sqliteLower = (value: string) => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

export function recallMessagesInDatabase(database: DatabaseSync, {
  match, literalTerms, threadIds, range, limit,
}: {
  match: string | null;
  literalTerms?: ReadonlySet<string>;
  threadIds: readonly string[];
  range?: RecallRange;
  limit: number;
}) {
  const literals = Array.from(literalTerms ?? [], sqliteLower);
  const [firstLiteral] = literals;
  if ((!match && !firstLiteral) || !threadIds.length) return [];
  const placeholders = threadIds.map(() => "?").join(", ");
  const window = rangeClause(range, "m.at");
  const source = match ? "messages_fts JOIN messages m ON m.rowid = messages_fts.rowid" : "messages m";
  const literalText = literals.some((term) => /[a-z]/.test(term)) ? "lower(m.text)" : "m.text";
  const snippet = firstLiteral ? `substr(m.text, max(1, instr(${literalText}, ?) - 60), 150)`
    : `snippet(messages_fts, 0, '[', ']', '…', ${SNIPPET_TOKENS})`;
  const literalFilter = firstLiteral
    ? ` AND m.text IS NOT NULL AND NOT EXISTS (SELECT 1 FROM json_each(?) AS term WHERE instr(${literalText}, term.value) = 0)`
    : "";
  const rows = database.prepare(
    "SELECT m.thread_id, m.id, m.at, m.role, m.kind, json_extract(m.json, '$.from.name') AS from_name, " +
      `json_extract(m.json, '$.peerAsk.name') AS peer_name, substr(m.text, 1, ${PEER_NOTE_HEAD_CHARS}) AS head, ` +
      `${snippet} AS snippet FROM ${source} ` +
      `WHERE ${match ? "messages_fts MATCH ? AND " : ""}m.kind IN ('text', 'digest') AND m.thread_id IN (${placeholders})${window.sql}${literalFilter} ` +
      `ORDER BY (m.kind = 'digest'), ${match ? "bm25(messages_fts), " : ""}m.at DESC LIMIT ?`,
  ).all(
    ...(firstLiteral ? [firstLiteral] : []),
    ...(match ? [match] : []),
    ...threadIds,
    ...window.params,
    ...(literals.length ? [JSON.stringify(literals)] : []),
    limit,
  ) as Array<{
    thread_id: string;
    id: string;
    at: number;
    role: string;
    kind: string;
    from_name: string | null;
    peer_name: string | null;
    head: string;
    snippet: string;
  }>;
  if (firstLiteral) for (const row of rows) {
    const start = sqliteLower(row.snippet).indexOf(firstLiteral);
    if (start < 0) continue;
    const end = start + firstLiteral.length;
    row.snippet = row.snippet.slice(0, start) + "[" + row.snippet.slice(start, end) + "]" + row.snippet.slice(end);
  }
  return rows;
}

const CHOICE_RECALL_MAX = 2_400;
const cleanChoiceText = (value: string) => redactSecretsInText(value).replace(/\s+/g, " ").trim();
const clipQuestion = (value: string) => cleanChoiceText(value).slice(0, 280);

export function selectedQuestionText(message: WireMessage, view: "snippet" | "read"): string | null {
  const { card } = message;
  if (message.kind !== "options" || message.role !== "bot" || message.secret || message.signIn || message.connector || message.inbox) return null;
  if (card?.requestType !== "question" || card.tool || card.accessRequest || card.outboundRequest || card.approvalScope ||
      card.expired || card.stopped || card.dismissed || card.answeredBy?.kind === "bot" || card.answered !== "answer" ||
      typeof card.answeredText !== "string" || card.answeredText.length > MAX_ANSWER_ECHO) return null;
  const questions = parseAskQuestions(card.questionRequest ?? {
    questions: [{ question: card.subtitle || card.title, options: card.options }],
  });
  if (!questions) return null;
  const answers = questionAnswersByQuestion(card.answeredText, questions);
  const resolved = questions.flatMap((question) => {
    const answer = answers[question.question];
    if (typeof answer !== "string" || !answer || !question.options.length) return [];
    const { labels, other } = pickedOptionLabels(answer, question);
    if (!labels.length || other !== undefined) return [];
    const summary = `Question: ${clipQuestion(question.question)}\nSelected: ${labels.map(clipQuestion).join(", ")}`;
    const details = view === "snippet" ? [] : labels.flatMap(label => {
      const description = question.options.find(option => option.label === label)?.description;
      return description ? [`\n- ${clipQuestion(label)}: ${cleanChoiceText(description)}`] : [];
    });
    return [{ summary, details }];
  });
  if (!resolved.length) return null;
  const summaries = resolved.map(({ summary }) => summary).join("\n\n");
  if (view === "snippet" || summaries.length >= CHOICE_RECALL_MAX) return summaries.slice(0, CHOICE_RECALL_MAX);
  let remaining = CHOICE_RECALL_MAX - summaries.length;
  return resolved.map(({ summary, details }) => {
    let section = summary;
    for (const line of details) {
      if (line.length > remaining) continue;
      section += line;
      remaining -= line.length;
    }
    return section;
  }).join("\n\n");
}

export function recentQuestionChoicesInDatabase(database: DatabaseSync, threadIds: readonly string[], range: RecallRange, limit: number) {
  const placeholders = threadIds.map(() => "?").join(", ");
  const window = rangeClause(range, "m.at");
  const rows = database.prepare(
    "SELECT m.thread_id, m.json FROM messages m WHERE m.kind = 'options' " +
      "AND json_extract(m.json, '$.card.requestType') = 'question' AND json_extract(m.json, '$.card.answered') = 'answer' " +
      `AND m.thread_id IN (${placeholders})${window.sql} ORDER BY m.at DESC`,
  ).iterate(...threadIds, ...window.params) as Iterable<{ thread_id: string; json: string }>;
  const hits: Array<{ threadId: string; messageId: string; at: number; role: string; snippet: string }> = [];
  for (const row of rows) {
    const message = JSON.parse(row.json) as WireMessage;
    const text = selectedQuestionText(message, "snippet");
    if (!text) continue;
    hits.push({ threadId: row.thread_id, messageId: message.id, at: message.at, role: message.role, snippet: text.replace(/\s+/g, " ") });
    if (hits.length >= limit) break;
  }
  return hits;
}
