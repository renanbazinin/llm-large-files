// 0.99.15's pdf area: a PDF table that runs across pages read as one table (TOOLS-7, decisions 8
// and 37), and running headers and footers counted apart in exact searches (FMT-31). The PDFs are
// written here, text placed at (x, y) in Helvetica, as specs/04-tables builds its own: S1 to S5 are
// the spec's, S6b, S7 and S9 the research's, then the classic cases of pdfplumber-style extraction
// (guardrail 4): a "carried forward" seam, a 2-column piece, a footnote between, adjacent unrelated
// tables of the same width.
import "./load-pdf-libraries.js";
import { describe, expect, it } from "vitest";
import { createLargeFiles, createPdfExtractor, MemoryDocumentStore, toolResultSummary, type DocumentMeta, type ExtractedText, type Extractor, type ToolResult } from "../src/index.js";
import { aggregateTable } from "../src/aggregate.js";
import { pageFindings } from "../src/extract.js";
import { EXTRACTED_META_FIELDS, extractedMetaFields, storedMetaFields } from "../src/meta-fields.js";
import { edgeLines, RunningLines, runningKey } from "../src/running-lines.js";
import { grep, SearchableDocument } from "../src/search.js";
import { decidePageJoins, joinsResultFields, tableJoinsFor, type JoinPage } from "../src/table-joins.js";

// ---------- PDFs of positioned text ----------

type Item = { x: number; y: number; text: string; size?: number };

/** A PDF of pages of text placed at (x, y) in Helvetica, 595 x 842 points unless a page says otherwise. */
function makePdf(pages: Array<Item[] | { items: Item[]; box: [number, number] }>): Uint8Array {
  const objects: string[] = [];
  const add = (body: string) => objects.push(body);
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const pagesId = 1 + pages.length * 2 + 1;
  const pageIds: number[] = [];
  for (const page of pages) {
    const { items, box } = Array.isArray(page) ? { items: page, box: [595, 842] } : page;
    const escape = (text: string) => text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    const content = items.map(({ x, y, text, size = 10 }) => `BT /F1 ${size} Tf ${x} ${y} Td (${escape(text)}) Tj ET`).join("\n");
    add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${box[0]} ${box[1]}] /Resources << /Font << /F1 1 0 R >> >> /Contents ${objects.length} 0 R >>`);
    pageIds.push(objects.length);
  }
  add(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`);
  add(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root ${objects.length} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Uint8Array.from(out, (character) => character.charCodeAt(0));
}

/** A table as positioned text: columns at `xs`, rows from `y` down by `step`. */
const table = (rows: string[][], { xs = [60, 220, 380], y = 760, step = 16 }: { xs?: number[]; y?: number; step?: number } = {}): Item[] =>
  rows.flatMap((row, index) => row.map((text, column) => ({ x: xs[column]!, y: y - index * step, text })));
/** Rows of a statement: "Client N", 100 x N, a date in March. */
const clients = (from: number, count: number, amount = (n: number) => String(100 * n)) =>
  Array.from({ length: count }, (_, index) => [`Client ${from + index}`, amount(from + index), `2026-03-${String(1 + ((from + index) % 28)).padStart(2, "0")}`]);
const HEADER = ["Client", "Amount", "Date"];
/** A page's running header and footer: the statement's title, and "Page N of M". */
const running = (page: number, of = 2): Item[] => [{ x: 60, y: 810, text: "ACME Ltd - Bank statement", size: 8 }, { x: 480, y: 30, text: `Page ${page} of ${of}`, size: 8 }];
const suppliers = Array.from({ length: 10 }, (_, index) => [`Supplier ${index}`, String(55 * (index + 1)), `2026-04-${String(index + 1).padStart(2, "0")}`]);
/** A column of amounts aligned to the right at x = `right`. */
const rightAligned = (rows: string[][], xs: number[], right: number, column: number, y = 760): Item[] =>
  rows.flatMap((row, index) => row.map((text, at) => ({ x: at === column ? right - text.length * 5.56 : xs[at]!, y: y - index * 16, text })));

