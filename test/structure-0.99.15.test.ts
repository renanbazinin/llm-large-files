// The "structure" area of 0.99.15 (tables you can trust): merged cells filled down (TOOLS-3,
// TXT-1), hidden rows, hidden columns, autoFilters and notes (TXT-5), a workbook read in part
// (TXT-6), rows split at 2,000 characters joined back (TOOLS-13), and a sheet chosen by its name
// (TOOLS-4). The fixtures are built here; the suite in specs/04-tables runs the same items on its own.
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { aggregateTable } from "../src/aggregate.js";
import { DocumentTextError } from "../src/errors.js";
import { evidenceOf, stubResult } from "../src/evidence.js";
import { extractText } from "../src/extract.js";
import { createLargeFiles, MemoryDocumentStore } from "../src/index.js";
import { cardParts, renderCard, renderInline } from "../src/plan.js";
import { SearchableDocument } from "../src/search.js";
import { chooseSheet, isSheetLine, noSuchSheet, rowsResultFields } from "../src/table-rows.js";
import { eventErrorTextOf, toolResultSummary } from "../src/tools.js";
import type { DocumentFormat, DocumentMeta } from "../src/types.js";
import { REL, RELS, S } from "./xlsx-fixtures.js";
import { W } from "./word-fixtures.js";

const doc = (format: DocumentFormat, text: string, meta: Partial<DocumentMeta> = {}) => new SearchableDocument({ meta: { id: "doc_a", name: `t.${format}`, format, ...meta } as never, text });

type Cell = string | number | null;
type SheetSpec = {
  name: string;
  rows: Array<Cell[] | { cells: Cell[]; r?: number; hidden?: boolean }>;
  dimension?: string;
  cols?: string;
  merges?: string[];
  autoFilter?: string;
  /** Extra XML after the rows (a custom view, say). */
  after?: string;
  /** Parts of the sheet's own: its relationships' targets, by type, and their XML. */
  related?: Array<{ type: string; target: string; xml: string }>;
};

const letters = (column: number) => {
  let name = "";
  for (let rest = column; rest > 0; rest = Math.floor((rest - 1) / 26)) name = String.fromCharCode(65 + ((rest - 1) % 26)) + name;
  return name;
};
const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A workbook of these sheets, its texts inline, its numbers as numbers. */
async function xlsx(sheets: SheetSpec[], compression: "STORE" | "DEFLATE" = "DEFLATE"): Promise<Uint8Array> {
  const files: Record<string, string> = {
    "xl/workbook.xml": `<workbook ${S}><sheets>${sheets.map((sheet, index) => `<sheet name="${escape(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships ${RELS}>${sheets.map((_, index) => `<Relationship Id="rId${index + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("")}</Relationships>`,
  };
  sheets.forEach((sheet, index) => {
    let number = 0;
    const rows = sheet.rows.map((given) => {
      const row = Array.isArray(given) ? { cells: given } : given;
      number = row.r ?? number + 1;
      const cells = row.cells.map((value, at) => {
        if (value === null || value === "") return "";
        const ref = `${letters(at + 1)}${number}`;
        return typeof value === "number" ? `<c r="${ref}"><v>${value}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escape(value)}</t></is></c>`;
      }).join("");
      return `<row r="${number}"${row.hidden ? ' hidden="1"' : ""}>${cells}</row>`;
    }).join("");
    const merges = sheet.merges?.length ? `<mergeCells count="${sheet.merges.length}">${sheet.merges.map((ref) => `<mergeCell ref="${ref}"/>`).join("")}</mergeCells>` : "";
    files[`xl/worksheets/sheet${index + 1}.xml`] = `<worksheet ${S}>${sheet.dimension ? `<dimension ref="${sheet.dimension}"/>` : ""}${sheet.cols ? `<cols>${sheet.cols}</cols>` : ""}<sheetData>${rows}</sheetData>${sheet.autoFilter ?? ""}${merges}${sheet.after ?? ""}</worksheet>`;
    if (sheet.related?.length) {
      files[`xl/worksheets/_rels/sheet${index + 1}.xml.rels`] = `<Relationships ${RELS}>${sheet.related.map((part, at) => `<Relationship Id="rIdX${at}" Type="${part.type}" Target="${part.target}"/>`).join("")}</Relationships>`;
      for (const part of sheet.related) files[`xl/${part.target.replace(/^\.\.\//, "")}`] = part.xml;
    }
  });
  const archive = new JSZip();
  for (const [name, content] of Object.entries(files)) archive.file(name, content);
  return archive.generateAsync({ type: "uint8array", compression });
}

