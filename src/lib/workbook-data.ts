import { Uint8ArrayReader, ZipReader, type FileEntry } from "@zip.js/zip.js/lib/zip-core-native.js";
import { SaxesParser, type SaxesTagNS } from "saxes";
import { TABLE_FILE_MAX_BYTES, type TextTable } from "./table-data";

export interface WorkbookSheet { name: string; table: TextTable }

const MAX_ENTRIES = 512;
const MAX_SHEETS = 32;
const MAX_PART_BYTES = 8 * 1024 * 1024;
const MAX_XML_BYTES = 24 * 1024 * 1024;
const MAX_PREVIEW_TEXT = 12 * 1024 * 1024;
const MAX_ROWS = 100_001;
const MAX_COLUMNS = 200;
const MAX_CELLS = 500_000;
const SPREADSHEET = new Set(["http://schemas.openxmlformats.org/spreadsheetml/2006/main", "http://purl.oclc.org/ooxml/spreadsheetml/main"]);
const PACKAGE_RELATIONS = "http://schemas.openxmlformats.org/package/2006/relationships";
const DOCUMENT_RELATIONS = new Set(["http://schemas.openxmlformats.org/officeDocument/2006/relationships", "http://purl.oclc.org/ooxml/officeDocument/relationships"]);
function formatError(): never { throw new Error("format"); }
function sizeError(): never { throw new Error("size"); }

type XmlHandlers = {
  open(tag: SaxesTagNS, parents: readonly string[]): void;
  text?(text: string): void;
  close?(tag: SaxesTagNS): void;
};

class WorkbookArchive {
  private readonly reader: ZipReader<Uint8Array>;
  private readonly parts = new Map<string, FileEntry>();
  private expanded = 0;

  constructor(bytes: ArrayBuffer) {
    if (bytes.byteLength > TABLE_FILE_MAX_BYTES) sizeError();
    this.reader = new ZipReader(new Uint8ArrayReader(new Uint8Array(bytes)), { useWebWorkers: false });
  }

  async index() {
    let count = 0;
    for await (const entry of this.reader.getEntriesGenerator()) {
      if (++count > MAX_ENTRIES) sizeError();
      if (!entry.directory) {
        if (this.parts.has(entry.filename)) formatError();
        this.parts.set(entry.filename, entry);
      }
    }
  }

  async xml(path: string, handlers: XmlHandlers) {
    const entry = this.parts.get(path) ?? formatError();
    if (entry.encrypted || ![0, 8].includes(entry.compressionMethod)) formatError();
    if (entry.uncompressedSize > MAX_PART_BYTES || this.expanded + entry.uncompressedSize > MAX_XML_BYTES) sizeError();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const parser = new SaxesParser({ xmlns: true });
    const parents: string[] = [];
    parser.on("doctype", formatError);
    parser.on("opentag", (tag) => {
      if (parents.length >= 64) sizeError();
      handlers.open(tag, parents);
      parents.push(tag.local);
    });
    parser.on("closetag", (tag) => { parents.pop(); handlers.close?.(tag); });
    if (handlers.text) {
      parser.on("text", handlers.text);
      parser.on("cdata", handlers.text);
    }
    let size = 0, writeError: unknown;
    const output = new WritableStream<Uint8Array>({ write: (chunk) => {
      size += chunk.byteLength;
      this.expanded += chunk.byteLength;
      try {
        if (size > MAX_PART_BYTES || this.expanded > MAX_XML_BYTES) sizeError();
        parser.write(decoder.decode(chunk, { stream: true }));
      } catch (error) {
        writeError = error;
        throw error;
      }
    } });
    try { await entry.getData(output, { checkSignature: true }); }
    catch (error) { throw writeError ?? error; }
    parser.write(decoder.decode()).close();
  }

  async close() { await this.reader.close(); }
}

