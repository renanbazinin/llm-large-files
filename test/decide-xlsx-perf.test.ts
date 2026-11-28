// The array formulas of a sheet and the filled cells of a Word table past the cap (decision round
// of Nov 28, after the 0.99.15 build's second review; group xlsx-perf):
// - a cached zero is looked up among the ranges that hold its row (sorted by column), so that the
//   lookup is no longer a look over every range kept (the timing of it: test/timing/decide-xlsx-perf.timing.test.ts);
// - rows out of order keep the ranges they need: once a row number goes down, the ranges whose rows
//   were all read count again, and none is dropped for that sheet;
// - a Word table with more than 4,096 cells filled from vertical merges lists the first 4,096, and
//   gives the rest as `unlisted` with their first and last line (`unlistedLines`), which the total
//   rows of aggregate_table take for cells that may have been filled.
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { extractText } from "../src/extract.js";
import { createLargeFiles, MemoryDocumentStore } from "../src/index.js";
import { createTotalsClassifier } from "../src/table-totals.js";
import type { DocumentMeta } from "../src/types.js";
import { read, REL, RELS, S, zip } from "./xlsx-fixtures.js";
import { W } from "./word-fixtures.js";

const text = (value: string, at: string) => `<c r="${at}" t="inlineStr"><is><t>${value}</t></is></c>`;
const num = (value: number, at: string) => `<c r="${at}"><v>${value}</v></c>`;
const array = (at: string, ref: string, value = 0) => `<c r="${at}"><f t="array" ref="${ref}">1</f><v>${value}</v></c>`;

/** A workbook of these sheets (their `<sheetData>`), calculated when opened. */
const book = (...sheets: string[]) => zip({
  "xl/workbook.xml": `<workbook ${S}><sheets>${sheets.map((_, i) => `<sheet name="S${i + 1}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets><calcPr calcId="124519" fullCalcOnLoad="1"/></workbook>`,
  "xl/_rels/workbook.xml.rels": `<Relationships ${RELS}>${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`,
  ...Object.fromEntries(sheets.map((data, i) => [`xl/worksheets/sheet${i + 1}.xml`, `<worksheet ${S}><sheetData>${data}</sheetData></worksheet>`])),
});

/** The lines and columns (from 0) of the cached zeros left out, one by one. */
const zeroCells = (list: { cells: Array<[number, number] | [number, number, number]> } | undefined) =>
  (list?.cells ?? []).flatMap((cell) => Array.from({ length: (cell.length === 3 ? cell[2] : cell[0]) - cell[0] + 1 }, (_, at) => `${cell[0] + at}:${cell[1]}`)).sort();

describe("the array formulas of a sheet, looked up by the rows that hold them (xlsx-perf 1)", () => {
  it("finds the range of each zero among ranges side by side, wide, two-dimensional and still to come", async () => {
    // Ranges in B, D and F (rows 2-5), a 2-D range H2:J3, and one whose rows come later (A2's
    // formula over L7:L8, as a malformed file can write). Zeros in every column of A:L, rows 2-8.
    const columns = "ABCDEFGHIJKL";
    const rows = [`<row r="1">${[...columns].map((letter) => text(letter, `${letter}1`)).join("")}</row>`];
    for (let row = 2; row <= 8; row++) {
      const cells = [...columns].map((letter) => {
        const at = `${letter}${row}`;
        if (row === 2 && letter === "A") return array(at, "L7:L8", 3);
        if (row === 2 && "BDF".includes(letter)) return array(at, `${letter}2:${letter}5`);
        if (row === 2 && letter === "H") return array(at, "H2:J3");
        return num(0, at);
      });
      rows.push(`<row r="${row}">${cells.join("")}</row>`);
    }
    const { formulaZeros } = await read(await book(rows.join("")));
    // Sheet text: heading, Columns line, row 1 on line 3, row n on line n + 2.
    const expected = [
      ...[2, 3, 4, 5].flatMap((row) => [1, 3, 5].map((column) => `${row + 2}:${column}`)),
      ...[2, 3].flatMap((row) => [7, 8, 9].map((column) => `${row + 2}:${column}`)),
      "9:11", "10:11",
    ].sort();
    expect(zeroCells(formulaZeros)).toEqual(expected);
    expect(formulaZeros?.total).toBe(expected.length);
  });

  it("drops a range once its rows are read, and keeps the room it frees for the next", async () => {
    // B2:B3 ends on row 3: B4's zero is real. C4:C5 starts after, and is found.
    const sheet = `<row r="1">${text("A", "A1")}</row><row r="2">${array("B2", "B2:B3")}</row><row r="3">${num(0, "B3")}${num(0, "C3")}</row>`
      + `<row r="4">${num(0, "B4")}${array("C4", "C4:C5")}</row><row r="5">${num(0, "B5")}${num(0, "C5")}</row>`;
    expect(zeroCells((await read(await book(sheet))).formulaZeros)).toEqual(["4:1", "5:1", "6:2", "7:2"]);
  });
});

