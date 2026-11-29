// R3-workbook-1: a workbook ingested as "export.txt" with the xlsx MIME type is an xlsx (".txt" is not in
// EXTENSION_FORMATS, so the MIME type decides), but OLD-ROUNDS takes ".txt" as "no workbook" and keeps "N|".
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskOptions, type ChatMessage } from "llm-large-files";
import { laterResult } from "../src/model.js";
import { ALL_UNITS_OFF, UNITS } from "../src/units.js";
import { calls, fakeModel, says } from "./fake-model.js";
import { book } from "./workbook-fixtures.js";
import { mixed } from "./workbook-scan.js";

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

describe("R3-workbook-1: a workbook named export.txt", () => {
  it("ingests as xlsx", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const doc = await files.ingest({ id: "e", name: "export.txt", mimeType: XLSX_MIME, bytes: await book([{ name: "S", rows: [[1, ["head"]], [2, ["x"]]] }]) });
    expect(doc.format).toBe("xlsx");
  });
  it("laterResult re-presents its stored numbered read without N|", () => {
    const stored = { document: "export.txt", lines: "1-3", text: "1| ## Sheet 1: S\n2| Row 1: | head |\n3| Row 2: | x |" };
    expect((laterResult(stored, { name: "read_document", args: {} }) as { text: string }).text).toBe("## Sheet 1: S\nRow 1: | head |\nRow 2: | x |");
  });
  it("end to end: no request mixes N| and rows for export.txt", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 400 } });
    const doc = await files.ingest({ id: "sales", name: "export.txt", mimeType: XLSX_MIME, bytes: await book([{ name: "Sales", rows: Array.from({ length: 120 }, (_, i): [number, Array<string | number>] => [i + 1, i === 0 ? ["Region", "Amount"] : [`Region ${i}`, i * 10]]) }]) });
    expect(doc.format).toBe("xlsx");
    const ids = [doc.id];
    const m1 = fakeModel([calls([{ id: "c1", name: "read_document", args: { document_id: doc.id, start_line: 1, end_line: 20 } }]), says("Done (L3).")]);
    const first = await askWithFiles({ files, model: m1, documentIds: ids, messages: [{ role: "user", text: "Rows?" }], [UNITS]: ALL_UNITS_OFF } as AskOptions);
    const messages: ChatMessage[] = [{ role: "user", text: "Rows?" }, ...first.toolTurns, { role: "assistant", text: first.modelText }, { role: "user", text: "And later rows?" }];
    const m2 = fakeModel([calls([{ id: "d1", name: "read_document", args: { document_id: doc.id, sheet: "Sales", start_row: 41, end_row: 42 } }]), says("Region 41.")]);
    await askWithFiles({ files, model: m2, documentIds: ids, messages });
    expect(m2.requests.map((request) => mixed(request))).toEqual([false, false]);
  });
});
