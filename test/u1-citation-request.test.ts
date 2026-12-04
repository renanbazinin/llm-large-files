// The citation request (0.99.16, decisions 66-70): per format, fixed strings chosen in code. A
// question with no workbook keeps the sentences of 0.99.15; a question whose files are all workbooks
// is asked for the Row number; a mixed question gets one sentence with both forms. The row sentence
// of INLINE_TABLES_LINE is folded into the citation line (D11), the closing asks "with citations"
// (D12), and aggregate_table's description and its `cite` field follow (D14). Since 0.99.17 the
// example of each citation sentence is a mark ("[[app.log:L1203]]"), and nothing else of it changed.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskOptions, type LargeFiles, type ModelRequest, type ToolOptions } from "llm-large-files";
import { calls, fakeModel, says, serviceLog, utf8 } from "llm-large-files/testing";
import { FINAL_ANSWER_REQUEST, FINAL_ANSWER_WITH_FILES } from "../src/ask.js";
import { INLINE_CITATION_LINE, INLINE_TABLES_LINE, inlineInstruction } from "../src/plan.js";
import { workbook } from "./xlsx-fixtures.js";

const base = { tokens: 0, bytes: 0 };

const OLD_EVIDENCE = "Base your answer on text you actually read. Cite line numbers like [[app.log:L1203]]. If the tools did not find something, say so rather than guessing.";
const ROWS_EVIDENCE = "Base your answer on text you actually read. Cite the Row number shown, like [[sales.xlsx:Sales:Row 8]]. If the tools did not find something, say so rather than guessing.";
const MIXED_EVIDENCE = "Base your answer on text you actually read. Cite line numbers like [[app.log:L1203]], and a spreadsheet row by the Row number shown, like [[sales.xlsx:Sales:Row 8]]. If the tools did not find something, say so rather than guessing.";
const OLD_TABLES = "Files shown in full can still be counted exactly: use aggregate_table for counts, sums and groups over their tables, and search_document exact for matching lines. In a spreadsheet, give the Row number when asked which row.";
const TABLES_WITHOUT_ROWS = "Files shown in full can still be counted exactly: use aggregate_table for counts, sums and groups over their tables, and search_document exact for matching lines.";
const OLD_CITATION = "Cite line numbers like [[report.docx:L12]].";
const ROWS_CITATION = "Cite the Row number shown, like [[sales.xlsx:Sales:Row 8]].";
const MIXED_CITATION = "Cite line numbers like [[report.docx:L12]], and a spreadsheet row by the Row number shown, like [[sales.xlsx:Sales:Row 8]].";
const OLD_REQUEST = "Stop using tools now. Answer my question using only what the tools returned above, with line citations. Say plainly what you could not find. Answer in the language of my question.";
const OLD_WITH_FILES = "Stop using tools now. Answer my question using only the files shown in full and what the tools returned above, with line citations. Say plainly what you could not find. Answer in the language of my question.";
const OLD_AGGREGATE_END = "Each group lists the lines of its first rows, to cite.";
const ROWS_AGGREGATE_END = "Each group lists where its first rows are, to cite.";

const cell = (row: number, ...values: Array<string | number>) => `<row r="${row}">${values.map((value, at) => `<c r="${String.fromCharCode(65 + at)}${row}"${typeof value === "string" ? ' t="inlineStr"><is><t>' + value + "</t></is></c>" : `><v>${value}</v></c>`}`).join("")}</row>`;

/** A library with a small workbook (sent whole), a large one (searched), a CSV, a log (searched) and a note. */
async function library() {
  const files = createLargeFiles({ store: new MemoryDocumentStore(), requireOwner: false, budget: { inlineTokens: 3_000 } });
  const small = await files.ingest({ id: "sheet-1", name: "budget.xlsx", bytes: await workbook(cell(1, "Department", "Amount") + cell(2, "Sales", 120) + cell(3, "Support", 80) + cell(4, "Research", 250)) });
  const bigRows = Array.from({ length: 1_500 }, (_, index) => cell(index + 2, `Item number ${index + 1} of the long list`, index * 3));
  const big = await files.ingest({ id: "sheet-2", name: "items.xlsx", bytes: await workbook(cell(1, "Item", "Amount") + bigRows.join("")) });
  const csv = await files.ingest({ id: "csv-1", name: "orders.csv", bytes: utf8(["id,amount", "1,10", "2,20", "3,30"].join("\n")) });
  const bigCsv = await files.ingest({ id: "csv-2", name: "ledger.csv", bytes: utf8(["id,amount", ...Array.from({ length: 3_000 }, (_, index) => `${index + 1},${index * 7}`)].join("\n")) });
  const log = await files.ingest({ id: "log-1", name: "app.log", bytes: utf8(serviceLog(2_000)) });
  const note = await files.ingest({ id: "note-1", name: "notes.md", bytes: utf8("# Notes\n\nThe code word is heron.\n") });
  return { files, small, big, csv, bigCsv, log, note };
}