const read = async (bytes: Uint8Array, maxTextBytes?: number) => extractText(bytes, { name: "w.xlsx", mimeType: "", format: "xlsx", ...(maxTextBytes ? { maxTextBytes } : {}) });

/** A library over a memory store, with the tools of the documents given. */
async function library(name: string, bytes: Uint8Array, options: { maxTextBytes?: number } = {}) {
  const store = new MemoryDocumentStore();
  const files = createLargeFiles({ store, requireOwner: false, budget: { inlineTokens: 10 }, ...options });
  const meta = await files.ingest({ name, bytes });
  const tools = files.tools([meta]);
  const text = (await store.get(meta.id))!.text;
  return { files, meta, tools, text, lines: text.split("\n"), run: (tool: string, args: Record<string, unknown> = {}) => tools.execute(tool, { document_id: meta.id, ...args }) };
}

/** Sets the size the ZIP directory says a part unpacks to, as a forged file does. */
function forgeDeclaredSize(bytes: Uint8Array, part: string, size: number): Uint8Array {
  const copy = new Uint8Array(bytes);
  const view = new DataView(copy.buffer);
  const name = new TextEncoder().encode(part);
  for (let at = 0; at + 46 < copy.length; at++) {
    if (view.getUint32(at, true) !== 0x02014b50) continue;
    const length = view.getUint16(at + 28, true);
    if (length === name.length && name.every((byte, index) => copy[at + 46 + index] === byte)) view.setUint32(at + 24, size, true);
  }
  return copy;
}