const FIXTURES = {
  s1RepeatedHeader: () => makePdf([[...running(1), ...table([HEADER, ...clients(1, 40)])], [...running(2), ...table([HEADER, ...clients(41, 10)])]]),
  s2NoHeader: () => makePdf([[...running(1), ...table([HEADER, ...clients(1, 40)])], [...running(2), ...table(clients(41, 10))]]),
  s3OwnHeader: () => makePdf([[...running(1), ...table([HEADER, ...clients(1, 40)])], [...running(2), ...table([["SKU", "Qty", "Price"], ...Array.from({ length: 10 }, (_, index) => [`SKU-${900 + index}`, String(index + 1), `${(index + 1) * 9.5}`])])]]),
  s4SameTypes: () => makePdf([[...running(1), ...table([HEADER, ...clients(1, 40)])], [...running(2), ...table(suppliers)]]),
  s5HeadingBetween: () => makePdf([[...running(1), ...table([HEADER, ...clients(1, 12)])], [...running(2), { x: 60, y: 780, text: "Suppliers paid in April", size: 14 }, ...table(suppliers, { y: 750 })]]),
  /** The same width as page 1's table, its middle column elsewhere. */
  s6bColumnsElsewhere: () => makePdf([[...running(1), ...table([HEADER, ...clients(1, 40)])], [...running(2), ...table(suppliers, { xs: [60, 300, 380] })]]),
  /** Table A ends mid-page: 12 rows, 500 points above the footer. */
  s7EndsMidPage: () => makePdf([[...running(1), ...table([HEADER, ...clients(1, 12)])], [...running(2), ...table(suppliers)]]),
  /** Amounts aligned to the right: 2 to 3 digits on page 1, 6 to 7 on page 2, so their left edges move. */
  s9RightAligned: () => makePdf([
    [...running(1), ...rightAligned([["Client", "Amt", "Date"], ...clients(1, 40, (n) => String(10 * n))], [60, 0, 380], 300, 1)],
    [...running(2), ...rightAligned(clients(41, 10, (n) => String(25_000 * n)), [60, 0, 380], 300, 1)],
  ]),
  /** "Balance carried forward" under table A, "Balance brought forward" over table B: prose, not rows. */
  carriedForward: (header: boolean) => makePdf([
    [...running(1), ...table([HEADER, ...clients(1, 40)]), { x: 60, y: 90, text: "Balance carried forward 82,000" }],
    [...running(2), { x: 60, y: 780, text: "Balance brought forward 82,000" }, ...table(header ? [HEADER, ...clients(41, 10)] : clients(41, 10), { y: 750 })],
  ]),
  /** Page 2's piece has 2 columns: the layout pass does not make a table of it. */
  twoColumnPiece: () => makePdf([[...running(1), ...table([HEADER, ...clients(1, 40)])], [...running(2), ...table(clients(41, 10).map((row) => [row[0]!, row[1]!]))]]),
  /** A footnote on page 1 only, under table A. */
  footnoteBetween: () => makePdf([[...running(1), ...table([HEADER, ...clients(1, 40)]), { x: 60, y: 100, text: "* Amounts include VAT", size: 8 }], [...running(2), ...table(clients(41, 10))]]),
  /** Three pages, the header repeated on page 2 only. */
  threePages: () => makePdf([
    [...running(1, 3), ...table([HEADER, ...clients(1, 40)])],
    [...running(2, 3), ...table([HEADER, ...clients(41, 40)])],
    [...running(3, 3), ...table(clients(81, 5))],
  ]),
  /** Two tables on page 1, one above the other, their columns elsewhere; the lower one goes on on page 2. */
  twoTablesOnPage: () => makePdf([
    [...running(1), ...table([["Item", "Qty", "Price"], ["Pens", "4", "2.5"], ["Ink", "2", "9.5"], ["Paper", "10", "4"]], { y: 760, xs: [100, 330, 480] }), { x: 60, y: 690, text: "Paid by bank transfer during the month, as listed below." }, ...table([HEADER, ...clients(1, 30)], { y: 620 })],
    [...running(2), ...table([HEADER, ...clients(31, 10)])],
  ]),
  /** Two tables on page 1 in the same columns, which the layout pass writes as one table, the second header a row of it. */
  mergedOnPage: () => makePdf([
    [...running(1), ...table([["Item", "Qty", "Price"], ["Pens", "4", "2.5"], ["Ink", "2", "9.5"], ["Paper", "10", "4"]], { y: 760 }), { x: 60, y: 660, text: "Payments", size: 14 }, ...table([HEADER, ...clients(1, 30)], { y: 620 })],
    [...running(2), ...table([HEADER, ...clients(31, 10)])],
  ]),
  /** Page 2 starts with the tail of a record cut by the page: an empty first cell, text in the others. */
  recordTail: () => makePdf([[...running(1), ...table([HEADER, ...clients(1, 40)])], [...running(2), ...table([["", "see note", "on page 3"], ...clients(41, 10)])]]),
  /** Page 2 is of another size (landscape). */
  otherSize: () => makePdf([[...running(1), ...table([HEADER, ...clients(1, 40)])], { items: [{ x: 60, y: 560, text: "ACME Ltd - Bank statement", size: 8 }, { x: 700, y: 30, text: "Page 2 of 2", size: 8 }, ...table(clients(41, 10), { y: 520 })], box: [842, 595] }]),
};

const extractor = createPdfExtractor({ pictures: false, checkPages: false });
const extract = (bytes: Uint8Array) => extractor(bytes, { format: "pdf", name: "t.pdf" } as never);

/** Ingests a PDF through the public path and runs a tool on it. */
async function opened(bytes: Uint8Array) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  const meta = await files.ingest({ name: "statement.pdf", bytes });
  const tools = files.tools([meta], {});
  const run = (name: string, args: Record<string, unknown>) => tools.execute(name, { document_id: meta.id, ...args }) as Promise<Record<string, unknown>>;
  return { files, meta, run };
}
const total = (result: Record<string, unknown>, metric: string) => (result.groups as Array<Record<string, unknown>>)[0]?.[metric];

// ---------- TOOLS-7: the join, decided at extraction ----------