describe("rows out of order and the array formulas (xlsx-perf 2)", () => {
  it("leaves out the zeros of an array's rows that come after a later row (variants case c)", async () => {
    // Rows in the file's order 2, 5, 3, 4: row 5 is past A2:A4, but rows 3 and 4 come after it.
    const sheet = `<row r="1">${text("Amount", "A1")}</row><row r="2">${array("A2", "A2:A4")}</row><row r="5">${num(7, "A5")}</row><row r="3">${num(0, "A3")}</row><row r="4">${num(0, "A4")}</row>`;
    const { formulaZeros, text: written } = await read(await book(sheet));
    expect(written.split("\n").slice(3)).toEqual(["Row 2: | 0 |", "Row 5: | 7 |", "Row 3: | 0 |", "Row 4: | 0 |"]);
    expect(formulaZeros?.total).toBe(3);
    expect(zeroCells(formulaZeros)).toEqual(["4:0", "6:0", "7:0"]);
  });

  it("stops dropping ranges for a sheet once a row number goes down, and keeps the zeros outside them real", async () => {
    // Rows 2, 3, 10, 4, 11: row 10 is past B2:B4, row 4 comes after it, and C10:C11's row 11 after
    // that. B10, B11 and C4 are outside every range. Another sheet starts in order again.
    const sheet = `<row r="1">${text("A", "A1")}</row><row r="2">${array("B2", "B2:B4")}</row><row r="3">${num(0, "B3")}</row>`
      + `<row r="10">${array("C10", "C10:C11")}${num(0, "B10")}</row><row r="4">${num(0, "B4")}${num(0, "C4")}</row><row r="11">${num(0, "C11")}${num(0, "B11")}</row>`;
    const second = `<row r="1">${text("A", "A1")}</row><row r="2">${array("A2", "A2:A3")}</row><row r="3">${num(0, "A3")}</row><row r="4">${num(0, "A4")}</row>`;
    const { formulaZeros, text: written } = await read(await book(sheet, second));
    expect(written.split("\n")).toEqual([
      "## Sheet 1: S1", "Columns: | A | B | C |", "Row 1: | A |", "Row 2: |  | 0 |", "Row 3: |  | 0 |", "Row 10: |  | 0 | 0 |", "Row 4: |  | 0 | 0 |", "Row 11: |  | 0 | 0 |", "",
      "## Sheet 2: S2", "Columns: | A |", "Row 1: | A |", "Row 2: | 0 |", "Row 3: | 0 |", "Row 4: | 0 |",
    ]);
    expect(zeroCells(formulaZeros)).toEqual(["4:1", "5:1", "7:1", "6:2", "8:2", "13:0", "14:0"].sort());
  });
});