const prepare = (files: LargeFiles, ids: string[], numberInline = true) =>
  files.prepare(ids, base, { inlineTables: "tools", numberInline });

describe("the citation sentence of a question, per format (D10, D11)", () => {
  it("a question with no workbook keeps every sentence of 0.99.15", async () => {
    const { files, log, csv, note } = await library();
    const searched = await prepare(files, [log.id]);
    expect(searched.instruction).toContain(OLD_EVIDENCE);
    const inline = await prepare(files, [csv.id, note.id]);
    expect(inlineInstruction(inline, true)).toBe(`${OLD_TABLES}\n${OLD_CITATION}`);
    const mixed = await prepare(files, [csv.id, log.id]);
    expect(mixed.instruction).toContain(OLD_EVIDENCE);
    expect(inlineInstruction(mixed, true)).toBe(OLD_TABLES);
  });

  it("a question whose files are all workbooks is asked for the Row number, once", async () => {
    const { files, small, big } = await library();
    const searched = await prepare(files, [big.id]);
    expect(searched.plan.searchable.map((meta) => meta.id)).toEqual([big.id]);
    expect(searched.instruction).toContain(ROWS_EVIDENCE);
    expect(searched.instruction).not.toContain(OLD_EVIDENCE);
    const inline = await prepare(files, [small.id]);
    expect(inline.plan.inline.map((meta) => meta.id)).toEqual([small.id]);
    expect(inlineInstruction(inline, true)).toBe(`${TABLES_WITHOUT_ROWS}\n${ROWS_CITATION}`);
    // Searched and sent whole, all workbooks: the guide's sentence, and the table line without its row sentence.
    const both = await prepare(files, [small.id, big.id]);
    expect(both.instruction).toContain(ROWS_EVIDENCE);
    expect(inlineInstruction(both, true)).toBe(TABLES_WITHOUT_ROWS);
  });

  it("a mixed question gets one sentence with both forms", async () => {
    const { files, small, big, log, note } = await library();
    expect((await prepare(files, [big.id, log.id])).instruction).toContain(MIXED_EVIDENCE);
    expect(inlineInstruction(await prepare(files, [small.id, note.id]), true)).toBe(`${TABLES_WITHOUT_ROWS}\n${MIXED_CITATION}`);
  });

  it("searched files and a workbook sent whole: the row sentence comes from the guide's sentence (D11)", async () => {
    const { files, small, log } = await library();
    const prepared = await prepare(files, [small.id, log.id]);
    expect(prepared.plan.inline.map((meta) => meta.id)).toEqual([small.id]);
    expect(prepared.plan.searchable.map((meta) => meta.id)).toEqual([log.id]);
    expect(prepared.instruction).toContain(MIXED_EVIDENCE);
    expect(inlineInstruction(prepared, true)).toBe(TABLES_WITHOUT_ROWS);
  });

  it("a workbook sent whole without numbers keeps the table line's row sentence: no other line names rows", async () => {
    const { files, small } = await library();
    const prepared = await prepare(files, [small.id], false);
    expect(inlineInstruction(prepared, false)).toBe(OLD_TABLES);
  });

  it("the tables-only path (no tool turn fits) gets the row sentence from the citation line (D11)", async () => {
    const { files, small } = await library();
    const prepared = await prepare(files, [small.id]);
    expect(inlineInstruction({ plan: prepared.plan }, true)).toBe(ROWS_CITATION);
    expect(INLINE_CITATION_LINE).toBe(OLD_CITATION);
    expect(INLINE_TABLES_LINE).toBe(OLD_TABLES);
  });
});

const textOf = (request: ModelRequest) => request.messages.flatMap((message) => ("parts" in message ? message.parts.map((part) => part.text ?? "") : [])).join("\n");
const ask = (options: Omit<AskOptions, "messages">) => askWithFiles({ ...options, messages: [{ role: "user", text: "How much?" }] });