describe("PDF tables joined across pages, decided at extraction (TOOLS-7)", () => {
  it("joins a table whose header is repeated on the next page, over the running header and footer, and keeps the text as it was", async () => {
    const extracted = await extract(FIXTURES.s1RepeatedHeader());
    const lines = extracted.text.split("\n");
    expect(extracted.tableJoins).toEqual([{ page: 2, lines: [45, 48] }]);
    // Between the parts: the blank line, the page marker, and page 2's running header and footer.
    expect(lines.slice(44, 48)).toEqual(["", "--- Page 2 ---", "ACME Ltd - Bank statement", "Page 2 of 2"]);
    expect(lines[43]).toBe("| Client 40 | 4000 | 2026-03-13 |");
    expect(lines[48]).toBe("| Client | Amount | Date |");
    // The text is the text of 0.99.14: the marker is out of band.
    expect(extracted.text).not.toMatch(/continue/i);
  });

  it("flags a join on column types when the next page repeats no header (S2)", async () => {
    expect((await extract(FIXTURES.s2NoHeader())).tableJoins).toEqual([{ page: 2, lines: [45, 48], flagged: true }]);
  });

  it("keeps apart a table with its own header (S3), and one after a heading of its page (S5)", async () => {
    expect((await extract(FIXTURES.s3OwnHeader())).tableJoins).toBeUndefined();
    expect((await extract(FIXTURES.s5HeadingBetween())).tableJoins).toBeUndefined();
  });

  it("joins and flags unrelated tables of the same columns, positions and types (S4): no geometry tells them apart (decision 8)", async () => {
    expect((await extract(FIXTURES.s4SameTypes())).tableJoins).toEqual([{ page: 2, lines: [45, 48], flagged: true }]);
  });

  it("keeps apart a table of the same width whose columns are elsewhere (S6b), and a table that ended mid-page (S7)", async () => {
    expect((await extract(FIXTURES.s6bColumnsElsewhere())).tableJoins).toBeUndefined();
    expect((await extract(FIXTURES.s7EndsMidPage())).tableJoins).toBeUndefined();
  });

  it("joins a column of amounts aligned to the right, whose left edges move with their digits (S9)", async () => {
    expect((await extract(FIXTURES.s9RightAligned())).tableJoins).toEqual([{ page: 2, lines: [45, 48], flagged: true }]);
  });

  it("joins over a \"carried forward\" and \"brought forward\" seam, which are captions, not rows", async () => {
    const plain = await extract(FIXTURES.carriedForward(true));
    expect(plain.tableJoins).toHaveLength(1);
    expect(plain.tableJoins![0]!.flagged).toBeUndefined();
    const lines = plain.text.split("\n");
    const [from, to] = plain.tableJoins![0]!.lines;
    expect(lines.slice(from - 1, to)).toContain("Balance carried forward 82,000");
    expect(lines.slice(from - 1, to)).toContain("Balance brought forward 82,000");
    expect((await extract(FIXTURES.carriedForward(false))).tableJoins).toEqual([expect.objectContaining({ flagged: true })]);
  });

  it("does not join a 2-column piece, which the layout pass does not make a table, nor over a footnote of one page (safe failures: today's answer)", async () => {
    expect((await extract(FIXTURES.twoColumnPiece())).tableJoins).toBeUndefined();
    expect((await extract(FIXTURES.footnoteBetween())).tableJoins).toBeUndefined();
  });

  it("joins over three pages, the header's types carried to the third", async () => {
    const extracted = await extract(FIXTURES.threePages());
    expect(extracted.tableJoins?.map((join) => [join.page, join.flagged ?? false])).toEqual([[2, false], [3, true]]);
  });

  it("takes the header of the last table the layout pass wrote on, under another, for the header repeated on the next page", async () => {
    const extracted = await extract(FIXTURES.mergedOnPage());
    expect(extracted.text.split("\n").slice(3, 9)).toEqual(["| Item | Qty | Price |", "| Pens | 4 | 2.5 |", "| Ink | 2 | 9.5 |", "| Paper | 10 | 4 |", "| Payments |  |  |", "| Client | Amount | Date |"]);
    expect(extracted.tableJoins).toEqual([{ page: 2, lines: [40, 43] }]);
  });

  it("joins only the lowest table of a page to the next page, never the one above it", async () => {
    const extracted = await extract(FIXTURES.twoTablesOnPage());
    expect(extracted.tableJoins).toHaveLength(1);
    const lines = extracted.text.split("\n");
    // The join starts after the last row of the lower table, not of the upper one.
    expect(lines[extracted.tableJoins![0]!.lines[0] - 2]).toBe("| Client 30 | 3000 | 2026-03-03 |");
  });

  it("does not join a page that starts with the tail of a cut record (an empty first cell), nor pages of another size", async () => {
    expect((await extract(FIXTURES.recordTail())).tableJoins).toBeUndefined();
    expect((await extract(FIXTURES.otherSize())).tableJoins).toBeUndefined();
  });

  it("joins nothing when the tables are not laid out (tables: false)", async () => {
    const extracted = await createPdfExtractor({ tables: false, pictures: false, checkPages: false })(FIXTURES.s1RepeatedHeader(), { format: "pdf", name: "t.pdf" } as never);
    expect(extracted.tableJoins).toBeUndefined();
  });

  it("counts the picture note under a page's marker among the lines between the parts", () => {
    const page = (rows: string[]) => ["ACME Ltd", ...rows, "Page # of 2"];
    const rowsOf = (from: number, count: number) => Array.from({ length: count }, (_, index) => `| Client ${from + index} | ${from + index} | 2026-03-01 |`);
    const texts = [page(["| Client | Amount | Date |", ...rowsOf(1, 3)]).join("\n"), page(rowsOf(4, 2)).join("\n")];
    const box = (top: number, bottom: number) => ({ box: [50, top, 450, bottom] as [number, number, number, number] });
    const size = { width: 595, height: 842, turn: "1,0,0,-1" };
    const shapes = [{ size, top: box(100, 800), bottom: box(100, 800) }, { size, top: box(60, 200), bottom: box(60, 200) }];
    // Page 1: lines 1 (marker) to 7, a blank line 8; page 2: marker 9, picture note 10, then its text from 11.
    expect(pageFindings(texts, shapes, [false, true]).tableJoins).toEqual([{ page: 2, lines: [7, 11], flagged: true }]);
    expect(pageFindings(texts, shapes, undefined).tableJoins).toEqual([{ page: 2, lines: [7, 10], flagged: true }]);
  });
});