describe("a Word table with more than 4,096 cells filled from vertical merges (xlsx-perf 3)", () => {
  const cell = (value: string, properties = "") => `<w:tc>${properties ? `<w:tcPr>${properties}</w:tcPr>` : ""}<w:p>${value ? `<w:r><w:t>${value}</w:t></w:r>` : ""}</w:p></w:tc>`;
  const restart = '<w:vMerge w:val="restart"/>';
  const goOn = "<w:vMerge/>";
  /**
   * Region | Branch | Sales: "North" merged down 4,200 rows (4,199 cells filled), then a total row
   * whose "Total" is merged down over the next row (filled, past the cap), then four rows the file
   * writes in full: two of South, and "Total" twice, the same as the row above.
   */
  async function docx(): Promise<Uint8Array> {
    const rows = [`<w:tr>${cell("Region")}${cell("Branch")}${cell("Sales")}</w:tr>`];
    for (let at = 0; at < 4_200; at++) rows.push(`<w:tr>${cell(at === 0 ? "North" : "", at === 0 ? restart : goOn)}${cell(`b${at}`)}${cell("1")}</w:tr>`);
    rows.push(`<w:tr>${cell("Total", restart)}${cell("")}${cell("4200")}</w:tr>`);
    rows.push(`<w:tr>${cell("", goOn)}${cell("late")}${cell("7")}</w:tr>`);
    rows.push(`<w:tr>${cell("South")}${cell("Eilat")}${cell("5")}</w:tr>`);
    rows.push(`<w:tr>${cell("South")}${cell("Ashdod")}${cell("6")}</w:tr>`);
    rows.push(`<w:tr>${cell("Total")}${cell("")}${cell("11")}</w:tr>`, `<w:tr>${cell("Total")}${cell("")}${cell("11")}</w:tr>`);
    const archive = new JSZip();
    archive.file("word/document.xml", `<w:document ${W}><w:body><w:tbl>${rows.join("")}</w:tbl></w:body></w:document>`);
    return archive.generateAsync({ type: "uint8array", compression: "DEFLATE" });
  }

  it("lists the first 4,096, and gives the rest as unlisted with their first and last line", async () => {
    const bytes = await docx();
    const { text: written, filledCells } = await extractText(bytes, { name: "r.docx", mimeType: "", format: "docx" });
    const lines = written.split("\n");
    // The header on line 1, "North" on line 2, its filled cells on lines 3 to 4,201.
    expect(lines[1]).toBe("| North | b0 | 1 |");
    expect(lines[4_200]).toBe("| North | b4199 | 1 |");
    expect(lines.slice(4_201)).toEqual(["| Total |  | 4200 |", "| Total | late | 7 |", "| South | Eilat | 5 |", "| South | Ashdod | 6 |", "| Total |  | 11 |", "| Total |  | 11 |"]);
    // 4,199 cells of North and the one of Total: the first 4,096 (lines 3 to 4,098) are listed.
    expect(filledCells?.total).toBe(4_200);
    expect(filledCells?.cells).toHaveLength(4_096);
    expect(filledCells?.cells[0]).toEqual([3, 0]);
    expect(filledCells?.cells.at(-1)).toEqual([4_098, 0]);
    expect(filledCells?.unlisted).toBe(104);
    expect(filledCells?.unlistedLines).toEqual([4_099, 4_203]);
    // The stored metadata keeps them.
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const meta = await files.ingest({ name: "r.docx", bytes });
    expect(meta.filledCells).toMatchObject({ total: 4_200, unlisted: 104, unlistedLines: [4_099, 4_203] });
    // The three total rows the file wrote are left out of the sum; the row whose "Total" was filled is a data row.
    const result = await files.tools([meta]).execute("aggregate_table", { document_id: meta.id, metrics: ["sum:Sales", "count"] }) as { groups: Array<Record<string, unknown>> };
    expect(result.groups[0]).toMatchObject({ "sum:Sales": 4_200 + 7 + 5 + 6, count: 4_203 });
  });

  it("takes a text cell the same as the row above's for a filled one only on the unlisted lines", async () => {
    const { filledCells } = await extractText(await docx(), { name: "r.docx", mimeType: "", format: "docx" });
    const rows: Array<[number, string[]]> = [];
    for (let line = 2; line <= 4_201; line++) rows.push([line, ["North", `b${line - 2}`, "1"]]);
    rows.push([4_202, ["Total", "", "4200"]], [4_203, ["Total", "late", "7"]], [4_204, ["South", "Eilat", "5"]], [4_205, ["South", "Ashdod", "6"]], [4_206, ["Total", "", "11"]], [4_207, ["Total", "", "11"]]);
    const verdicts = (list: typeof filledCells) => {
      const classifier = createTotalsClassifier({ meta: { format: "docx", filledCells: list } as DocumentMeta, kind: "pipes", header: ["Region", "Branch", "Sales"], metricColumns: [2], sumColumns: [2], groupColumns: [], includeTotalRows: false });
      return rows.map(([line, cells]) => classifier.leavesOut({ line, cells: [...cells] } as never)).slice(-6);
    };
    // On line 4,203, inside the unlisted lines, "Total" the same as the row above's may have been
    // filled (it was): no second total row. On line 4,207, past them, the file wrote it: a total row.
    expect(verdicts(filledCells)).toEqual([true, false, false, false, true, true]);
    // A list without the lines (0.99.14's shape) takes every line from its last entry's on as maybe filled.
    const { unlistedLines: _, ...withoutLines } = filledCells!;
    expect(verdicts(withoutLines)).toEqual([true, false, false, false, true, false]);
  });
});