describe("merged cells (TOOLS-3, TXT-1, decision 38 M3)", () => {
  const regions = (): SheetSpec => ({
    name: "Sales",
    rows: [["Region", "Branch", "Amount"], ["North", "Haifa", 100], [null, "Akko", 50], [null, "Total North", 150], ["South", "Eilat", 70], [null, "Ashdod", 30], ["Grand total", null, 400]],
    merges: ["A2:A4", "A5:A6", "A7:B7"],
  });

  it("fills a vertical merge of a label down its column, records the cells filled, and leaves a horizontal merge alone", async () => {
    const { text, filledCells } = await read(await xlsx([regions()]));
    expect(text.split("\n")).toEqual([
      "## Sheet 1: Sales",
      "Columns: | A | B | C |",
      "Row 1: | Region | Branch | Amount |",
      "Row 2: | North | Haifa | 100 |",
      "Row 3: | North | Akko | 50 |",
      "Row 4: | North | Total North | 150 |",
      "Row 5: | South | Eilat | 70 |",
      "Row 6: | South | Ashdod | 30 |",
      "Row 7: | Grand total |  | 400 |",
    ]);
    // Lines of the text, and the cell's index in its row: what the totals see as Excel wrote it.
    // A run down column A (lines 5 and 6), then line 8 (review fixes: runs, 0.99.15).
    expect(filledCells).toEqual({ cells: [[5, 0, 6], [8, 0]], total: 3 });
    const grouped = await (await library("s.xlsx", await xlsx([regions()]))).run("aggregate_table", { group_by: ["Region"], metrics: ["sum:Amount"], filters: [{ column: "Branch", op: "not_contains", value: "total" }] });
    expect(Object.fromEntries((grouped.groups as Array<{ group: { Region: string }; "sum:Amount": number }>).map((group) => [group.group.Region, group["sum:Amount"]]))).toEqual({ North: 150, South: 100 });
    // The grand total, its label alone in its row, is a total row: left out of the metrics and listed (TOOLS-1).
    expect((grouped.total_rows_left_out as Array<{ line: number }>).map((row) => row.line)).toEqual([9]);
  });

  it("never writes a number, a formula left uncomputed, or a value over a cell's own", async () => {
    const sheet: SheetSpec = {
      name: "Q",
      rows: [["Item", "Qty", "Note"], ["a", 10, "=SUM(B1)"], ["b", null, null], ["c", 5, "own"], ["d", 7, null]],
      merges: ["B2:B3", "C2:C3", "A3:A5"],
    };
    const { text, filledCells } = await read(await xlsx([sheet]));
    expect(text.split("\n").slice(2)).toEqual(["Row 1: | Item | Qty | Note |", "Row 2: | a | 10 | =SUM(B1) |", "Row 3: | b |", "Row 4: | c | 5 | own |", "Row 5: | d | 7 |"]);
    expect(filledCells).toBeUndefined();
    // The guard of the suite: numbers stay in their first cell (10 + 5 + 7, not 10 + 10 + 5 + 7).
    const result = await (await library("q.xlsx", await xlsx([sheet]))).run("aggregate_table", { metrics: ["sum:Qty"] });
    expect((result.groups as Array<Record<string, number>>)[0]!["sum:Qty"]).toBe(22);
  });

  it("handles merges that overlap, reach past the rows, run backwards, or start on an empty cell, as Excel never writes them", async () => {
    const sheet: SheetSpec = {
      name: "Odd",
      rows: [["Group", "Value"], ["X", 1], [null, 2], ["Y", 3], [null, 4], [null, 5], [null, 6]],
      // A2:A4 and A3:A6 overlap: A3 is filled once, from X, and Y (written in A4) is never
      // overwritten; A7:A5 runs backwards from Y's range; A2:A1048576 reaches past the last row.
      merges: ["A2:A4", "A3:A6", "A6:A4", "A2:A1048576", "B10:B12"],
    };
    const { text } = await read(await xlsx([sheet]));
    expect(text.split("\n").slice(2)).toEqual(["Row 1: | Group | Value |", "Row 2: | X | 1 |", "Row 3: | X | 2 |", "Row 4: | Y | 3 |", "Row 5: | Y | 4 |", "Row 6: | Y | 5 |", "Row 7: | X | 6 |"]);
  });

  it("writes a label into a row that starts further right, keeping its columns", async () => {
    const sheet: SheetSpec = { name: "Shift", rows: [["Dept", "Who", "Pay"], ["Sales", "Dana", 10], [null, null, 20]], merges: ["A2:A3", "B2:B3"] };
    const { text } = await read(await xlsx([sheet]));
    expect(text.split("\n").slice(-1)).toEqual(["Row 3: | Sales | Dana | 20 |"]);
  });

  it("fills a Word table's w:vMerge label down, but not a number nor a merge across, and records the lines", async () => {
    const cell = (text: string, properties = "") => `<w:tc>${properties ? `<w:tcPr>${properties}</w:tcPr>` : ""}<w:p>${text ? `<w:r><w:t>${text}</w:t></w:r>` : ""}</w:p></w:tc>`;
    const restart = '<w:vMerge w:val="restart"/>';
    const goOn = "<w:vMerge/>";
    const table = `<w:tbl>
      <w:tr>${cell("Region")}${cell("Branch")}${cell("Sales")}</w:tr>
      <w:tr>${cell("North", restart)}${cell("Haifa")}${cell("100", restart)}</w:tr>
      <w:tr>${cell("", goOn)}${cell("Akko")}${cell("", goOn)}</w:tr>
      <w:tr>${cell("Note", '<w:gridSpan w:val="2"/>')}${cell("5")}</w:tr>
      <w:tr>${cell("South", restart)}${cell("Eilat")}${cell("400")}</w:tr>
      <w:tr>${cell("", goOn)}${cell("Ashdod")}${cell("500")}</w:tr>
    </w:tbl>`;
    // A paragraph with a line break before the table: the table's lines move down by two.
    const body = `<w:p><w:r><w:t>Report</w:t><w:br/><w:t>by region</w:t></w:r></w:p>${table}`;
    const bytes = await zipOf({ "word/document.xml": `<w:document ${W}><w:body>${body}</w:body></w:document>` });
    const { text, filledCells } = await extractText(bytes, { name: "r.docx", mimeType: "", format: "docx" });
    expect(text.split("\n")).toEqual(["Report", "by region", "| Region | Branch | Sales |", "| North | Haifa | 100 |", "| North | Akko |  |", "| Note |  | 5 |", "| South | Eilat | 400 |", "| South | Ashdod | 500 |"]);
    expect(filledCells).toEqual({ cells: [[5, 0], [8, 0]], total: 2 });
    const { meta, run } = await library("r.docx", bytes);
    expect(meta.filledCells).toEqual({ cells: [[5, 0], [8, 0]], total: 2 });
    const groups = (await run("aggregate_table", { group_by: ["Region"], metrics: ["sum:Sales"] })).groups as Array<{ group: { Region: string }; "sum:Sales": number }>;
    expect(Object.fromEntries(groups.map((group) => [group.group.Region, group["sum:Sales"]]))).toEqual({ North: 100, Note: 5, South: 900 });
  });
});

async function zipOf(files: Record<string, string>): Promise<Uint8Array> {
  const archive = new JSZip();
  for (const [name, content] of Object.entries(files)) archive.file(name, content);
  return archive.generateAsync({ type: "uint8array" });
}

