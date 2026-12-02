import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { LoaderCircle, Table2 } from "lucide-react";
import { requestMessageFile, type MessageAttachmentContext } from "./AttachmentPreview";
import { RichTable, TableDialog } from "./RichTable";
import { TABLE_FILE_MAX_BYTES, tableDelimiter, type TextTable } from "@/lib/table-data";
import type { WorkbookSheet } from "@/lib/workbook-data";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";

async function readTableChunks(response: Response, signal: AbortSignal, maxBytes: number, take: (chunk: Uint8Array) => void): Promise<number> {
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel(); throw new Error("size");
  }
  const reader = response.body?.getReader();
  if (!reader) return 0;
  let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) throw new Error("size");
      take(part.value);
    }
    return size;
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

/** A preview limit, not a download limit: chunked responses are bounded too. */
export async function readTableResponse(response: Response, signal: AbortSignal, maxBytes = TABLE_FILE_MAX_BYTES): Promise<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  await readTableChunks(response, signal, maxBytes, (chunk) => { text += decoder.decode(chunk, { stream: true }); });
  return text + decoder.decode();
}

async function readWorkbookResponse(response: Response, signal: AbortSignal): Promise<ArrayBuffer> {
  const chunks: Uint8Array[] = [];
  const size = await readTableChunks(response, signal, TABLE_FILE_MAX_BYTES, (chunk) => chunks.push(chunk));
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes.buffer;
}

type TableFormat = NonNullable<ReturnType<typeof tableDelimiter>> | "xlsx";
const tableFormat = (name: string): TableFormat | null => /\.xlsx$/i.test(name) ? "xlsx" : tableDelimiter(name);

export function TableFileButton({ path, name, message }: { path: string; name: string; message: MessageAttachmentContext }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const format = tableFormat(name) ?? tableFormat(path);
  if (!format) return null;
  return <>
    <button ref={trigger} type="button" className="table-action" title={t("table.preview", { name })} aria-label={t("table.preview", { name })} onClick={() => setOpen(true)}><Table2 size={14} /></button>
    {open && <TableDialog title={name} returnFocus={trigger.current} onClose={() => setOpen(false)}><TableFileContent key={`${message.threadId}:${message.messageId}:${path}`} path={path} name={name} message={message} format={format} /></TableDialog>}
  </>;
}

function TableFileContent({ path, name, message, format }: {
  path: string; name: string; message: MessageAttachmentContext; format: TableFormat;
}) {
  const [attempt, setAttempt] = useState(0);
  const [table, setTable] = useState<TextTable | null>(null);
  const [sheets, setSheets] = useState<WorkbookSheet[]>([]);
  const [activeSheet, setActiveSheet] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const tabGroup = useId();
  useEffect(() => {
    const controller = new AbortController();
    let worker: Worker | undefined;
    setError(null);
    setTable(null);
    setSheets([]);
    setActiveSheet(0);
    const fail = (reason: string) => {
      if (!controller.signal.aborted) setError(reason);
      worker?.terminate();
    };
    void (async () => {
      try {
        const response = await requestMessageFile(path, message, controller.signal);
        const content = await (format === "xlsx" ? readWorkbookResponse(response, controller.signal) : readTableResponse(response, controller.signal));
        controller.signal.throwIfAborted();
        worker = format === "xlsx" ? new Worker(new URL("../lib/workbook-file.worker.ts", import.meta.url), { type: "module" })
          : new Worker(new URL("../lib/table-file.worker.ts", import.meta.url), { type: "module" });
        worker.onmessage = (event: MessageEvent<{ table?: TextTable; sheets?: WorkbookSheet[]; error?: string }>) => {
          if (event.data.error) fail(event.data.error);
          else if (!controller.signal.aborted) {
            if (event.data.table) setTable(event.data.table);
            if (event.data.sheets) setSheets(event.data.sheets);
          }
          worker?.terminate();
        };
        worker.onerror = () => fail("format");
        if (typeof content === "string") worker.postMessage({ text: content, delimiter: format });
        else worker.postMessage(content, [content]);
      } catch (reason) { fail(reason instanceof Error && reason.message === "size" ? "size" : "load"); }
    })();
    return () => { controller.abort(); worker?.terminate(); };
  }, [path, message.threadId, message.messageId, format, attempt]);
  const sheet = sheets[activeSheet];
  const selected = sheet?.table ?? table;
  const data = useMemo(() => selected && ({ columns: selected.headers.map((text) => ({ text })), rows: selected.rows.map((row) => row.map((text) => ({ text }))) }), [selected]);
  if (error) return <div className="p-8 text-center text-sm"><p role="alert" className="mb-3 text-ink-secondary">{t(error === "size" ? "table.tooLarge" : error === "columns" || error === "format" ? "table.invalid" : "table.loadFailed")}</p><button type="button" className="rounded-lg border border-hairline px-3 py-2 hover:bg-raised" onClick={() => setAttempt(attempt + 1)}>{t("chat.retry")}</button></div>;
  if (!data) return <div role="status" className="flex items-center justify-center gap-2 p-12 text-sm text-ink-secondary"><LoaderCircle size={16} className="animate-spin" />{t("table.loading")}</div>;
  const tabId = (index: number) => `${tabGroup}-${index}`;
  const panelId = `${tabGroup}-sheet`;
  const moveTab = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = event.key === "Home" ? 0 : event.key === "End" ? sheets.length - 1
      : event.key === "ArrowRight" ? (activeSheet + 1) % sheets.length
      : event.key === "ArrowLeft" ? (activeSheet + sheets.length - 1) % sheets.length : undefined;
    if (next === undefined) return;
    event.preventDefault();
    setActiveSheet(next);
    event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]")[next]?.focus();
  };
  const sheetPanel = sheet ? { id: panelId, labelledBy: tabId(activeSheet), tabs: (
    <div role="tablist" aria-label={t("table.sheets")} onKeyDown={moveTab}
      className="flex min-w-0 max-w-full items-stretch overflow-x-auto whitespace-nowrap sm:max-w-[60%]">
      {sheets.map(({ name }, index) => <button key={index} type="button" role="tab" id={tabId(index)}
        aria-controls={panelId} aria-selected={index === activeSheet} tabIndex={index === activeSheet ? 0 : -1}
        className={cn("max-w-52 shrink-0 truncate rounded-md px-2.5 py-1 text-[13px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent touch:min-h-10",
          index === activeSheet ? "bg-raised font-medium text-ink" : "text-ink-secondary hover:bg-raised/60")}
        title={name} onClick={() => setActiveSheet(index)}>{name}</button>)}
    </div>
  ) } : undefined;
  return <RichTable {...data} name={sheet?.name ?? name} sheetPanel={sheetPanel} expanded />;
}