describe("the join decision on its own (decidePageJoins)", () => {
  const size = { width: 600, height: 800, turn: "1,0,0,-1" };
  const rows = (from: number, count: number) => Array.from({ length: count }, (_, index) => `| Client ${from + index} | ${100 * (from + index)} | 2026-03-01 |`);
  const shape = (top: number, bottom: number, columns?: Array<[number, number]>) => ({ box: [50, top, 450, bottom] as [number, number, number, number], ...(columns ? { columns } : {}) });
  const decide = (pages: JoinPage[]) => decidePageJoins(pages, new RunningLines(pages.map((page) => page.lines)));
  const pageOne = (lines: string[] = ["ACME", "| Client | Amount | Date |", ...rows(1, 5), "Page 1"]): JoinPage => ({ lines, size, top: shape(50, 700), bottom: shape(50, 700) });
  const pageTwo = (lines: string[] = ["ACME", ...rows(6, 2), "Page 2"], top = shape(40, 120)): JoinPage => ({ lines, size, top, bottom: top });

  it("needs every check: running lines between, the same columns lined up, A at the page's bottom, a header or fitting rows", () => {
    expect(decide([pageOne(), pageTwo()])).toEqual([{ page: 2, after: 6, before: 1, flagged: true }]);
    // A line of page 2 found on no other page stands between them.
    expect(decide([pageOne(), pageTwo(["ACME", "Summary", ...rows(6, 2), "Page 2"])])).toEqual([]);
    // Another number of columns.
    expect(decide([pageOne(), pageTwo(["ACME", "| Client 6 | 600 |", "Page 2"])])).toEqual([]);
    // Table A ends above the lower quarter of its page.
    expect(decide([{ ...pageOne(), bottom: shape(50, 500) }, pageTwo()])).toEqual([]);
    // Boxes whose edges are 3% of the page apart, without columns.
    expect(decide([pageOne(), pageTwo(undefined, { box: [68, 40, 468, 120] })])).toEqual([]);
    // A header repeated: a plain join.
    expect(decide([pageOne(), pageTwo(["ACME", "| client | AMOUNT | Date |", ...rows(6, 2), "Page 2"])])).toEqual([{ page: 2, after: 6, before: 1, flagged: false }]);
  });

  it("compares columns by the closer of their two edges, so right-aligned amounts match and moved columns do not", () => {
    const above: Array<[number, number]> = [[60, 100], [280, 300], [380, 440]];
    const right: Array<[number, number]> = [[60, 100], [262, 300], [380, 440]];
    const moved: Array<[number, number]> = [[60, 100], [330, 350], [380, 440]];
    expect(decide([{ ...pageOne(), bottom: shape(50, 700, above) }, pageTwo(undefined, shape(40, 120, right))])).toHaveLength(1);
    expect(decide([{ ...pageOne(), bottom: shape(50, 700, above) }, pageTwo(undefined, shape(40, 120, moved))])).toEqual([]);
  });

  it("gives no join without the pages' sizes (tables not laid out), and none on pages of another turn", () => {
    expect(decide([{ lines: pageOne().lines }, pageTwo()])).toEqual([]);
    expect(decide([pageOne(), { ...pageTwo(), size: { ...size, turn: "0,1,1,0" } }])).toEqual([]);
  });

  it("does not take a row with text in a column of numbers for a continuation", () => {
    expect(decide([pageOne(), pageTwo(["ACME", "| Client 6 | n/a | 2026-03-01 |", "Page 2"])])).toEqual([]);
    // A text row is a header of its own when the columns held numbers and dates.
    expect(decide([pageOne(), pageTwo(["ACME", "| SKU | Qty | Price |", ...rows(6, 2), "Page 2"])])).toEqual([]);
  });
});

// ---------- TOOLS-7: aggregate_table reads a joined table as one ----------