describe("the questions as they are sent", () => {
  it("the tables-only request of a workbook: the Row sentence", async () => {
    const { files, small } = await library();
    const model = fakeModel([says("120.")]);
    await ask({ files, model, documentIds: [small.id], limits: { toolTurns: 1 } });
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]!.tools).toBeUndefined();
    expect(model.requests[0]!.system).toBe(ROWS_CITATION);
  });

  it("searched files and a workbook sent whole, as sent", async () => {
    const { files, small, log } = await library();
    const model = fakeModel([says("120.")]);
    await ask({ files, model, documentIds: [small.id, log.id] });
    const system = model.requests[0]!.system!;
    expect(system).toContain(MIXED_EVIDENCE);
    expect(system).toContain(TABLES_WITHOUT_ROWS);
    expect(system.match(/Row number/g)?.length ?? 0).toBe(1);
  });

  it("the closing asks for citations, not line citations (D12)", async () => {
    expect(FINAL_ANSWER_REQUEST).toBe(OLD_REQUEST.replace("with line citations", "with citations"));
    expect(FINAL_ANSWER_WITH_FILES).toBe(OLD_WITH_FILES.replace("with line citations", "with citations"));
    const { files, csv, log } = await library();
    const inline = fakeModel([calls([{ id: "c1", name: "search_document", args: { document_id: csv.id, query: "20", mode: "exact" } }]), says("20.")]);
    await ask({ files, model: inline, documentIds: [csv.id], limits: { toolTurns: 2 } });
    expect(inline.requests[1]!.toolChoice).toBe("none");
    expect(textOf(inline.requests[1]!).endsWith(FINAL_ANSWER_WITH_FILES)).toBe(true);
    const searched = fakeModel([calls([{ id: "c1", name: "search_document", args: { document_id: log.id, query: "ERROR", mode: "exact" } }]), says("None.")]);
    await ask({ files, model: searched, documentIds: [log.id], limits: { toolTurns: 2 } });
    expect(textOf(searched.requests[1]!).endsWith(FINAL_ANSWER_REQUEST)).toBe(true);
  });
});

describe("aggregate_table, its description and its cite field (D14)", () => {
  const tools = (files: LargeFiles, metas: Parameters<LargeFiles["tools"]>[0], options: ToolOptions = {}) => files.tools(metas, options);
  const aggregateOf = (set: ReturnType<LargeFiles["tools"]>) => set.declarations.find((one) => one.name === "aggregate_table")!.description;

  it("the description says where the groups' rows are when a workbook is among the files; else 0.99.15's", async () => {
    const { files, big, bigCsv } = await library();
    expect(aggregateOf(tools(files, [big]))).toMatch(new RegExp(`${ROWS_AGGREGATE_END.replace(/[.]/g, "\\.")}$`));
    expect(aggregateOf(tools(files, [big]))).not.toContain(OLD_AGGREGATE_END);
    expect(aggregateOf(tools(files, [bigCsv]))).toMatch(/Each group lists the lines of its first rows, to cite\.$/);
    // The same through `declare`, as askWithFiles declares the tools.
    const declared = tools(files, [big], { declare: ["search_document", "read_document", "aggregate_table"] });
    expect(aggregateOf(declared)).toMatch(/where its first rows are, to cite\.$/);
  });

  it("a workbook's cite names its sheet and Excel rows, sent whole or searched", async () => {
    const { files, small, big } = await library();
    const inline = await tools(files, [small], { inline: [small.id] }).execute("aggregate_table", { document_id: small.id, metrics: ["sum:Amount"] });
    expect(inline.cite).toBe("Cite the rows in your answer by sheet and Row number, like [[budget.xlsx:Data:Row 2, Row 3, Row 4]].");
    const searched = await tools(files, [big]).execute("aggregate_table", { document_id: big.id, metrics: ["count"] });
    expect(searched.cite).toBe("Cite the rows in your answer by sheet and Row number, like [[items.xlsx:Data:Row 2, Row 3, Row 4]].");
  });

  it("another table's cite keeps the line form, and a searched one gets it too", async () => {
    const { files, csv, bigCsv } = await library();
    const inline = await tools(files, [csv], { inline: [csv.id] }).execute("aggregate_table", { document_id: csv.id, metrics: ["count"] });
    expect(inline.cite).toBe("Cite the lines listed in your answer, like [[orders.csv:L2, L3, L4]].");
    const searched = await tools(files, [bigCsv]).execute("aggregate_table", { document_id: bigCsv.id, metrics: ["count"] });
    expect(searched.cite).toBe("Cite the lines listed in your answer, like [[ledger.csv:L2, L3, L4]].");
  });
});
