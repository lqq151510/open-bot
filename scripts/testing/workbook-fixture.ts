import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";

const workbookNamespace = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const relationNamespace = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const packageNamespace = "http://schemas.openxmlformats.org/package/2006/relationships";
const worksheet = (body: string) => `<worksheet xmlns="${workbookNamespace}"><sheetData>${body}</sheetData></worksheet>`;

export const firstWorksheet = worksheet('<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>0012</v></c></row><row r="3"><c r="C3" t="b"><v>1</v></c></row>');

export async function workbookFixture(parts: Record<string, string> = {}): Promise<Uint8Array<ArrayBuffer>> {
  const files = {
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${[1, 2, 3].map(n => `<Override PartName="/xl/worksheets/sheet${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`,
    "_rels/.rels": `<Relationships xmlns="${packageNamespace}"><Relationship Id="rId1" Type="${relationNamespace}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": `<workbook xmlns="${workbookNamespace}" xmlns:r="${relationNamespace}"><sheets><sheet r:id="rId2" name="売上 &amp; Q4" sheetId="1"/><sheet r:id="rId1" name="Forecast" sheetId="2"/><sheet r:id="rId3" name="Hidden sheet" sheetId="3" state="hidden"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships xmlns="${packageNamespace}"><Relationship Id="rId1" Type="${relationNamespace}/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId2" Type="${relationNamespace}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId3" Type="${relationNamespace}/worksheet" Target="worksheets/sheet3.xml"/><Relationship Id="rId4" Type="${relationNamespace}/sharedStrings" Target="/xl/sharedStrings.xml"/><Relationship Id="rId5" Type="${relationNamespace}/hyperlink" TargetMode="External" Target="https://example.invalid/never-fetched"/></Relationships>`,
    "xl/sharedStrings.xml": `<sst xmlns="${workbookNamespace}"><si><r><t>中文</t></r><r><t> &amp; Arabic</t></r><rPh sb="0" eb="1"><t>Phonetic</t></rPh></si></sst>`,
    "xl/worksheets/sheet1.xml": firstWorksheet,
    "xl/worksheets/sheet2.xml": worksheet('<row r="1"><c r="A1" t="inlineStr"><is><t>&lt;img src="https://example.invalid/never-fetched"&gt;</t></is></c><c r="B1" t="str"><f>HYPERLINK("https://example.invalid/never-fetched")</f><v>Cached forecast</v></c><c r="C1"><f>SUM(1,2)</f></c></row>'),
    "xl/worksheets/sheet3.xml": worksheet('<row r="1"><c r="A1" t="inlineStr"><is><t>Hidden sheet content</t></is></c></row>'),
    ...parts,
  };
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  for (const [name, text] of Object.entries(files)) await writer.add(name, new TextReader(text));
  return new Uint8Array(await writer.close());
}