describe("aggregate_table over a PDF table joined across pages (TOOLS-7)", () => {
  it("reads S1 as one table of 50 rows, the repeated header dropped, and says its pages", async () => {
    const { run, meta } = await opened(FIXTURES.s1RepeatedHeader());
    expect(meta.tableJoins).toEqual([{ page: 2, lines: [45, 48] }]);
    const result = await run("aggregate_table", { metrics: ["sum:Amount", "count"] });
    expect(result).toMatchObject({ table: "table 1 of 1", rows_read: 50, repeated_header_rows: 1, pages: [1, 2] });
    expect(result.tables_in_file).toBeUndefined();
    expect(result.continued_without_header).toBeUndefined();
    expect(total(result, "sum:Amount")).toBe(127_500);
  });

  it("reads each page's table apart with join_pages: false, as 0.99.14 did", async () => {
    const { run } = await opened(FIXTURES.s1RepeatedHeader());
    const result = await run("aggregate_table", { metrics: ["sum:Amount"], join_pages: false });
    expect(result).toMatchObject({ rows_read: 40, tables_in_file: 2 });
    expect(result.pages).toBeUndefined();
    expect(total(result, "sum:Amount")).toBe(82_000);
    expect(await run("aggregate_table", { metrics: ["count"], join_pages: false, table: 2 })).toMatchObject({ rows_read: 10 });
  });

  it("flags a join on column types, and for an ungrouped result gives the rows of each page and the result without the continuation", async () => {
    const { run } = await opened(FIXTURES.s2NoHeader());
    const result = await run("aggregate_table", { metrics: ["sum:Amount", "count"] });
    expect(result).toMatchObject({ rows_read: 50, pages: [1, 2] });
    expect(total(result, "sum:Amount")).toBe(127_500);
    expect(result.continued_without_header).toEqual({
      pages: [2],
      rows_by_page: { 1: 40, 2: 10 },
      without_continuation: { pages: [1], rows_read: 40, rows_matched: 40, values: { "sum:Amount": 82_000, count: 40 } },
      note: "The rows of page 2 have no header of their own: they were read as part of this table because their columns match the rows above. If they are another table, without_continuation is the result without them.",
    });
  });

  it("gives both sums for S4, the unrelated table joined: the model can tell the user either (guardrail 4)", async () => {
    const { run } = await opened(FIXTURES.s4SameTypes());
    const result = await run("aggregate_table", { metrics: ["sum:Amount"], filters: [{ column: "Amount", op: ">=", value: 100 }] });
    expect(result).toMatchObject({ rows_read: 50, rows_matched: 49 });
    expect(total(result, "sum:Amount")).toBe(82_000 - 0 + 3_025 - 55);
    expect(result.continued_without_header).toMatchObject({ rows_by_page: { 1: 40, 2: 10 }, without_continuation: { rows_read: 40, rows_matched: 40, values: { "sum:Amount": 82_000 } } });
  });

  it("with groups, flags the join and points at join_pages: false instead of a second result", async () => {
    const { run } = await opened(FIXTURES.s2NoHeader());
    const result = await run("aggregate_table", { metrics: ["count"], group_by: ["Date:month"] });
    expect(result.continued_without_header).toEqual({ pages: [2], note: expect.stringContaining("join_pages: false") });
  });

  it("keeps S3 and S5 as two tables, as before", async () => {
    expect(await (await opened(FIXTURES.s3OwnHeader())).run("aggregate_table", { metrics: ["count"] })).toMatchObject({ tables_in_file: 2, rows_read: 40 });
    expect(await (await opened(FIXTURES.s5HeadingBetween())).run("aggregate_table", { metrics: ["count"] })).toMatchObject({ tables_in_file: 2, rows_read: 12 });
  });

  it("reads a table over three pages, with each page's rows, and the result up to the first page joined on types", async () => {
    const { run } = await opened(FIXTURES.threePages());
    const result = await run("aggregate_table", { metrics: ["count"] });
    expect(result).toMatchObject({ rows_read: 85, repeated_header_rows: 1, pages: [1, 2, 3] });
    expect(result.continued_without_header).toMatchObject({ pages: [3], rows_by_page: { 1: 40, 2: 40, 3: 5 }, without_continuation: { pages: [1, 2], rows_read: 80 } });
  });

  it("does not count the carried-forward and brought-forward balances, which are prose between the parts", async () => {
    const { run } = await opened(FIXTURES.carriedForward(true));
    const result = await run("aggregate_table", { metrics: ["sum:Amount"] });
    expect(result).toMatchObject({ rows_read: 50, pages: [1, 2] });
    expect(total(result, "sum:Amount")).toBe(127_500);
  });

  it("numbers the tables of a page above a joined one as before: the upper one is table 1, the joined one table 2", async () => {
    const { run } = await opened(FIXTURES.twoTablesOnPage());
    expect(await run("aggregate_table", { metrics: ["count"] })).toMatchObject({ rows_read: 3, tables_in_file: 2 });
    const joined = await run("aggregate_table", { metrics: ["count"], table: 2 });
    expect(joined).toMatchObject({ rows_read: 40, repeated_header_rows: 1, pages: [1, 2] });
    expect(joined.continued_without_header).toBeUndefined();
  });

  it("reads a document stored without tableJoins (before 0.99.15) page by page", async () => {
    const text = ["--- Page 1 ---", "| A | B | C |", "| x | 1 | 2 |", "", "--- Page 2 ---", "| y | 3 | 4 |"].join("\n");
    const source = (meta: Partial<DocumentMeta>) => new SearchableDocument({ meta: { id: "doc_a", name: "t.pdf", format: "pdf", ...meta } as never, text });
    expect(await aggregateTable(source({}), { metrics: ["count"] })).toMatchObject({ rowsRead: 1, tables: 2 });
    const joined = await aggregateTable(source({ tableJoins: [{ page: 2, lines: [4, 5], flagged: true }] }), { metrics: ["count"] });
    expect(joined).toMatchObject({ rowsRead: 2, tables: 1, joins: { pages: [1, 2], flagged: [2], rowsByPage: { 1: 1, 2: 1 }, without: { rowsRead: 1 } } });
    expect(tableJoinsFor(source({ tableJoins: [{ page: 2, lines: [4, 5] }] }).meta, false)).toBeUndefined();
  });

  it("says nothing of joins for a table read from one page, nor of another table's join", () => {
    expect(joinsResultFields(undefined)).toEqual({});
    expect(joinsResultFields({ pages: [1, 2], flagged: [], rowsByPage: {} })).toEqual({ pages: [1, 2] });
  });
});