describe("hidden rows, hidden columns, autoFilters and notes (TXT-5)", () => {
  const people = (extra: Partial<SheetSpec> = {}): SheetSpec => ({
    name: "Staff",
    rows: [["Name", "Dept", "Pay", "Code"], ["Dana", "Sales", 12000, "X1"], ["Avi", "Dev", 15000, "X2"], { cells: ["Ron", "Dev", 14000, "X3"], hidden: true }, ["Gal", "Finance", 11000, "X4"]],
    cols: '<col min="2" max="2" width="0" hidden="1"/><col min="4" max="16384" hidden="true"/>',
    autoFilter: '<autoFilter ref="A1:D5"><filterColumn colId="1"><filters><filter val="Sales"/></filters></filterColumn></autoFilter>',
    ...extra,
  });

  it("marks a hidden row, lists the hidden columns of the table only, and notes the autoFilter after the rows", async () => {
    const { text } = await read(await xlsx([people()]));
    expect(text.split("\n")).toEqual([
      "## Sheet 1: Staff",
      "Columns: | A | B | C | D |",
      "Row 1: | Name | Dept | Pay | Code |",
      "Row 2: | Dana | Sales | 12000 | X1 |",
      "Row 3: | Avi | Dev | 15000 | X2 |",
      "Row 4 (hidden): | Ron | Dev | 14000 | X3 |",
      "Row 5: | Gal | Finance | 11000 | X4 |",
      // D to XFD hides every column right of the table: only D is one of its columns.
      "Hidden columns: B, D",
      "AutoFilter: A1:D5, filtering by column B",
    ]);
    for (const line of text.split("\n")) expect(isSheetLine(line), line).toBe(true);
  });

  it("keeps hidden rows in the metrics (decision 22) and gives the numbers without them only when a row matched is hidden", async () => {
    const { run } = await library("p.xlsx", await xlsx([people()]));
    const all = await run("aggregate_table", { metrics: ["sum:Pay", "count", "max:Pay", "avg:Pay"] });
    expect([all.rows_read, (all.groups as Array<Record<string, number>>)[0]!["sum:Pay"]]).toEqual([4, 52000]);
    expect(all.hidden_rows_matched).toBe(1);
    // The average without the hidden rows is rounded as every average is (LP-6).
    expect(all.without_hidden_rows).toEqual({ rows: 3, values: { "sum:Pay": 38000, count: 3, "max:Pay": 15000, "avg:Pay": 12666.67 } });
    expect(all.filter_active).toBe("B");
    expect(all.hidden_note).toMatch(/counted in the metrics, as Excel's SUM counts them/);
    // No hidden row among those matched: none of those fields.
    const shown = await run("aggregate_table", { metrics: ["sum:Pay"], filters: [{ column: "Dept", op: "=", value: "Sales" }] });
    expect(Object.keys(shown).filter((key) => /hidden|filter_active/.test(key))).toEqual([]);
    // Fields of counts and letters only: the stand-in keeps them, and the step says nothing more.
    expect(stubResult({ name: "aggregate_table", args: { document_id: "x" } }, { ...all, groups: Array.from({ length: 60 }, () => (all.groups as unknown[])[0]) })).toMatchObject({ hidden_rows_matched: 1, without_hidden_rows: all.without_hidden_rows, filter_active: "B" });
    expect(toolResultSummary("", all)).toBe(" — 4 rows");
  });

  it("ignores the autoFilter of a view saved by name", async () => {
    const { text } = await read(await xlsx([people({ autoFilter: "", after: '<customSheetViews><customSheetView guid="{1}"><autoFilter ref="A1:B2"/></customSheetView></customSheetViews>' })]));
    expect(text).not.toMatch(/AutoFilter/);
  });

  it("writes notes after the rows, threaded comments first, without Excel's legacy copy of them", async () => {
    const threaded = `<ThreadedComments xmlns="http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments"><threadedComment ref="C3" id="{A}" personId="{P}"><text>Approved by the pay committee</text></threadedComment><threadedComment ref="C3" id="{B}" parentId="{A}" personId="{P}"><text>Checked in March</text></threadedComment></ThreadedComments>`;
    const notice = "[Threaded comment]\n\nYour version of Excel allows you to read this threaded comment; however, any edits to it will get removed if the file is opened in a newer version of Excel. Learn more: https://go.microsoft.com/fwlink/?linkid=870924\n\nComment:\n    ";
    const legacy = `<comments ${S}><authors><author>tc={A}</author></authors><commentList><comment ref="C3" authorId="0"><text><t xml:space="preserve">${escape(`${notice}Approved by the pay committee\nReply:\n    Checked in March`)}</t></text></comment><comment ref="A5" authorId="0"><text><r><t xml:space="preserve">Left in </t></r><r><t>June</t></r></text></comment><comment ref="B2" authorId="0"><text><t xml:space="preserve">${escape(`${notice}Only the legacy copy`)}</t></text></comment></commentList></comments>`;
    const sheet = people({
      cols: undefined,
      autoFilter: undefined,
      related: [
        { type: `${REL}/comments`, target: "../comments1.xml", xml: legacy },
        { type: "http://schemas.microsoft.com/office/2017/10/relationships/threadedComment", target: "../threadedComments/threadedComment1.xml", xml: threaded },
      ],
    });
    const { text } = await read(await xlsx([sheet]));
    expect(text.split("\n").slice(7)).toEqual([
      "Notes:",
      "Note C3 (comment): Approved by the pay committee",
      "Note C3 (reply): Checked in March",
      "Note A5: Left in June",
      // The legacy copy of a threaded comment whose part is missing: Excel's notice taken off.
      "Note B2: Only the legacy copy",
    ]);
    const { run } = await library("n.xlsx", await xlsx([sheet]));
    expect((await run("search_document", { query: "pay committee", mode: "exact" })).total_matching_lines).toBe(1);
    // The notes are no rows: the sums are those of the rows.
    expect(((await run("aggregate_table", { metrics: ["sum:Pay"] })).groups as Array<Record<string, number>>)[0]!["sum:Pay"]).toBe(52000);
  });
});

describe("a large workbook read in part (TXT-6)", () => {
  const big = (count: number, word: string): SheetSpec => ({
    name: "Data",
    rows: [["id", "customer", "amount"], ...Array.from({ length: count }, (_, index) => [index + 1, `${word} ${index + 1}`, (index % 10) + 0.5])],
  });
  const summary: SheetSpec = { name: "Summary", rows: [["city", "total"], ["Haifa", 1], ["Eilat", 2]] };

  it("takes the Columns line from the widest row, not from a <dimension> that says less or more", async () => {
    const rows = [["a", "b", "c", "d"], [1, 2, 3, 4, 5]];
    expect((await read(await xlsx([{ name: "U", rows, dimension: "A1:B2" }]))).text.split("\n")[1]).toBe("Columns: | A | B | C | D | E |");
    expect((await read(await xlsx([{ name: "I", rows, dimension: "A1:XFD1048576" }]))).text.split("\n")[1]).toBe("Columns: | A | B | C | D | E |");
    expect((await read(await xlsx([{ name: "N", rows: [["Title"], ["a", "b", "c"]] }]))).text.split("\n")[1]).toBe("Columns: | A | B | C |");
  });

  it("reads up to the text limit counted in UTF-8 bytes, says where it stopped, and counts what it did not read", async () => {
    for (const word of ["Customer", "לקוח מספר"]) {
      const limit = 20_000;
      const { meta, lines, run, files } = await library("big.xlsx", await xlsx([big(2_000, word), summary]), { maxTextBytes: limit });
      expect(meta.textBytes).toBeLessThanOrEqual(limit);
      const sheet1 = meta.partial!.sheets[0]!;
      expect(sheet1.sheet).toBe(1);
      // Rows with a value: the header is one of the rows read.
      expect(sheet1.rowsRead + sheet1.rowsNotRead!).toBe(2_001);
      expect(sheet1.firstRowNotRead).toBe(sheet1.rowsRead + 1);
      expect(meta.partial!.sheets[1]).toEqual({ sheet: 2, rowsRead: 0, rowsNotRead: 3, firstRowNotRead: 1 });
      const cut = lines.findIndex((line) => line.startsWith("[Not read:"));
      expect(lines[cut]).toBe(`[Not read: ${sheet1.rowsNotRead!.toLocaleString("en-US")} more rows of this sheet, rows ${sheet1.firstRowNotRead!.toLocaleString("en-US")} to 2,001, past the most text kept from one file]`);
      expect(lines.slice(-2)).toEqual(["## Sheet 2: Summary", "[Not read: this sheet's 3 rows with values, rows 1 to 3, past the most text kept from one file]"]);
      // aggregate_table: the identity, and the note.
      const sum = await run("aggregate_table", { metrics: ["count", "sum:amount"] });
      const coverage = sum.coverage as { complete: boolean; rows_not_read: number; first_row_not_read: number; note: string };
      expect([coverage.complete, (sum.rows_read as number) + coverage.rows_not_read]).toEqual([false, 2_000]);
      expect(coverage.first_row_not_read).toBe((sum.rows_read as number) + 2);
      expect(coverage.note).toMatch(/cover only the rows read: tell the user so/);
      expect(toolResultSummary("", sum)).toMatch(/, partial$/);
      expect(stubResult({ name: "aggregate_table", args: { document_id: meta.id } }, { ...sum, groups: Array.from({ length: 60 }, () => (sum.groups as unknown[])[0]) })).toMatchObject({ coverage });
      // A sheet not read is an error that says so, with no name of the file in it.
      expect((await run("aggregate_table", { table: 2 })).error).toBe("Sheet 2 was not read: the file holds more than is kept from one file, and the reading stopped before this sheet (it has 3 rows with values). Tell the user it was not read; they can split the file and attach the part they need.");
      // search, read_document's end, the overview, the card, the frame, the step.
      const search = await run("search_document", { query: word, mode: "exact" });
      expect(search.partial_note).toMatch(/^This file was read in part, as it holds more than is kept from one file: [\d,]+ rows of sheet 1, from row [\d,]+ and sheet 2 \(3 rows\) were not read\. The counts and lines found cover only the text read/);
      expect(toolResultSummary("", search)).toMatch(/matching lines, partial$/);
      expect(stubResult({ name: "search_document", args: { document_id: meta.id, query: word } }, search, true)).toMatchObject({ partial_note: search.partial_note });
      const end = await run("read_document", { start_line: lines.length - 3, end_line: lines.length });
      expect(end.note).toMatch(/^End of the text kept, not of the file\. This file was read in part/);
      expect((await run("get_document_overview")).partial).toMatch(/^This file was read in part/);
      expect(renderCard(meta, cardParts(meta, []))).toMatch(/\nRead in part\. This file was read in part.*Counts, sums and searches cover only the rows read/);
      expect(renderInline(meta, "x").split("\n")[0]).toMatch(/read in part, see the \[Not read\] lines/);
      expect(files).toBeDefined();
    }
  });

  it("leaves rows out from the end when what is written after them does not fit, and refuses a file of which nothing fits", async () => {
    const { partial, text } = await read(await xlsx([big(300, "Customer")]), 4_000);
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(4_000);
    expect(partial!.sheets[0]!.rowsRead + partial!.sheets[0]!.rowsNotRead!).toBe(301);
    await expect(read(await xlsx([{ name: "W", rows: [["x".repeat(5_000)]] }]), 2_000)).rejects.toThrow(/more text than is kept from one file/);
  });

  it("refuses at once a part whose ZIP directory says it unpacks to more than is read, naming the size", async () => {
    const bytes = forgeDeclaredSize(await xlsx([summary], "STORE"), "xl/worksheets/sheet1.xml", 200_000_000);
    const started = performance.now();
    await expect(read(bytes)).rejects.toThrow(/unpacks to 191 MB of XML, more than the 16 MB read from a file of its size/);
    expect(performance.now() - started).toBeLessThan(2_000);
    // A size that says less than the part holds is still caught as it is unpacked.
    await expect(read(forgeDeclaredSize(await xlsx([summary]), "xl/worksheets/sheet1.xml", 100))).rejects.toThrow();
  });

  it("stops softly at the most XML read from one file: the rows kept stay, and the rest is not counted", async () => {
    // Two sheets of about 10 MB of XML each, from a few KB: each fits the 16 MB a small file may
    // unpack to, both together do not.
    const sheetXml = (value: number) => `<worksheet ${S}><sheetData>${`<row><c><v>${value}</v></c></row>`.repeat(400_000)}</sheetData></worksheet>`;
    const archive = new JSZip();
    archive.file("xl/workbook.xml", `<workbook ${S}><sheets>${[1, 2, 3].map((index) => `<sheet name="S${index}" sheetId="${index}" r:id="rId${index}"/>`).join("")}</sheets></workbook>`);
    archive.file("xl/_rels/workbook.xml.rels", `<Relationships ${RELS}>${[1, 2, 3].map((index) => `<Relationship Id="rId${index}" Type="${REL}/worksheet" Target="worksheets/sheet${index}.xml"/>`).join("")}</Relationships>`);
    archive.file("xl/worksheets/sheet1.xml", sheetXml(1));
    archive.file("xl/worksheets/sheet2.xml", sheetXml(2));
    archive.file("xl/worksheets/sheet3.xml", `<worksheet ${S}><sheetData><row r="1"><c r="A1"><v>3</v></c></row></sheetData></worksheet>`);
    const bytes = await archive.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    const { text, partial } = await read(bytes);
    const lines = text.split("\n");
    expect(lines.filter((line) => line.startsWith("[Not read:"))).toEqual([
      expect.stringMatching(/^\[Not read: the rest of this sheet, after row [\d,]+, past the most XML read from one file; its rows were not counted\]$/),
      "[Not read: this sheet, past the most XML read from one file; its rows were not counted]",
    ]);
    expect(lines.slice(-2)).toEqual(["## Sheet 3: S3", "[Not read: this sheet, past the most XML read from one file; its rows were not counted]"]);
    expect(partial!.sheets.map((sheet) => [sheet.sheet, sheet.rowsNotRead])).toEqual([[2, null], [3, null]]);
    // The piece that passes the limit is not read: what came before it is kept.
    expect(partial!.sheets[0]!.rowsRead).toBeGreaterThan(0);
  }, 60_000);
});

describe("rows split at 2,000 characters (TOOLS-13)", () => {
  const orders = (): SheetSpec => ({
    name: "Orders",
    rows: [["Order", "Text", "Amount", "Status"], ...[60, 1_995, 2_600, 6_500, 40].map((length, index) => [1000 + index, "word ".repeat(Math.ceil(length / 5)).slice(0, length).trim(), 100 * (index + 1), index % 2 ? "open" : "paid"])],
  });

  it("joins a workbook row's pieces back by the lines ingest recorded, so every row and its cells after the long one count", async () => {
    const { meta, run } = await library("o.xlsx", await xlsx([orders()]));
    expect(meta.wrappedLines).toBeGreaterThan(0);
    const result = await run("aggregate_table", { metrics: ["sum:Amount", "count"] });
    expect([result.rows_read, (result.groups as Array<Record<string, number>>)[0]!["sum:Amount"]]).toEqual([5, 1_500]);
    expect((await run("aggregate_table", { metrics: ["count"], filters: [{ column: "Status", op: "=", value: "paid" }] })).rows_matched).toBe(3);
    // The row cut right after a pipe: its first piece is no row of its own.
    const wide = { name: "Wide", rows: [Array.from({ length: 30 }, (_, index) => `Col${index + 1}`), ...[1, 2, 3, 4].map((row) => [...Array.from({ length: 29 }, () => "y".repeat(70)), row * 100])] };
    const widened = await (await library("w.xlsx", await xlsx([wide]))).run("aggregate_table", { metrics: ["sum:Col30", "count"] });
    expect([widened.rows_read, (widened.groups as Array<Record<string, number>>)[0]!["sum:Col30"]]).toEqual([4, 1_000]);
  });

  it("joins a CSV record's pieces, quoted or not, with nothing put between them", async () => {
    const long = "word ".repeat(600).trim();
    for (const quoted of [false, true]) {
      const csv = ["Order,Text,Amount", `1,${quoted ? `"${long}, more"` : long},10`, "2,short,20"].join("\n");
      const { run } = await library("o.csv", new TextEncoder().encode(csv));
      const result = await run("aggregate_table", { metrics: ["sum:Amount"], group_by: ["Text"] });
      expect(result.irregular_rows ?? 0).toBe(0);
      expect((result.groups as Array<{ group: { Text: string } }>).map((group) => group.group.Text.length).sort((a, b) => a - b)).toEqual([5, quoted ? long.length + 6 : long.length]);
    }
  });

  it("past the 4,096 splits ingest records: tells a workbook's pieces by its own lines, and leaves out a CSV record it cannot join", async () => {
    // A stored text whose split lines were too many to record: wrappedLines, and no lineSplits.
    const piece = `Row 2: | ${"z".repeat(1_995)} `;
    const sheet = ["## Sheet 1: S", "Columns: | A | B |", "Row 1: | Text | Amount |", piece, "| 7 |", "Row 3: | short | 5 |", "Hidden columns: B"].join("\n");
    const joined = await aggregateTable(doc("xlsx", sheet, { wrappedLines: 1 }), { metrics: ["sum:Amount"] });
    expect([joined.rowsRead, joined.groups[0]!.values["sum:Amount"]]).toEqual([2, 12]);
    // A CSV record's pieces are joined when together they make one record as wide as the header
    // (review fixes, 0.99.15); a piece that no line completes is left out and counted.
    const first = `1,${"w".repeat(1_997)},`;
    const meta = { wrappedLines: 1 };
    const joinedCsv = await aggregateTable(doc("csv", ["Id,Text,Amount", first, "10", "2,b,20"].join("\n"), meta), { metrics: ["sum:Amount"] });
    expect([joinedCsv.rowsRead, joinedCsv.groups[0]!.values["sum:Amount"], joinedCsv.rows]).toEqual([2, 30, { joinedRows: 1 }]);
    const cut = `1,${"w".repeat(1_997)} `;
    const csv = ["Id,Text,Amount", cut, "2,b,20"].join("\n");
    const result = await aggregateTable(doc("csv", csv, meta), { metrics: ["sum:Amount"] });
    expect([result.rowsRead, result.groups[0]!.values["sum:Amount"], result.rows]).toEqual([1, 20, { rowsNotJoined: 1 }]);
    expect(rowsResultFields(result.rows, { format: "csv" } as DocumentMeta)).toEqual({ coverage: { complete: false, rows_not_read: 1, note: "1 row is longer than 2,000 characters, and could not be read whole, so it was left out of these numbers: tell the user so." } });
    // A `| cell |` row of another document, by its last "|".
    const pipes = ["| Text | Amount |", `| ${"q".repeat(1_995)} `, "| 9 |", "| b | 1 |"].join("\n");
    const table = await aggregateTable(doc("docx", pipes, { wrappedLines: 1 }), { metrics: ["sum:Amount"] });
    expect([table.rowsRead, table.groups[0]!.values["sum:Amount"], table.tables]).toEqual([2, 10, 1]);
  });
});

describe("a sheet chosen by its name (TOOLS-4)", () => {
  const names = ["Sales Summary", "Sales", "2", "2025", "תקציב 2026", "תקציב 2027"];

  it("takes the exact name first, ignoring case, then Sheet N, then a number no sheet is named, then one partial match", () => {
    expect(["Sales", "sales", "SALES", "2", "2025", "Sheet 4", "sheet 3: 2", "Summary", "3", 6, "תקציב 2027"].map((wanted) => chooseSheet(wanted, names))).toEqual([2, 2, 2, 3, 4, 4, 3, 1, 3, 6, 6]);
  });

  it("lists the sheets as N: name to the model only, and gives events a count", () => {
    const ambiguous = (() => { try { chooseSheet("תקציב", names); } catch (error) { return error; } })() as DocumentTextError;
    expect(ambiguous).toBeInstanceOf(DocumentTextError);
    expect(ambiguous.message).toBe('"תקציב" is part of the names of 2 sheets: 5: תקציב 2026, 6: תקציב 2027. Name one of them in full, or give its number.');
    expect(ambiguous.eventMessage).toBe(noSuchSheet(6, true));
    expect(() => chooseSheet("nope", names)).toThrow("No sheet \"nope\" in this workbook. Its sheets are: 1: Sales Summary, 2: Sales, 3: 2, 4: 2025, 5: תקציב 2026, 6: תקציב 2027.");
    expect(noSuchSheet(6)).toBe("No such sheet in this workbook, which has 6 sheets.");
  });

  it("keeps the names out of steps and events when the tool fails", async () => {
    const planted = ["Secret Salaries", "Board Minutes"];
    const { run } = await library("s.xlsx", await xlsx(planted.map((name) => ({ name, rows: [["a", "b"], ["x", 1]] }))));
    const failed = await run("aggregate_table", { table: "Payroll", metrics: ["count"] });
    expect(failed.error).toMatch(/1: Secret Salaries, 2: Board Minutes/);
    const told = `${eventErrorTextOf(failed) ?? ""} ${toolResultSummary("Aggregate s.xlsx", failed)}`;
    for (const name of planted) expect(told).not.toContain(name);
    expect(told).toContain("No such sheet in this workbook, which has 2 sheets.");
    // A workbook with more sheets than the outline lists: the names come from the text.
    const many = await library("m.xlsx", await xlsx(Array.from({ length: 405 }, (_, index) => ({ name: index === 403 ? "Target" : `S${index + 1}`, rows: [["v"], [index + 1]] }))));
    expect(many.meta.outline.length).toBeLessThan(405);
    const found = await many.run("aggregate_table", { table: "target", metrics: ["sum:v"] });
    expect([found.table, (found.groups as Array<Record<string, number>>)[0]!["sum:v"]]).toEqual(["Sheet 404: Target", 404]);
  }, 60_000);
});

describe("evidence of a search over a workbook read in part", () => {
  it("is the evidence it was, with no text of the file added", () => {
    const evidence = evidenceOf({ name: "search_document", args: { document_id: "d", query: "x" } }, { document: "f.xlsx", mode: "exact", total_matching_lines: 2, partial_note: "This file was read in part", matches: [{ line: 3, text: "x" }] });
    expect(evidence).toEqual({ tool: "search_document", documentId: "d", document: "f.xlsx", lines: [[3, 3]], query: "x", mode: "exact", totalMatchingLines: 2 });
  });
});
