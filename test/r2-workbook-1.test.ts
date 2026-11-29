// Review R2-workbook-1 of 0.99.16: OLD-ROUNDS took a stored result of a file whose name has a
// non-workbook extension ("guide.md") as a workbook's when its text held a "## Sheet 1:" line, and
// took "N|" off it. The name's extension, when it names a format, wins (as at ingest).
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type ChatMessage } from "llm-large-files";
import { laterResult } from "../src/model.js";
import { calls, fakeModel, says } from "./fake-model.js";

describe("R2-workbook-1: a markdown file with a '## Sheet 1:' heading is not a workbook", () => {
  it("laterResult leaves a stored read of guide.md as it is", () => {
    const stored = { document: "guide.md", lines: "1-3", text: "1| # Guide\n2| \n3| ## Sheet 1: Inputs" };
    expect(laterResult(stored, { name: "read_document", args: {} })).toBe(stored);
  });
  it("laterResult leaves a stored overview of guide.md as it is", () => {
    const stored = { document: "guide.md", total_lines: 40, outline: ["L1 Guide", "L3 Sheet 1: Inputs"], first_lines: "1| # Guide\n2| \n3| ## Sheet 1: Inputs" };
    expect(laterResult(stored, { name: "document_overview", args: {} })).toBe(stored);
  });
  it("laterResult leaves a stored exact search of guide.md as it is", () => {
    const stored = { document: "guide.md", matches: [{ line: 4, text: "Fill in the budget on this sheet.", before: ["3| ## Sheet 1: Inputs"], after: ["5| Totals go below."] }] };
    expect(laterResult(stored, { name: "search_document", args: {} })).toBe(stored);
  });
  it("laterResult leaves stored reads of report.docx and data.csv as they are", () => {
    // Not "notes.txt": ".txt" names no format at ingest, the MIME type decides (review R3-workbook-1).
    for (const document of ["report.docx", "data.csv", "page.HTML"]) {
      const stored = { document, lines: "1-2", text: "1| ## Sheet 1: Inputs\n2| Row 1: | a |" };
      expect(laterResult(stored, { name: "read_document", args: {} })).toBe(stored);
    }
  });
  it("control: a name with no format extension ('Budget Q3', 'plan.v2') is still told by its text", () => {
    for (const document of ["Budget Q3", "plan.v2"]) {
      const stored = { document, lines: "1-2", text: "1| ## Sheet 1: Inputs\n2| Row 1: | a |" };
      expect((laterResult(stored, { name: "read_document", args: {} }) as { text: string }).text).toBe("## Sheet 1: Inputs\nRow 1: | a |");
    }
  });
  it("end to end: the Q2 request still shows the Q1 read of guide.md with its line numbers", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 200 } });
    const lines = ["# Planning workbook guide", "", "## Sheet 1: Inputs", "Fill in the budget on this sheet.", "Totals go below.", "", "## Sheet 2: Results"];
    for (let i = 0; i < 200; i++) lines.push(`Paragraph ${i} about planning the yearly budget in some detail.`);
    const doc = await files.ingest({ id: "guide", name: "guide.md", mimeType: "text/markdown", bytes: new TextEncoder().encode(lines.join("\n")) });
    const ids = [doc.id];
    const m1 = fakeModel([calls([{ id: "c1", name: "read_document", args: { document_id: doc.id, start_line: 1, end_line: 7 } }]), says("It has an Inputs sheet (L3).")]);
    const first = await askWithFiles({ files, model: m1, documentIds: ids, messages: [{ role: "user", text: "What is in it?" }] });
    expect(JSON.stringify(first.toolTurns)).toContain("4| Fill in the budget");
    const messages: ChatMessage[] = [{ role: "user", text: "What is in it?" }, ...first.toolTurns, { role: "assistant", text: first.modelText }, { role: "user", text: "And the totals?" }];
    const m2 = fakeModel([says("Below the budget.")]);
    await askWithFiles({ files, model: m2, documentIds: ids, messages });
    const tools = m2.requests[0]!.messages.find((m) => (m as { role: string }).role === "tools") as { answers: Array<{ result: { text?: string } }> };
    const storedText = tools.answers[0]!.result.text!;
    expect(JSON.stringify(m2.requests[0]!.messages[0])).toContain("4| Fill in the budget");
    expect(storedText).toContain("Fill in the budget on this sheet.");
    expect(storedText).toContain("4| Fill in the budget");
  });
});