// ---------- The metadata round trip ----------

describe("tableJoins and runningLines in the metadata", () => {
  it("are checked, cut, and moved past split lines like the other fields of 0.99.15", () => {
    expect(EXTRACTED_META_FIELDS).toContain("tableJoins");
    expect(EXTRACTED_META_FIELDS).toContain("runningLines");
    const fields = extractedMetaFields({ text: "", tableJoins: [{ page: 2, lines: [10, 12], flagged: true }], runningLines: [2, 3, 15] } as ExtractedText);
    expect(fields).toEqual({ tableJoins: [{ page: 2, lines: [10, 12], flagged: true }], runningLines: [2, 3, 15] });
    expect(storedMetaFields(fields, { keptLines: true, wrapped: 1, continued: [5] })).toEqual({ tableJoins: [{ page: 2, lines: [11, 13], flagged: true }], runningLines: [2, 3, 16] });
    // Out of order, repeated, or not lines: left out whole.
    expect(extractedMetaFields({ text: "", runningLines: [3, 2] } as ExtractedText)).toEqual({});
    expect(extractedMetaFields({ text: "", runningLines: [2, 2] } as ExtractedText)).toEqual({});
    expect(extractedMetaFields({ text: "", runningLines: ["2"] } as unknown as ExtractedText)).toEqual({});
  });

  it("are kept from an extractor of the application's own that wraps the built-in one and passes them on, and only then", async () => {
    const builtIn = createPdfExtractor({ pictures: false, checkPages: false });
    const passing: Extractor = async (bytes, input) => builtIn(bytes, input);
    const dropping: Extractor = async (bytes, input) => ({ text: (await builtIn(bytes, input)).text });
    const ingested = async (extractor: Extractor) => createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), extractors: { pdf: extractor } }).ingest({ name: "s.pdf", bytes: FIXTURES.s2NoHeader() });
    expect((await ingested(passing)).tableJoins).toEqual([{ page: 2, lines: [45, 48], flagged: true }]);
    const dropped = await ingested(dropping);
    expect(dropped.tableJoins).toBeUndefined();
    expect(dropped.runningLines).toBeUndefined();
  });
});

// ---------- FMT-31: running headers and footers ----------

