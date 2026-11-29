// U6's rows marked by a keyword search (D25, decision 81): each passage of a keyword search gets
// `rows_with_terms`, the rows (a workbook's sheet and row) or the lines that hold the whole phrase
// or every word of the query, phrase first. The passage's text stays as it was.
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore, type ToolOptions } from "../src/index.js";
import { linesWithTerms } from "../src/search.js";
import { rowsWithTerms, rowsWithTermsField } from "../src/rows-with-terms.js";
import { ALL_UNITS_ON, UNITS } from "../src/units.js";
import { utf8 } from "./fake-model.js";
import { REL, RELS, S, zip } from "./xlsx-fixtures.js";

const U6_OFF = { ...ALL_UNITS_ON, u6: false };
type Passage = { lines: string; text: string; rows_with_terms?: unknown };

describe("linesWithTerms", () => {
  it("gives the lines that hold a one-word query, in any case", () => {
    expect(linesWithTerms("refund", ["Order 1 REFUND", "Order 2 paid", "order 3 refunded", "refund"], 41)).toEqual([41, 43, 44]);
    expect(linesWithTerms("refund", ["paid", "paid"], 1)).toEqual([]);
    expect(linesWithTerms("the", ["the end"], 1)).toEqual([]);
  });

  it("gives the lines with the whole phrase first, then those with every word, and leaves out those with some", () => {
    const lines = ["center of quality", "quality control center", "control", "center quality control", "quality control"];
    expect(linesWithTerms("quality control center", lines, 1)).toEqual([2, 4]);
    // No line holds every word: the lines with the most words, when they hold two or more.
    expect(linesWithTerms("quality control audit", lines, 1)).toEqual([2, 4, 5]);
    expect(linesWithTerms("quality audit", ["quality", "audit"], 1)).toEqual([]);
  });

  it("finds a Hebrew word with its prefix letters, and the phrase of the budget's which-row question first", () => {
    const lines = [
      "Row 30: | בקרת איכות - צפון | 120 |",
      "Row 31: | מרכז שירות | 80 |",
      "Row 32: | בקרת איכות - מרכז | 250 |",
      "Row 33: | מרכז הפצה, בקרת איכות | 90 |",
      "Row 34: | במרכז: איכות הבקרה | 10 |",
    ];
    // Row 34 has מרכז (as במרכז) and איכות, but not בקרת: left out.
    expect(linesWithTerms("בקרת איכות - מרכז", lines, 10)).toEqual([12, 13]);
    expect(linesWithTerms("איכות במרכז", lines, 10)).toEqual([12, 13, 14]);
  });
});

/** A CSV of orders, searched with the tools, with "refund" on every seventh row. */
async function orders() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const rows = Array.from({ length: 400 }, (_, index) => `${40_000 + index},${index % 7 === 3 ? "refund" : "paid"},${(index * 37) % 500}`);
  const meta = await files.ingest({ name: "orders.csv", bytes: utf8(["Order,Status,Amount", ...rows].join("\n")) });
  return { files, meta };
}

