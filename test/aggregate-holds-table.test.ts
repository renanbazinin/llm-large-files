// Decision 56, as taken in 0.99.16 (D22, decision 78, unit u7): aggregate_table and its guide line
// are offered only when a file of the question holds a table, by the ingest field `hasTable`
// (`isToolable(format, text)`), with the format rule for documents stored before it.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskOptions, type DocumentMeta, type ToolOptions } from "../src/index.js";
import { documentToolsInstruction, holdsTable, questionTools } from "../src/plan.js";
import { ALL_UNITS_ON, UNITS } from "../src/units.js";
import { calls, fakeModel, says, serviceLog, utf8 } from "./fake-model.js";
import { p, word } from "./word-fixtures.js";
import { workbook } from "./xlsx-fixtures.js";

const U7_OFF = { ...ALL_UNITS_ON, u7: false };
const notes = async () => "Nothing (L1).";
const names = (declarations: Array<{ name: string }>) => declarations.map((declaration) => declaration.name);
const prose = (count: number) => Array.from({ length: count }, (_, index) => `Line ${index + 1} of the diary: a quiet day, nothing to report.`).join("\n");
const pipeTable = "| Name | Amount |\n| --- | --- |\n| A | 1 |\n| B | 2 |\n| C | 3 |";

async function library() {
  return createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10, mapChunkTokens: 4_000 } });
}

describe("DocumentMeta.hasTable at ingest", () => {
  it("is isToolable(format, text): every CSV and workbook, a pipe table of 3 rows elsewhere, never a log or plain text", async () => {
    const files = await library();
    const csv = await files.ingest({ name: "orders.csv", bytes: utf8("Id,Amount\n1,2") });
    const xlsx = await files.ingest({ name: "budget.xlsx", bytes: await workbook('<row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c></row>') });
    const tableMd = await files.ingest({ name: "notes.md", bytes: utf8(`# Notes\n\n${pipeTable}\n`) });
    const shortMd = await files.ingest({ name: "short.md", bytes: utf8("# Notes\n\n| A | 1 |\n| B | 2 |\n") });
    const diary = await files.ingest({ name: "diary.md", bytes: utf8(prose(40)) });
    const log = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(50)) });
    const text = await files.ingest({ name: "notes.txt", bytes: utf8(pipeTable) });
    const contract = await files.ingest({ name: "contract.docx", bytes: await word(p("The tenant pays rent.") + p("The landlord fixes the roof.")) });
    expect([csv, xlsx, tableMd, shortMd, diary, log, text, contract].map((meta) => [meta.name, meta.hasTable])).toEqual([
      ["orders.csv", true],
      ["budget.xlsx", true],
      ["notes.md", true],
      ["short.md", false],
      ["diary.md", false],
      ["app.log", false],
      // Plain text is not a format aggregate_table reads, whatever its lines look like.
      ["notes.txt", false],
      ["contract.docx", false],
    ]);
    // Stored with the metadata.
    expect((await files.getMeta(diary.id))?.hasTable).toBe(false);
  });
});

describe("holdsTable", () => {
  const meta = (format: DocumentMeta["format"], hasTable?: boolean) => ({ format, ...(hasTable !== undefined ? { hasTable } : {}) }) as DocumentMeta;

  it("reads hasTable, and the format rule for a document stored before it", () => {
    expect(holdsTable(meta("markdown", false))).toBe(false);
    expect(holdsTable(meta("markdown", true))).toBe(true);
    expect(holdsTable(meta("markdown"))).toBe(true);
    expect(holdsTable(meta("docx"))).toBe(true);
    expect(holdsTable(meta("log"))).toBe(false);
    expect(holdsTable(meta("text"))).toBe(false);
    // A value that is not a boolean is not trusted: the format rule.
    expect(holdsTable({ format: "markdown", hasTable: "no" } as unknown as DocumentMeta)).toBe(true);
  });
});

describe("aggregate_table offered only with a table (u7)", () => {
  it("is not declared, and the guide has no line for it, when no searched file holds a table", async () => {
    const files = await library();
    const diary = await files.ingest({ name: "diary.md", bytes: utf8(prose(400)) });
    expect(names(files.tools([diary], { generate: notes }).declarations)).not.toContain("aggregate_table");
    expect(documentToolsInstruction([diary])).not.toContain("aggregate_table");
    // With u7 off, as in 0.99.15: by format.
    expect(names(files.tools([diary], { generate: notes, [UNITS]: U7_OFF } as ToolOptions).declarations)).toContain("aggregate_table");
    expect(documentToolsInstruction([diary], [], true, U7_OFF)).toContain("use aggregate_table");
  });

  it("is declared in a question that mixes a table with files without one", async () => {
    const files = await library();
    const diary = await files.ingest({ name: "diary.md", bytes: utf8(prose(400)) });
    const log = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(400)) });
    const orders = await files.ingest({ name: "orders.csv", bytes: utf8(["Id,Amount", ...Array.from({ length: 300 }, (_, index) => `${index},${index}`)].join("\n")) });
    expect(names(files.tools([diary, log, orders], { generate: notes }).declarations)).toContain("aggregate_table");
    expect(documentToolsInstruction([diary, log, orders])).toContain("use aggregate_table");
    expect(questionTools({ searchable: [diary, orders] }, true)).toContain("aggregate_table");
    expect(questionTools({ searchable: [diary] }, true)).not.toContain("aggregate_table");
    expect(questionTools({ searchable: [diary] }, true, U7_OFF)).toContain("aggregate_table");
  });

  it("keeps the format rule for a document stored without the field", async () => {
    const files = await library();
    const diary = await files.ingest({ name: "diary.md", bytes: utf8(prose(400)) });
    const { hasTable: _dropped, ...old } = diary;
    expect(names(files.tools([old as DocumentMeta], { generate: notes }).declarations)).toContain("aggregate_table");
    expect(documentToolsInstruction([old as DocumentMeta])).toContain("use aggregate_table");
  });

  it("still answers a call that was not declared with the no-table answer", async () => {
    const files = await library();
    const diary = await files.ingest({ name: "diary.md", bytes: utf8(prose(400)) });
    const model = fakeModel([
      calls([{ name: "aggregate_table", args: { document_id: diary.id, metrics: ["count"] } }]),
      says("No table."),
    ]);
    const result = await askWithFiles({ files, model, documentIds: [diary.id], messages: [{ role: "user", text: "How many rows?" }] } as AskOptions);
    expect(names(model.requests[0]!.tools ?? [])).not.toContain("aggregate_table");
    expect(model.requests[0]!.system).not.toContain("aggregate_table");
    const answer = JSON.stringify(result.toolTurns);
    expect(answer).toContain("This file has no table to aggregate");
  });
});