function localPart(base: string, target: string): string {
  const parts = target.startsWith("/") ? [] : base.split("/").slice(0, -1);
  for (const segment of target.replace(/^\//, "").split("/")) {
    const part = decodeURIComponent(segment);
    if (!part || /[\\/:?#]|\p{Cc}/u.test(part)) formatError();
    if (part === "..") {
      if (!parts.length) formatError();
      parts.pop();
    } else if (part !== ".") parts.push(part);
  }
  return parts.join("/") || formatError();
}

function relationsPath(part: string): string {
  const parts = part.split("/");
  const name = parts.pop();
  return [...parts, "_rels", `${name}.rels`].join("/");
}

async function relationships(archive: WorkbookArchive, part = "") {
  const links = new Map<string, { type: string; path: string }>();
  await archive.xml(relationsPath(part), { open(tag, parents) {
    if (!parents.length && (tag.uri !== PACKAGE_RELATIONS || tag.local !== "Relationships")) formatError();
    if (tag.uri !== PACKAGE_RELATIONS || tag.local !== "Relationship" || parents.length !== 1) return;
    const { Id, Type, Target, TargetMode } = tag.attributes;
    if (TargetMode?.value === "External" || !Type || !Target || !Id) return;
    const type = Type.value.slice(Type.value.lastIndexOf("/") + 1);
    if (!["officeDocument", "worksheet", "sharedStrings"].includes(type)) return;
    if (links.has(Id.value)) formatError();
    links.set(Id.value, { type, path: localPart(part, Target.value) });
  } });
  return links;
}

async function sheetsOf(archive: WorkbookArchive, workbook: string) {
  const sheets: Array<{ name: string; id: string }> = [];
  await archive.xml(workbook, { open(tag, parents) {
    if (!parents.length && (!SPREADSHEET.has(tag.uri) || tag.local !== "workbook")) formatError();
    if (!SPREADSHEET.has(tag.uri) || tag.local !== "sheet" || parents.at(-1) !== "sheets") return;
    const name = tag.attributes.name?.value;
    const state = tag.attributes.state?.value;
    if (state === "hidden" || state === "veryHidden") return;
    const id = Object.values(tag.attributes).find((attribute) => attribute.local === "id" && DOCUMENT_RELATIONS.has(attribute.uri))?.value;
    if (!name || name.length > 100 || !id || sheets.some((sheet) => sheet.id === id)) formatError();
    if (sheets.length >= MAX_SHEETS) sizeError();
    sheets.push({ name, id });
  } });
  return sheets;
}

async function stringsOf(archive: WorkbookArchive, path: string | undefined): Promise<string[]> {
  if (!path) return [];
  const values: string[] = [];
  let current: string | undefined, reading = false;
  await archive.xml(path, {
    open(tag, parents) {
      if (!parents.length && (!SPREADSHEET.has(tag.uri) || tag.local !== "sst")) formatError();
      if (!SPREADSHEET.has(tag.uri)) return;
      if (tag.local === "si" && parents.length === 1) current = "";
      if (current !== undefined && tag.local === "t" && !parents.includes("rPh")) reading = true;
    },
    text(text) { if (reading && current !== undefined) current += text; },
    close(tag) {
      if (!SPREADSHEET.has(tag.uri)) return;
      if (tag.local === "t") reading = false;
      if (tag.local === "si" && current !== undefined) {
        if (values.length >= MAX_CELLS) sizeError();
        values.push(current);
        current = undefined;
      }
    },
  });
  return values;
}

function columnLabel(index: number) {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name;
  return name;
}

function cellValue(value: string, type: string | undefined, strings: readonly string[]) {
  if (type === "s") return /^\d+$/u.test(value) ? strings[Number(value)] ?? formatError() : formatError();
  if (type === "b") return value === "1" || value === "true" ? "TRUE" : "FALSE";
  return value;
}

async function worksheet(archive: WorkbookArchive, part: string, strings: readonly string[], budget: { cells: number; text: number }): Promise<TextTable> {
  let row = -1, column = -1, width = 0;
  let reading = false, cell: { value: string; type?: string } | undefined;
  const rows: string[][] = [];
  await archive.xml(part, {
    open(tag, parents) {
      if (!parents.length && (!SPREADSHEET.has(tag.uri) || tag.local !== "worksheet")) formatError();
      if (!SPREADSHEET.has(tag.uri)) return;
      if (tag.local === "row" && parents.at(-1) === "sheetData") {
        row = tag.attributes.r ? Number(tag.attributes.r.value) - 1 : row + 1;
        column = -1;
      }
      if (tag.local === "c" && parents.at(-1) === "row" && parents.at(-2) === "sheetData") {
        const ref = tag.attributes.r?.value;
        if (ref) {
          const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/u.exec(ref) ?? formatError();
          column = [...match[1]!].reduce((index, letter) => index * 26 + letter.charCodeAt(0) - 64, 0) - 1;
          if (Number(match[2]) - 1 !== row) formatError();
        } else column += 1;
        cell = { value: "", type: tag.attributes.t?.value };
      }
      if (cell && (tag.local === "v" && parents.at(-1) === "c" || tag.local === "t" && cell.type === "inlineStr" && !parents.includes("rPh"))) reading = true;
    },
    text(text) { if (reading && cell) cell.value += text; },
    close(tag) {
      if (!SPREADSHEET.has(tag.uri)) return;
      if (tag.local === "v" || tag.local === "t") reading = false;
      if (tag.local !== "c" || !cell) return;
      const value = cell.value === "" ? "" : cellValue(cell.value, cell.type, strings);
      cell = undefined;
      if (!value) return;
      if (!Number.isSafeInteger(row) || row < 0 || column < 0) formatError();
      if (row >= MAX_ROWS || column >= MAX_COLUMNS) sizeError();
      width = Math.max(width, column + 1);
      if (budget.cells + Math.max(row + 1, rows.length) * width > MAX_CELLS) sizeError();
      budget.text += value.length;
      if (budget.text > MAX_PREVIEW_TEXT) sizeError();
      const values = rows[row] ??= [];
      if (values[column] !== undefined) formatError();
      values[column] = value;
    },
  });
  budget.cells += rows.length * width;
  const headers = Array.from({ length: width }, (_, index) => columnLabel(index));
  return { headers, rows: Array.from(rows, (row) => headers.map((_, index) => row?.[index] ?? "")) };
}

export async function parseWorkbook(bytes: ArrayBuffer): Promise<WorkbookSheet[]> {
  const archive = new WorkbookArchive(bytes);
  try {
    await archive.index();
    const root = await relationships(archive);
    const workbook = [...root.values()].find((link) => link.type === "officeDocument")?.path ?? formatError();
    const links = await relationships(archive, workbook);
    const tables = await sheetsOf(archive, workbook);
    const strings = await stringsOf(archive, [...links.values()].find((link) => link.type === "sharedStrings")?.path);
    const budget = { cells: 0, text: 0 };
    const sheets: WorkbookSheet[] = [];
    for (const sheet of tables) {
      const link = links.get(sheet.id);
      if (link?.type !== "worksheet") continue;
      sheets.push({ name: sheet.name, table: await worksheet(archive, link.path, strings, budget) });
    }
    return sheets.length ? sheets : formatError();
  } finally { await archive.close(); }
}