describe("a keyword search's passages (u6)", () => {
  it("say which lines hold the terms, and keep their text as it was", async () => {
    const { files, meta } = await orders();
    const args = { document_id: meta.id, query: "refund", mode: "keywords", max_results: 3 };
    const on = await files.tools([meta]).execute("search_document", args) as { passages: Passage[] };
    const off = await files.tools([meta], { [UNITS]: U6_OFF } as ToolOptions).execute("search_document", args) as { passages: Passage[] };
    expect(on.passages.length).toBe(3);
    expect(off.passages.map(({ lines, text }) => ({ lines, text }))).toEqual(on.passages.map(({ lines, text }) => ({ lines, text })));
    expect(off.passages.every((passage) => !("rows_with_terms" in passage))).toBe(true);
    for (const passage of on.passages) {
      const expected = passage.text.split("\n").flatMap((line) => (/^\d+\| \d+,refund,/.test(line) ? [Number(line.split("|")[0])] : []));
      expect(expected.length).toBeGreaterThan(0);
      expect(passage.rows_with_terms).toEqual(expected);
      expect(Object.keys(passage).at(-1)).toBe("rows_with_terms");
    }
  });

  it("say nothing for a file without a table, such as a log", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const meta = await files.ingest({ name: "app.log", bytes: utf8(Array.from({ length: 400 }, (_, index) => `2026-03-01T10:00:00Z INFO order ${index} ${index % 9 ? "paid" : "refund"}`).join("\n")) });
    const result = await files.tools([meta]).execute("search_document", { document_id: meta.id, query: "refund", mode: "keywords" }) as { passages: Passage[] };
    expect(result.passages.length).toBeGreaterThan(0);
    expect(result.passages.every((passage) => !("rows_with_terms" in passage))).toBe(true);
  });

  it("give a workbook's rows as sheet and row", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const cell = (row: number, values: string[]) => `<row r="${row}">${values.map((value, at) => `<c r="${String.fromCharCode(65 + at)}${row}" t="inlineStr"><is><t>${value}</t></is></c>`).join("")}</row>`;
    const sheet = (rows: string[][]) => `<worksheet ${S}><sheetData>${rows.map((values, index) => cell(index + 1, values)).join("")}</sheetData></worksheet>`;
    const first = [["Region", "Status"], ...Array.from({ length: 300 }, (_, index) => [`North ${index}`, "paid"])];
    const second = [["Region", "Status"], ...Array.from({ length: 300 }, (_, index) => [`South ${index}`, index === 7 || index === 9 ? "late refund" : "paid"])];
    const bytes = await zip({
      "xl/workbook.xml": `<workbook ${S}><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/><sheet name="2025" sheetId="2" r:id="rId2"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships ${RELS}><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": sheet(first),
      "xl/worksheets/sheet2.xml": sheet(second),
    });
    const meta = await files.ingest({ name: "sales.xlsx", bytes });
    const result = await files.tools([meta]).execute("search_document", { document_id: meta.id, query: "late refund", mode: "keywords", max_results: 1 }) as { passages: Passage[] };
    expect(result.passages[0]!.rows_with_terms).toEqual([{ sheet: "2025", row: 9 }, { sheet: "2025", row: 11 }]);
  });
});

// Review round 1 of 0.99.16 (F30, F31, F66): a question names a column that sits only in the
// header, holds function words that are substrings of cells, and a workbook line starts with its
// "Row N:" label. None of these may mark the wrong row.
describe("rows_with_terms on a question (F30, F31, F66)", () => {
  // firstLine 130: line 130 = 40129, 131 = 40130, 132 = 40131, 133 = 40132
  const rows = ["40129,Desk lamps,Berlin,120", "40130,Desk chairs,Berlin,480", "40131,Office chairs,Paris,500", "40132,Lamps,Rome,90"];

  it("marks the row with the order number, not one where 'is' and 'of' are substrings (F31)", () => {
    // 'is' is in 'Paris', 'of' starts 'Office': neither counts. The key 40130 names the row.
    expect(linesWithTerms("what is the amount of order 40130?", rows, 130)).toEqual([131]);
    expect(linesWithTerms("how much is order 40130", rows, 130)).toEqual([131]);
    expect(rowsWithTermsField("what is the amount of order 40130?", rows, 130, { format: "csv", outline: [], hasTable: true })).toEqual({ rows_with_terms: [131] });
  });

  it("matches a number whole: 120 is not found in 1200 or 41205", () => {
    expect(linesWithTerms("120", ["a,1200", "b,41205", "c,120", "d,120.50"], 1)).toEqual([3, 4]);
  });

  it("counts a word found inside another word only from its start", () => {
    expect(linesWithTerms("order", ["border control", "Order 7", "reorder", "orders shipped"], 1)).toEqual([2, 4]);
  });

  it("a word that names a column is held by every row, and the header row is never marked", () => {
    const lines = ["order_id,status,amount,customer", "40000,paid,0.00,cust0", "40001,refund,37.00,cust1"];
    const columns = [["order_id", "status", "amount", "customer"]];
    expect(linesWithTerms("refund amount", lines, 1, columns)).toEqual([3]);
    expect(linesWithTerms("what is the amount of order 40001?", lines, 1, columns)).toEqual([3]);
    // Only column names: no row is marked, the header least of all.
    expect(linesWithTerms("amount", lines, 1, columns)).toEqual([]);
  });

  /** The orders CSV of D25's eval question: header "order_id,status,amount,customer", order 40130 on line 132. */
  async function ordersWithIds() {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const lines = Array.from({ length: 400 }, (_, index) => `${40_000 + index},${index % 7 === 3 ? "refund" : "paid"},${(index * 37) % 500}.00,cust${index}`);
    const meta = await files.ingest({ name: "orders.csv", bytes: utf8(["order_id,status,amount,customer", ...lines].join("\n")) });
    return { files, meta };
  }

  it("the passage holding order 40130 marks its row, and the header is not marked (F30, D25's question)", async () => {
    const { files, meta } = await ordersWithIds();
    for (const query of ["what is the amount of order 40130?", "order 40130"]) {
      const result = await files.tools([meta]).execute("search_document", { document_id: meta.id, query, mode: "keywords", max_results: 10 }) as { passages: Passage[] };
      const holding = result.passages.find((passage) => /^\d+\| 40130,/m.test(passage.text));
      expect(holding, query).toBeDefined();
      expect(holding!.rows_with_terms, query).toEqual([132]);
      for (const passage of result.passages) expect((passage.rows_with_terms as number[] | undefined) ?? [], query).not.toContain(1);
    }
  });

  it("'refund amount' marks the refund rows (F30)", async () => {
    const { files, meta } = await ordersWithIds();
    const result = await files.tools([meta]).execute("search_document", { document_id: meta.id, query: "refund amount", mode: "keywords", max_results: 10 }) as { passages: Passage[] };
    expect(result.passages.length).toBeGreaterThan(0);
    for (const passage of result.passages) {
      const expected = passage.text.split("\n").flatMap((line) => (/^\d+\| \d+,refund,/.test(line) ? [Number(line.split("|")[0])] : []));
      expect(passage.rows_with_terms).toEqual(expected.length > 0 ? expected : undefined);
    }
  });

  const sheetMeta = { format: "xlsx", outline: [{ line: 1, title: "Sheet 1: Orders" }] } as never;

  it("does not count a workbook row's 'Row N:' label as a hit (F66)", () => {
    const lines = ["## Sheet 1: Orders", "Row 99: | ORD-5097 | East | 12 |", "Row 100: | ORD-5098 | East | 36 |", "Row 101: | ORD-5099 | West | 100 |"];
    // No row's cells hold both "East" and "100"; Row 100 has only East in its cells.
    const found = rowsWithTerms("East 100", lines, 1, sheetMeta) as Array<{ row: number }> | undefined;
    expect(found?.some((entry) => entry.row === 100) ?? false).toBe(false);
    expect(rowsWithTerms("ORD-5099 100", lines, 1, sheetMeta)).toEqual([{ sheet: "Orders", row: 101 }]);
  });

  it("does not mark a workbook row by a piece of its label (Row 1200 for '120') (F66)", () => {
    const lines = ["## Sheet 1: Orders", "Row 1200: | ORD-1 | East | 7 |", "Row 1201: | ORD-2 | East | 9 |"];
    const found = rowsWithTerms("East 120", lines, 1, sheetMeta) as Array<{ row: number }> | undefined;
    expect(found?.some((entry) => entry.row === 1200) ?? false).toBe(false);
  });
});

// Review round 2 of 0.99.16: the F30 header rule matched the profile's column names as substrings,
// so a headerless sheet's letter names ("A", "B", "C") made every row holding those letters its
// header, and a synthesised "Column 1" (an empty header cell, a pandas index) kept the real header
// a candidate row.
describe("rows_with_terms and a table's header (R2-tools-hooks-1, R2-tools-hooks-2)", () => {
  it("unit: a data row holding the letters a, b, c of a headerless sheet is still marked", () => {
    expect(linesWithTerms("late refund", ["Row 8: | 40007 | Cobalt Labs | late refund |"], 1, [["A", "B", "C"]])).toEqual([1]);
    // Short real names are names, not substrings: "id" in "Idaho", "name" in "renamed".
    expect(linesWithTerms("late refund", ["7,Idaho renamed,late refund"], 1, [["id", "name"]])).toEqual([1]);
  });

  it("e2e: every row with 'late refund' on a headerless sheet is marked", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const customers = ["Acme Bakery", "Globex", "Initech", "Cobalt Labs"];
    const cell = (row: number, values: string[]) => `<row r="${row}">${values.map((value, at) => `<c r="${String.fromCharCode(65 + at)}${row}" t="inlineStr"><is><t>${value}</t></is></c>`).join("")}</row>`;
    const rows = Array.from({ length: 300 }, (_, i) => [String(40_000 + i), customers[i % 4]!, i % 5 === 2 ? "late refund" : "paid"]);
    const sheet = `<worksheet ${S}><sheetData>${rows.map((v, i) => cell(i + 1, v)).join("")}</sheetData></worksheet>`;
    const bytes = await zip({
      "xl/workbook.xml": `<workbook ${S}><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships ${RELS}><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": sheet,
    });
    const meta = await files.ingest({ name: "sales.xlsx", bytes });
    const result = await files.tools([meta]).execute("search_document", { document_id: meta.id, query: "late refund", mode: "keywords", max_results: 1 }) as { passages: Passage[] };
    const passage = result.passages[0]!;
    const expected = passage.text.split("\n").flatMap((line) => { const m = /Row (\d+):.*late refund/.exec(line); return m ? [{ sheet: "Sales", row: Number(m[1]) }] : []; });
    expect(expected.length).toBeGreaterThan(2);
    expect(passage.rows_with_terms).toEqual(expected);
  });

  it("does not mark the header row for D25's question when the header has an empty cell (pandas index column)", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const lines = Array.from({ length: 400 }, (_, index) => `${index},${40_000 + index},${index % 7 === 3 ? "refund" : "paid"},${(index * 37) % 500}.00,cust${index}`);
    const meta = await files.ingest({ name: "orders.csv", bytes: utf8([",order_id,status,amount,customer", ...lines].join("\n")) });
    for (const query of ["what is the amount of order 40130?", "order 40130"]) {
      const result = await files.tools([meta]).execute("search_document", { document_id: meta.id, query, mode: "keywords", max_results: 10 }) as { passages: Passage[] };
      const holding = result.passages.find((passage) => /^\d+\| 130,40130,/m.test(passage.text));
      expect(holding, query).toBeDefined();
      expect(holding!.rows_with_terms, query).toEqual([132]);
      for (const passage of result.passages) expect((passage.rows_with_terms as number[] | undefined) ?? [], query).not.toContain(1);
    }
  });

  it("unit: a synthesised 'Column 1' name does not keep the header a candidate row", () => {
    const lines = [",order_id,status,amount,customer", "0,40000,paid,0.00,cust0", "1,40001,refund,37.00,cust1"];
    expect(linesWithTerms("what is the amount of order 40130?", lines, 1, [["Column 1", "order_id", "status", "amount", "customer"]])).not.toContain(1);
    expect(linesWithTerms("what is the amount of order 40130?", lines, 1, [["order_id", "status", "amount", "customer"]])).toEqual([]);
  });

  it("unit: a header name the profile cut at 32 characters still names the header", () => {
    const long = "total amount invoiced to customer in euros";
    const lines = [`order_id,${long},status`, "40000,12.00,paid", "40001,37.00,refund"];
    expect(linesWithTerms("refund 40001", lines, 1, [["order_id", long.slice(0, 32), "status"]])).toEqual([3]);
    expect(linesWithTerms("order status", lines, 1, [["order_id", long.slice(0, 32), "status"]])).toEqual([]);
  });
});

