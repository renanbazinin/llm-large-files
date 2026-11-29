// A Markdown file with a "## Sheet 1:" heading, in a chat with stored rounds. A stored result is
// taken for a workbook's of 0.99.15 by what it holds, never by its file's name: a numbered line
// written as a workbook's ("3| ## Sheet 1: Inputs"). So a numbered read or search of this file that
// shows such a line is sent as a stand-in in the next question, and the model reads it again: one
// more tool call, and no line shown without its number. Its overview says its format, and its reads
// without such a line hold nothing of a workbook: both are sent as they were stored.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type ChatMessage } from "llm-large-files";
import { laterResult } from "../src/model.js";
import { calls, fakeModel, says } from "./fake-model.js";

const LATER_NOTE = "This result was shown to you in an earlier question, in a form that is no longer sent. Call the tool again if you need it.";

async function guide() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 200 } });
  const lines = ["# Planning workbook guide", "", "## Sheet 1: Inputs", "Fill in the budget on this sheet.", "Totals go below.", "", "## Sheet 2: Results"];
  for (let i = 0; i < 200; i++) lines.push(`Paragraph ${i} about planning the yearly budget in some detail.`);
  const doc = await files.ingest({ id: "guide", name: "guide.md", mimeType: "text/markdown", bytes: new TextEncoder().encode(lines.join("\n")) });
  return { files, doc };
}

describe("a markdown file with a '## Sheet 1:' heading", () => {
  it("its overview is sent again as it was stored: it says its format", async () => {
    const { files, doc } = await guide();
    const overview = await files.tools([doc]).execute("get_document_overview", { document_id: doc.id });
    expect(overview.format).toBe("markdown");
    expect(String(overview.first_lines)).toContain("3| ## Sheet 1: Inputs");
    expect(overview.outline).toEqual(expect.arrayContaining(["L3   Sheet 1: Inputs"]));
    expect(laterResult(overview, { name: "get_document_overview", args: {} })).toBe(overview);
  });

  it("a read of it with no line written as a workbook's is sent again as it was stored", async () => {
    const { files, doc } = await guide();
    const read = await files.tools([doc]).execute("read_document", { document_id: doc.id, start_line: 4, end_line: 5 });
    expect(read.text).toBe("4| Fill in the budget on this sheet.\n5| Totals go below.");
    expect(laterResult(read, { name: "read_document", args: {} })).toBe(read);
  });

  it("a numbered read or search that shows the heading is sent as a stand-in, whatever the file's name", () => {
    for (const document of ["guide.md", "report.docx", "data.csv", "page.HTML", "Budget Q3", "plan.v2", "sales.xlsx"]) {
      const stored = { document, lines: "1-2", text: "1| ## Sheet 1: Inputs\n2| Row 1: | a |" };
      expect(laterResult(stored, { name: "read_document", args: {} })).toEqual({ document, dropped: true, lines: "1-2", note: LATER_NOTE });
    }
    const search = { document: "guide.md", matches: [{ line: 4, text: "Fill in the budget on this sheet.", before: ["3| ## Sheet 1: Inputs"], after: ["5| Totals go below."] }] };
    expect(laterResult(search, { name: "search_document", args: {} })).toEqual({ document: "guide.md", dropped: true, note: LATER_NOTE });
  });

  it("end to end: the next question gets a stand-in for the read that showed the heading, and the model reads it again with its numbers", async () => {
    const { files, doc } = await guide();
    const ids = [doc.id];
    const m1 = fakeModel([calls([{ id: "c1", name: "read_document", args: { document_id: doc.id, start_line: 1, end_line: 7 } }]), says("It has an Inputs sheet (L3).")]);
    const first = await askWithFiles({ files, model: m1, documentIds: ids, messages: [{ role: "user", text: "What is in it?" }] });
    expect(JSON.stringify(first.toolTurns)).toContain("4| Fill in the budget");
    const messages: ChatMessage[] = [{ role: "user", text: "What is in it?" }, ...first.toolTurns, { role: "assistant", text: first.modelText }, { role: "user", text: "And the totals?" }];
    const m2 = fakeModel([calls([{ id: "d1", name: "read_document", args: { document_id: doc.id, start_line: 3, end_line: 5 } }]), says("Below the budget (L5).")]);
    const second = await askWithFiles({ files, model: m2, documentIds: ids, messages });
    const tools = m2.requests[0]!.messages.find((m) => (m as { role: string }).role === "tools") as { answers: Array<{ result: Record<string, unknown> }> };
    expect(tools.answers[0]!.result).toMatchObject({ document: "guide.md", dropped: true, lines: "1-7", note: LATER_NOTE });
    // Read again, the lines have their numbers, as every read of this file has.
    expect(JSON.stringify(m2.requests[1]!.messages)).toContain("5| Totals go below.");
    expect(second.modelText).toBe("Below the budget (L5).");
  });
});