describe("running headers and footers (FMT-31)", () => {
  it("compares lines with their digits and marks of direction left out, and never takes a table row for one", () => {
    expect(runningKey("Page 1 of 2")).toBe(runningKey("Page 2 of 2"));
    expect(runningKey("‏עמוד 3‏")).toBe(runningKey("עמוד 4"));
    expect(runningKey("| a | b |")).toBeUndefined();
    expect(runningKey("   ")).toBeUndefined();
    expect(edgeLines(Array.from({ length: 20 }, (_, index) => `line ${index}`))).toEqual([0, 1, 2, 3, 4, 5, 14, 15, 16, 17, 18, 19]);
  });

  it("finds a line at the edge of 3 pages, or of 2 pages and half of them; not a heading of 2 pages of 10, nor a line inside the page", () => {
    const body = (page: number) => Array.from({ length: 14 }, (_, index) => `Body ${"x".repeat(page * 14 + index + 1)}`);
    const pages = Array.from({ length: 10 }, (_, page) => ["ACME Ltd", ...(page < 2 ? ["Summary"] : []), ...body(page).slice(0, 7), "Inside", ...body(page).slice(7), `Page ${page + 1} of 10`]);
    const running = new RunningLines(pages);
    expect(running.isRunning("ACME Ltd")).toBe(true);
    expect(running.isRunning("Page 7 of 10")).toBe(true);
    expect(running.isRunning("Summary")).toBe(false);
    expect(running.foundElsewhere("Summary", 0)).toBe(true);
    // "Inside" comes back on every page, but in the middle of it: body text.
    expect(running.isRunning("Inside")).toBe(false);
    expect(running.runningOf(0).map((index) => pages[0]![index])).toEqual(["ACME Ltd", "Page 1 of 10"]);
    expect(new RunningLines([["Heading", "a"], ["Heading", "b"]]).isRunning("Heading")).toBe(true);
  });

  it("finds none on a page that has nothing else: a page of one line is its text", () => {
    const running = new RunningLines([["Page 1 of the report."], ["Page 2 of the report."], ["Page 3 of the report."]]);
    expect([0, 1, 2].map((page) => running.runningOf(page))).toEqual([[], [], []]);
  });

  it("counts an exact search's matches on them apart, marked, so a header on each page no longer counts once a page", async () => {
    const { run, meta } = await opened(FIXTURES.threePages());
    expect(meta.runningLines).toEqual([2, 3, 47, 48, 92, 93]);
    const header = await run("search_document", { query: "ACME", mode: "exact" });
    expect(header).toMatchObject({
      total_matching_lines: 0,
      running_header_lines: 3,
      running_header_example: { line: 2, text: "ACME Ltd - Bank statement", running_header: true },
      running_header_note: expect.stringContaining("not in total_matching_lines"),
      matches: [],
    });
    // The rows are counted as before; the header row of each page is a row, not a running line.
    expect(await run("search_document", { query: "Client 4", mode: "exact" })).toMatchObject({ total_matching_lines: 11 });
    expect((await run("search_document", { query: "Client", mode: "exact" })).running_header_lines).toBeUndefined();
    // Regex mode and counts by group too.
    expect(await run("search_document", { query: "Page \\d of", mode: "regex" })).toMatchObject({ total_matching_lines: 0, running_header_lines: 3 });
    // The step says the count only: no document text.
    expect(toolResultSummary("Search", header as ToolResult)).toBe(" — 0 matching lines");
  });

  it("leaves the matches on running lines out of the shown lines, the last one and the groups, within the lines searched", () => {
    const text = ["Head", "alpha one", "Foot", "", "Head", "alpha two", "Foot", "", "Head", "alpha three", "Foot"].join("\n");
    const document = new SearchableDocument({ meta: { id: "doc_a", name: "t.pdf", format: "pdf" } as never, text });
    const runningLines = [1, 3, 5, 7, 9, 11];
    const all = grep(document, "a", { maxResults: 1, contextLines: 0, runningLines });
    expect(all).toMatchObject({ totalMatchingLines: 3, matches: [{ line: 2 }], last: { line: 10 }, running: { count: 3, first: { line: 1, text: "Head", running_header: true } } });
    expect(grep(document, "Foot", { maxResults: 5, contextLines: 0, runningLines, fromLine: 4, toLine: 8 })).toMatchObject({ totalMatchingLines: 0, matches: [], running: { count: 1, first: { line: 7 } } });
    expect(grep(document, "alpha", { maxResults: 5, contextLines: 0, runningLines, order: "last" }).running).toBeUndefined();
    expect(grep(document, "H\\w+", { regex: true, caseSensitive: true, maxResults: 5, contextLines: 0, runningLines, groupBy: "shape" })).toMatchObject({ totalMatchingLines: 0, running: { count: 3 } });
    // Without the option, every line counts, as before 0.99.15.
    expect(grep(document, "Head", { maxResults: 5, contextLines: 0 }).totalMatchingLines).toBe(3);
  });

  it("lists no form of the needle on a running line, so the forms still add up to the count (FMT-31 with TOOLS-6 and TOOLS-12)", () => {
    // A running header on lines 1 and 4 holds the word with a prefix (בחוזה) and the number in another form.
    const text = ["בחוזה מס' 12,500", "החוזה נחתם", "סכום ₪12,500.00", "בחוזה מס' 12,500", "לחוזה צורף נספח"].join("\n");
    const document = new SearchableDocument({ meta: { id: "doc_a", name: "t.pdf", format: "pdf" } as never, text });
    const runningLines = [1, 4];
    const word = grep(document, "חוזה", { maxResults: 10, contextLines: 0, wholeWord: true, runningLines });
    expect(word.totalMatchingLines).toBe(2);
    expect(word.running?.count).toBe(2);
    expect(word.forms?.forms.map((form) => form.form).sort()).toEqual(["החוזה", "לחוזה"]);
    expect(word.forms?.forms.flatMap((form) => form.lines)).not.toContain(1);
    const plain = grep(document, "חוזה", { maxResults: 10, contextLines: 0, runningLines });
    expect(plain.forms?.forms.reduce((sum, form) => sum + form.lines.length, 0)).toBe(plain.totalMatchingLines);
    const number = grep(document, "12500", { maxResults: 10, contextLines: 0, wholeWord: true, runningLines });
    expect(number.totalMatchingLines).toBe(1);
    expect(number.forms?.forms.flatMap((form) => form.lines)).toEqual([3]);
  });
});

// ---------- Review fixes (0.99.15) ----------

