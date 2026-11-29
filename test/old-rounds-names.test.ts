// OLD-ROUNDS (decision 62) for a workbook whose file name has no workbook extension (review F12 of
// 0.99.16): its format comes from its MIME type or its bytes, and a stored result of it is known as a
// workbook's by its numbered workbook lines. No request holds its lines both with and without "N|".
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskOptions, type ChatMessage } from "llm-large-files";
import { laterResult } from "../src/model.js";
import { ALL_UNITS_OFF, UNITS } from "../src/units.js";
import { rePresentStoredResult } from "../src/workbook-view.js";
import { calls, fakeModel, says } from "./fake-model.js";
import { book } from "./workbook-fixtures.js";
import { mixed, workbookForms } from "./workbook-scan.js";

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

describe("a workbook named without an extension, stored on 0.99.15, asked on 0.99.16", () => {
  it("control: named sales.xlsx, no request is mixed", async () => {
    expect(await run("sales.xlsx")).toEqual([false, false]);
  });
  it("named 'sales' with the xlsx MIME type, no request is mixed", async () => {
    expect(await run("sales")).toEqual([false, false]);
  });
  it("named 'Budget Q3', no request is mixed", async () => {
    expect(await run("Budget Q3")).toEqual([false, false]);
  });
  it("laterResult re-presents a stored read of a document named 'sales'", () => {
    const stored = { document: "sales", lines: "1-3", text: "1| ## Sheet 1: Sales\n2| Columns: | A | B |\n3| Row 1: | Region | Amount |" };
    const shown = laterResult(stored, { name: "read_document", args: {} });
    expect(workbookForms(shown).numbered).toBe(0);
    expect((shown as { text: string }).text).toBe("## Sheet 1: Sales\nColumns: | A | B |\nRow 1: | Region | Amount |");
  });
  it("a stored read of a text file named without an extension, with no workbook line, is left as it is", () => {
    const stored = { document: "notes", lines: "1-2", text: "1| Row two of the plan\n2| done" };
    expect(rePresentStoredResult(stored, { name: "read_document" })).toBe(stored);
  });
});

async function run(name: string): Promise<boolean[]> {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 400 } });
  const doc = await files.ingest({ id: "sales", name, mimeType: XLSX_MIME, bytes: await book([{ name: "Sales", rows: Array.from({ length: 120 }, (_, i): [number, Array<string | number>] => [i + 1, i === 0 ? ["Region", "Amount"] : [`Region ${i}`, i * 10]]) }]) });
  expect(doc.format).toBe("xlsx");
  const ids = [doc.id];
  const m1 = fakeModel([calls([{ id: "c1", name: "read_document", args: { document_id: doc.id, start_line: 1, end_line: 20 } }]), says("Done (L3).")]);
  const first = await askWithFiles({ files, model: m1, documentIds: ids, messages: [{ role: "user", text: "Rows?" }], [UNITS]: ALL_UNITS_OFF } as AskOptions);
  const messages: ChatMessage[] = [{ role: "user", text: "Rows?" }, ...first.toolTurns, { role: "assistant", text: first.modelText }, { role: "user", text: "And later rows?" }];
  const m2 = fakeModel([calls([{ id: "d1", name: "read_document", args: { document_id: doc.id, sheet: "Sales", start_row: 41, end_row: 42 } }]), says("Region 41.")]);
  await askWithFiles({ files, model: m2, documentIds: ids, messages });
  return m2.requests.map((request) => mixed(request));
}
