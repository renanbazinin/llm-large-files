// Workbooks of several sheets made by hand, each row at its own row number, for the tests of how a
// workbook is shown to the model (CIT-11).
import { readFileSync } from "node:fs";
import type { ToolResult, ToolTurn } from "llm-large-files";
import { REL, RELS, S, zip } from "./xlsx-fixtures.js";

/**
 * What 0.99.15 stored of a first question over a workbook, every line of it numbered ("12| Row 2:
 * | … |"): its tool rounds and the model's text, and for "search-context" the search's result too.
 * Recorded at 5751ad1 with every switch of 0.99.16 and 0.99.17 off (the results of 0.99.15), the
 * last commit that had them, over the workbooks the tests that read each entry make again: "sales"
 * and "budget" of test/old-rounds.test.ts, the 120-row sheet read by lines 1-20 under four file
 * names, and SALES_BOOK searched for "North" with 2 context lines. Never edited by hand.
 */
export const STORED_0_99_15 = JSON.parse(readFileSync(new URL("./fixtures/stored-rounds-0.99.15.json", import.meta.url), "utf8")) as Record<
  "old-rounds" | "read-1-20/sales.xlsx" | "read-1-20/sales" | "read-1-20/Budget Q3" | "read-1-20/export.txt" | "search-context",
  { toolTurns: ToolTurn[]; modelText: string; result?: ToolResult }
>;

export type Sheet = { name: string; hidden?: boolean; rows: Array<[number, Array<string | number>, { hidden?: boolean }?]> };

const esc = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
const column = (n: number) => String.fromCharCode(64 + n);

/** A workbook of these sheets, each row at its own row number, a row hidden when it says so. */
export function book(sheets: Sheet[]): Promise<Uint8Array> {
  return zip({
    "xl/workbook.xml": `<workbook ${S}><sheets>${sheets.map((sheet, i) => `<sheet name="${esc(sheet.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"${sheet.hidden ? ' state="hidden"' : ""}/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships ${RELS}>${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`,
    ...Object.fromEntries(sheets.map((sheet, i) => [`xl/worksheets/sheet${i + 1}.xml`, `<worksheet ${S}><sheetData>${sheet.rows.map(([row, cells, options]) => `<row r="${row}"${options?.hidden ? ' hidden="1"' : ""}>${cells.map((value, c) => typeof value === "number"
      ? `<c r="${column(c + 1)}${row}"><v>${value}</v></c>`
      : `<c r="${column(c + 1)}${row}" t="inlineStr"><is><t>${esc(value)}</t></is></c>`).join("")}</row>`).join("")}</sheetData></worksheet>`])),
  });
}

/** Three sheets: "Sales" with a missing row 4, a row split at 2,000 characters (6) and a hidden row (7); "East"; and a sheet named "2". */
export const SALES_BOOK: Sheet[] = [
  { name: "Sales", rows: [[1, ["Region", "Amount", "Notes"]], [2, ["East", 1200]], [3, ["West", 900]], [5, ["North", 300]], [6, ["South", 50, `long ${"x".repeat(2_500)} end`]], [7, ["Hidden", 7], { hidden: true }], [8, ["Total", 2457]]] },
  { name: "East", rows: [[1, ["a", 1]], [2, ["b", 2]]] },
  { name: "2", rows: [[1, ["name", "qty"]], [2, ["two", 22]], [3, ["three", 33]]] },
];