describe("review fixes: running lines, overview numbers and headers of PDF tables (0.99.15)", () => {
  const PDF = (pages: Item[][]) => makePdf(pages);

  it("folds only page numbers: numbered titles between same-header tables are never joined", async () => {
    expect(runningKey("Page 3 of 9")).toBe(runningKey("Page 4 of 9"));
    expect(runningKey("עמוד 3 מתוך 9")).toBe(runningKey("עמוד 4 מתוך 9"));
    expect(runningKey("- 3 -")).toBe(runningKey("- 12 -"));
    for (const [left, right] of [["Sales 2023", "Sales 2024"], ["Q1 2024", "Q2 2024"], ["Table 3", "Table 4"], ["Invoice No. 1001", "Invoice No. 1002"], ["Chapter 11", "Chapter 12"]] as const) {
      expect([left, runningKey(left) === runningKey(right)]).toEqual([left, false]);
    }
    const bytes = PDF([
      [...running(1), { x: 60, y: 785, text: "Sales 2023", size: 14 }, ...table([HEADER, ...clients(1, 42)])],
      [...running(2), { x: 60, y: 785, text: "Sales 2024", size: 14 }, ...table([HEADER, ...clients(43, 10)])],
    ]);
    expect((await extract(bytes)).tableJoins).toBeUndefined();
    const { run } = await opened(bytes);
    const result = await run("aggregate_table", { metrics: ["sum:Amount"] });
    expect([result.table, result.rows_read]).toEqual(["table 1 of 2", 42]);
  });

  it("keeps per-page invoice headers and log lines at page edges in the counts (FMT-31)", async () => {
    const invoices = PDF([1, 2, 3, 4].map((page) => [
      { x: 60, y: 800, text: `Invoice No. 100${page}` }, { x: 60, y: 785, text: `Date: 2026-0${page}-15` },
      ...table([["Item", "Qty", "Price"], ["Pens", "4", "2.5"], ["Ink", String(page), "9.5"]], { y: 740 }),
      { x: 60, y: 60, text: `Total due: ${page}0.00 USD` },
    ]));
    const { run } = await opened(invoices);
    const one = await run("search_document", { mode: "exact", query: "Invoice No. 1002" });
    expect([one.total_matching_lines, one.running_header_lines]).toEqual([1, undefined]);
    expect((await run("search_document", { mode: "exact", query: "Total due" })).total_matching_lines).toBe(4);
    const lines = (page: number) => Array.from({ length: 40 }, (_, at): Item => ({ x: 60, y: 800 - at * 18, text: `2026-03-0${page} 10:${String(at).padStart(2, "0")}:00 ERROR Connection timeout to db-${page * 100 + at}` }));
    const log = await opened(PDF([1, 2, 3, 4, 5].map(lines)));
    const errors = await log.run("search_document", { mode: "exact", query: "Connection timeout" });
    expect([errors.total_matching_lines, errors.running_header_lines]).toEqual([200, undefined]);
  });

  it("numbers the overview's tables as aggregate_table does after a join", async () => {
    const bytes = PDF([
      [...running(1), ...table([HEADER, ...clients(1, 40)])],
      [...running(2), ...table([HEADER, ...clients(41, 10)]), { x: 60, y: 560, text: "Stock on hand, counted at the end of the quarter by the warehouse team." }, ...table([["SKU", "Qty", "Price"], ["SKU-0", "1", "9.5"], ["SKU-1", "2", "19"]], { y: 400, xs: [100, 330, 480] })],
    ]);
    const { run } = await opened(bytes);
    const overview = await run("get_document_overview", {});
    const listed = overview.tables as Array<{ table: string; rows: number; header?: string }>;
    expect(listed.map((entry) => [entry.table, entry.rows, entry.header])).toEqual([["table 1 of 2", 50, "Client | Amount | Date"], ["table 2 of 2", 2, "SKU | Qty | Price"]]);
    const second = await run("aggregate_table", { table: 2, metrics: ["count"] });
    expect([second.table, second.rows_read]).toEqual(["table 2 of 2", 2]);
  });

  it("joins a text-only table and a table of two header rows when their headers are repeated", async () => {
    const people = (from: number, count: number) => Array.from({ length: count }, (_, at) => [`Name ${from + at}`, `Dept ${(from + at) % 5}`, `Role ${(from + at) % 3}`]);
    const text = await extract(PDF([[...running(1), ...table([["Name", "Department", "Role"], ...people(1, 42)])], [...running(2), ...table([["Name", "Department", "Role"], ...people(43, 8)])]]));
    expect(text.tableJoins).toEqual([expect.objectContaining({ page: 2 })]);
    expect(text.tableJoins![0]!.flagged).toBeUndefined();
    const rows = (from: number, count: number) => clients(from, count);
    const twoRows = await extract(PDF([[...running(1), ...table([["Account", "Amount", "Posted"], ["name", "USD", "on"], ...rows(1, 41)])], [...running(2), ...table([["Account", "Amount", "Posted"], ["name", "USD", "on"], ...rows(42, 8)])]]));
    expect(twoRows.tableJoins).toEqual([expect.objectContaining({ page: 2 })]);
    expect(twoRows.tableJoins![0]!.flagged).toBeUndefined();
  });

  it("keeps no running line rather than a list cut short", () => {
    const pages = Array.from({ length: 1_500 }, (_, page) => ["ACME Ltd confidential", "Statement of account", `Body line ${page}`, `Page ${page + 1} of 1500`].join("\n"));
    expect(pageFindings(pages, pages.map(() => undefined), undefined).runningLines).toBeUndefined();
    const few = pages.slice(0, 100);
    expect(pageFindings(few, few.map(() => undefined), undefined).runningLines).toHaveLength(300);
  });
});
