import { expect, it } from "vitest";
import { firstWorksheet, workbookFixture } from "../../scripts/testing/workbook-fixture";
import { parseWorkbook } from "./workbook-data";

it("reads visible sheets in workbook order as plain cells, with formulas limited to their cached text", async () => {
  const workbook = await workbookFixture();
  const sheets = await parseWorkbook(workbook.buffer);
  expect(sheets).toEqual([
    { name: "売上 & Q4", table: { headers: ["A", "B", "C"], rows: [["中文 & Arabic", "0012", ""], ["", "", ""], ["", "", "TRUE"]] } },
    { name: "Forecast", table: { headers: ["A", "B"], rows: [['<img src="https://example.invalid/never-fetched">', "Cached forecast"]] } },
  ]);
});

it("rejects DTDs before reading any entities, including into an existing sheet", async () => {
  const book = await workbookFixture({ "xl/worksheets/sheet1.xml": '<!DOCTYPE worksheet [<!ENTITY value "fixture">]>' + firstWorksheet });
  await expect(parseWorkbook(book.buffer)).rejects.toThrow("format");
});

it("bounds decompression and sparse row expansion independently of attachment bytes", async () => {
  const inflated = await workbookFixture({ "xl/worksheets/sheet1.xml": firstWorksheet.replace("<sheetData>", `<sheetData>${" ".repeat(9 * 1024 * 1024)}`) });
  expect(inflated.byteLength).toBeLessThan(100_000);
  await expect(parseWorkbook(inflated.buffer)).rejects.toThrow("size");
  const sparse = await workbookFixture({ "xl/worksheets/sheet1.xml": firstWorksheet.replace('r="3"', 'r="100000"').replace('r="C3"', 'r="GR100000"') });
  await expect(parseWorkbook(sparse.buffer)).rejects.toThrow("size");
});
