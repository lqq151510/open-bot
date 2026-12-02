import { randomUUID } from "node:crypto";
import type { StatementSync } from "node:sqlite";
import type { LiveTranscriptPage } from "../shared/live-call-wire.ts";
import type { RecallHit } from "./message-db.ts";
import { rangeClause, type RecallRange } from "./message-search-query.ts";

export function createLiveTranscriptQueries(prepare: (sql: string) => StatementSync, allRecallTerms: (query: string) => string[]) {
  function saveCallTranscriptPage(threadId: string, callId: string, text: string): void {
    prepare("INSERT INTO live_transcript_pages (thread_id, call_id, page, id, at, text) " +
      "SELECT ?, ?, COALESCE(MAX(page), 0) + 1, ?, ?, ? FROM live_transcript_pages WHERE thread_id = ? AND call_id = ?")
      .run(threadId, callId, randomUUID(), Date.now(), text, threadId, callId);
  }

  function callTranscriptPage(threadId: string, callId: string, number: number) {
    return prepare("SELECT page, text, (SELECT MAX(page) FROM live_transcript_pages WHERE thread_id = ? AND call_id = ?) AS pages " +
      "FROM live_transcript_pages WHERE thread_id = ? AND call_id = ? AND page = ?")
      .get(threadId, callId, threadId, callId, number) as LiveTranscriptPage | undefined;
  }

  function findCallTranscriptPages(threadId: string, query: string, limit: number, range?: RecallRange): RecallHit[] {
    const window = rangeClause(range, "at");
    const terms = query ? allRecallTerms(query).slice(0, 16).map((term) => term.toLowerCase()) : [];
    if (query && !terms.some((term) => /[\p{L}\p{N}]/u.test(term))) return [];
    const rows = prepare(
      "SELECT id, at, text FROM live_transcript_pages WHERE thread_id = ?" + window.sql +
      " AND NOT EXISTS (SELECT 1 FROM json_each(?) AS term WHERE instr('voice call transcript 通话文字记录 通話文字紀錄 ' || lower(text), term.value) = 0)" +
      " ORDER BY at DESC, rowid DESC LIMIT ?",
    ).all(threadId, ...window.params, JSON.stringify(terms), limit) as Array<{ id: string; at: number; text: string }>;
    return rows.map((row) => {
      const start = Math.max(0, row.text.toLowerCase().indexOf(terms[0] ?? "") - 55);
      return { threadId, messageId: row.id, at: row.at, role: "bot", snippet: `Voice call transcript: ${row.text.slice(start, start + 150)}` };
    });
  }

  function readCallTranscriptPage(threadId: string, messageId: string) {
    const row = prepare("SELECT p.at, p.text, older.id AS previous, later.id AS next FROM live_transcript_pages AS p " +
      "LEFT JOIN live_transcript_pages AS older ON older.thread_id = p.thread_id AND older.call_id = p.call_id AND older.page = p.page - 1 " +
      "LEFT JOIN live_transcript_pages AS later ON later.thread_id = p.thread_id AND later.call_id = p.call_id AND later.page = p.page + 1 " +
      "WHERE p.thread_id = ? AND p.id = ?").get(threadId, messageId) as { at: number; text: string; previous: string | null; next: string | null } | undefined;
    if (!row) return null;
    const navigation = [row.previous && `Previous page: message ${row.previous}`, row.next && `Next page: message ${row.next}`].filter(Boolean).join("\n");
    return { threadId, messageId, at: row.at, role: "bot", text: `Voice call transcript\n${row.text}${navigation ? "\n\n" + navigation : ""}` };
  }

  return { saveCallTranscriptPage, callTranscriptPage, findCallTranscriptPages, readCallTranscriptPage };
}