// Review round 3 of 0.99.16: the round-2 rule took any names that were all short upper-case codes in
// letter order ("ID", "QTY", "SKU"; "AUD", "EUR", "GBP", "USD"; a lone "SKU") for a headerless
// sheet's letters, so the real header was a candidate row and was marked again (F30/D25).
describe("rows_with_terms and a header of short upper-case codes (R3-tools-hooks-1)", () => {
  it("unit: linesWithTerms leaves out the header line", () => {
    expect(linesWithTerms("QTY of SKU P-1130", ["ID,QTY,SKU", "131,17,P-1000", "132,18,P-1001"], 1, [["ID", "QTY", "SKU"]])).not.toContain(1);
    expect(linesWithTerms("EUR GBP 1.030", ["AUD,EUR,GBP,USD", "1.500,0.900,0.800,1.000"], 1, [["AUD", "EUR", "GBP", "USD"]])).not.toContain(1);
    expect(linesWithTerms("QTY of SKU P-1130", ["SKU,QTY,ID", "P-1000,17,131"], 1, [["SKU", "QTY", "ID"]])).not.toContain(1);
    expect(linesWithTerms("QTY of SKU P-1130", ["Row 1: | ID | QTY | SKU |", "Row 2: | 131 | 17 | P-1130 |"].map((line) => line.replace(/^Row \d+: /, "")), 1, [["ID", "QTY", "SKU"]])).toEqual([2]);
    expect(linesWithTerms("SKU URL", ["SKU", "P-1000"], 1, [["SKU"]])).toEqual([]);
    // A headerless sheet's letters still give no header: a row is marked whatever letters it holds.
    expect(linesWithTerms("late refund", ["| 40007 | Cobalt Labs | late refund |"], 1, [["A", "B", "C"]])).toEqual([1]);
    expect(linesWithTerms("late refund", ["| A | B | late refund |"], 1, [["A", "C"]])).toEqual([1]);
  });

  it("e2e: search_document over stock.csv does not mark line 1", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const rows = Array.from({ length: 400 }, (_, i) => `${i + 1},${(i * 7) % 50},P-${1000 + i}`);
    const meta = await files.ingest({ name: "stock.csv", bytes: utf8(["ID,QTY,SKU", ...rows].join("\n")) });
    expect(meta.tableProfile?.tables.map((t) => t.columns.map((c) => c.name))).toEqual([["ID", "QTY", "SKU"]]);
    const r = (await files.tools([meta]).execute("search_document", { document_id: meta.id, query: "QTY of SKU P-1130", mode: "keywords", max_results: 10 })) as { passages: Passage[] };
    const marked = r.passages.flatMap((p) => (p.rows_with_terms as number[] | undefined) ?? []);
    expect(marked.length).toBeGreaterThan(0);
    expect(marked).not.toContain(1);
  });

  it("e2e: a workbook sheet whose header is ID | QTY | SKU does not mark row 1", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const cell = (row: number, values: string[]) => `<row r="${row}">${values.map((value, at) => `<c r="${String.fromCharCode(65 + at)}${row}" t="inlineStr"><is><t>${value}</t></is></c>`).join("")}</row>`;
    const rows = [["ID", "QTY", "SKU"], ...Array.from({ length: 300 }, (_, i) => [String(i + 1), String((i * 7) % 50), `P-${1000 + i}`])];
    const sheet = `<worksheet ${S}><sheetData>${rows.map((v, i) => cell(i + 1, v)).join("")}</sheetData></worksheet>`;
    const bytes = await zip({
      "xl/workbook.xml": `<workbook ${S}><sheets><sheet name="Stock" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships ${RELS}><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": sheet,
    });
    const meta = await files.ingest({ name: "stock.xlsx", bytes });
    expect(meta.tableProfile?.tables.map((t) => t.columns.map((c) => c.name))).toEqual([["ID", "QTY", "SKU"]]);
    const r = (await files.tools([meta]).execute("search_document", { document_id: meta.id, query: "QTY of SKU P-1130", mode: "keywords", max_results: 10 })) as { passages: Passage[] };
    const marked = r.passages.flatMap((p) => (p.rows_with_terms as Array<{ row: number }> | undefined) ?? []).map((entry) => entry.row);
    expect(marked.length).toBeGreaterThan(0);
    expect(marked).not.toContain(1);
  });
});
