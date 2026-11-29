// 0.99.17 review G2: a document found missing at planning must not take one of history.wholeReads'
// places (E1/E11): the same whole reads go whether the removed file is unlisted or listed but gone.
import { describe, expect, it } from "vitest";
import { askWithFiles, boundHistory, createLargeFiles, MemoryDocumentStore, pruneToolTurns, type ChatMessage, type ToolTurn } from "llm-large-files";
import { fakeModel, says, serviceLog, utf8 } from "./fake-model.js";

const SALARY = "Dana: 31,000 ILS a month.";
const whole = (id: string, doc: string, name: string, task: string, extra = ""): ToolTurn["calls"][number] => ({ id, name: "analyze_whole_document", args: { document_id: doc, task }, result: { document: name, answer: `${task}: ${extra}${"the errors cluster around worker-3. ".repeat(400)}`, parts_read: 3, tool_turns_left: 10 } });
const read = (id: string, doc: string, name: string, from: number, to: number, text: string): ToolTurn["calls"][number] => ({ id, name: "read_document", args: { document_id: doc, start_line: from, end_line: to }, result: { document: name, lines: `${from}-${to}`, total_lines: 5_000, text, tool_turns_left: 10 } });
const turn = (...list: ToolTurn["calls"]): ToolTurn => ({ role: "tools", version: 1, calls: list });
const chat = (): ChatMessage[] => [
  { role: "user", text: "Q1" }, turn(whole("a1", "log-1", "app.log", "TIMELINE-ONE")), { role: "assistant", text: "A1" },
  { role: "user", text: "Q2" }, turn(whole("b1", "log-1", "app.log", "TIMELINE-TWO")), { role: "assistant", text: "A2" },
  { role: "user", text: "Q3" }, turn(whole("c1", "salary-1", "salary.txt", "SALARY-WHOLE", SALARY)), { role: "assistant", text: "A3", usedDocumentIds: ["salary-1"] },
  { role: "user", text: "Q4" }, turn(read("d1", "log-1", "app.log", 1, 3, "1| a\n2| b\n3| c")), { role: "assistant", text: "A4" },
  { role: "user", text: "Q5" }, turn(read("e1", "log-1", "app.log", 10, 12, "10| a\n11| b\n12| c")), { role: "assistant", text: "A5" },
  { role: "user", text: "Q6" },
];
async function lib() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000 } });
  await files.ingest({ id: "log-1", name: "app.log", bytes: utf8(serviceLog(5_000)) });
  await files.ingest({ id: "salary-1", name: "salary.txt", bytes: utf8(`${SALARY}\n`.repeat(3_000)) });
  return files;
}
const history = { fullQuestions: 2, wholeReads: 2 };
const count = (s: string, needle: string) => s.split(needle).length - 1;

describe("a document missing at planning and history.wholeReads (G2)", () => {
  it("sends the same whole reads whether the removed file is unlisted or listed-but-missing", { timeout: 60_000 }, async () => {
    const f1 = await lib();
    const m1 = fakeModel([says("ok")]);
    await askWithFiles({ files: f1, model: m1, documentIds: ["log-1"], messages: chat(), history });
    const unlisted = JSON.stringify(m1.requests[0]!.messages);

    const f2 = await lib();
    await f2.delete("salary-1");
    const m2 = fakeModel([says("ok")]);
    const r2 = await askWithFiles({ files: f2, model: m2, documentIds: ["log-1", "salary-1"], onMissingDocuments: "drop", messages: chat(), history });
    expect(r2.missing).toEqual(["salary-1"]);
    const missing = JSON.stringify(m2.requests[0]!.messages);

    const stored = chat().slice(0, -1);
    const exporter = JSON.stringify(boundHistory(stored.map((m) => (m.role === "tools" ? pruneToolTurns([m as ToolTurn], ["log-1"])[0]! : m)), history));
    expect(missing).not.toContain("31,000");
    expect(count(unlisted, "worker-3")).toBeGreaterThanOrEqual(800);
    expect(count(exporter, "worker-3")).toBeGreaterThanOrEqual(800);
    expect(missing).toContain("TIMELINE-ONE");
    expect(count(missing, "worker-3")).toBe(count(unlisted, "worker-3"));
  });
});
