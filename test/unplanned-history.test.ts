// LOOP-4 inside askWithFiles (0.99.17, E10 and E11, unit u11): every stored call on a document the
// question does not plan goes as the "removed" stand-in, and, under "forget", every assistant turn
// whose usedDocumentIds name such a document goes as E9's stand-in. Documents left out of
// documentIds are swapped right after toMessages, before the rounds are measured for planning;
// documents found missing at planning are swapped after it. Errors stay. `history.unplanned`:
// "forget" (default), "keep", "send" (0.99.16). AskResult.usedDocumentIds: the documents of the
// evidence (files sent whole included) and of the sources.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskOptions, type ChatMessage, type LargeFiles, type PrepareOptions } from "llm-large-files";
import { calls, fakeModel, says, utf8 } from "llm-large-files/testing";
import { REMOVED_NOTE } from "../src/history.js";
import { laterResult } from "../src/model.js";
import { ALL_UNITS_ON, UNITS, UNITS_0_99_16, type Units } from "../src/units.js";

const SALARY = "Dana: 31,000 ILS a month.";
const MEMO = "The office opens at 9.";

async function chat() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1 } });
  const salary = await files.ingest({ id: "salary-1", name: "salary.txt", bytes: utf8(`${SALARY}\n`) });
  const memo = await files.ingest({ id: "memo-1", name: "memo.txt", bytes: utf8(`${MEMO}\n`) });
  const model = fakeModel([
    calls([
      { id: "c1", name: "read_document", args: { document_id: salary.id, start_line: 1 } },
      { id: "c2", name: "read_document", args: { document_id: memo.id, start_line: 1 } },
      { id: "c3", name: "read_document", args: { document_id: "salary-9", start_line: 1 } },
    ]),
    says("Dana earns 31,000 (salary.txt L1); the office opens at 9 (memo.txt L1)."),
  ]);
  const first = await askWithFiles({ files, model, documentIds: [salary.id, memo.id], messages: [{ role: "user", text: "Salary and hours?" }], citationMarkers: "remove" });
  const history = (used?: string[]): ChatMessage[] => [
    { role: "user", text: "Salary and hours?" },
    ...first.toolTurns,
    { role: "assistant", text: first.modelText, ...(used ? { usedDocumentIds: used } : {}) },
  ];
  return { files, salary, memo, first, history };
}

/** The first request of a follow-up asked with `options`. */
async function followUp(files: LargeFiles, messages: ChatMessage[], options: Partial<AskOptions> & { units?: Units } = {}) {
  const { units, ...rest } = options;
  const model = fakeModel([says("ok")]);
  const result = await askWithFiles({ files, model, messages: [...messages, { role: "user", text: "And now?" }], documentIds: [], ...rest, ...(units ? { [UNITS]: units } : {}) } as AskOptions);
  return { request: model.requests[0]!, sent: JSON.stringify(model.requests[0]!.messages), result };
}

describe("documents left out of documentIds (E11, step 1)", () => {
  it("sends their stored calls as the removed stand-in, keeps the others and the errors, and withholds the answers that used them", async () => {
    const { files, memo, first, history } = await chat();
    expect(first.usedDocumentIds).toEqual(["salary-1", "memo-1"]);
    const { request, sent } = await followUp(files, history(first.usedDocumentIds), { documentIds: [memo.id] });
    expect(sent).not.toContain(SALARY);
    expect(sent).not.toContain("31,000");
    expect(sent).toContain(MEMO);
    const round = request.messages[1] as { role: "tools"; answers: Array<{ call: { args: Record<string, unknown> }; result: Record<string, unknown> }> };
    expect(round.answers.map((answer) => answer.result)).toEqual([
      { document: "salary.txt", removed: true, note: REMOVED_NOTE },
      laterResult(first.toolTurns[0]!.calls[1]!.result, first.toolTurns[0]!.calls[1]!),
      laterResult(first.toolTurns[0]!.calls[2]!.result, first.toolTurns[0]!.calls[2]!),
    ]);
    expect(request.messages[2]).toEqual({ role: "assistant", parts: [{ text: '[This answer is not shown: it used a file that was removed ("salary.txt").]' }] });
  });

  it("\"keep\" sends the stand-ins and the answer; \"send\" sends what 0.99.16 sends, as u11 off does", async () => {
    const { files, memo, first, history } = await chat();
    const keep = await followUp(files, history(first.usedDocumentIds), { documentIds: [memo.id], history: { unplanned: "keep" } });
    expect(keep.sent).not.toContain(SALARY);
    expect(keep.sent).toContain("Dana earns 31,000");
    const send = await followUp(files, history(first.usedDocumentIds), { documentIds: [memo.id], history: { unplanned: "send" } });
    expect(send.sent).toContain(SALARY);
    const off = await followUp(files, history(first.usedDocumentIds), { documentIds: [memo.id], units: { ...ALL_UNITS_ON, u11: false } });
    const build = await followUp(files, history(), { documentIds: [memo.id], units: UNITS_0_99_16 });
    expect(off.sent).toBe(send.sent);
    expect(JSON.stringify(off.request)).toBe(JSON.stringify(build.request));
  });

  it("sizes the plan on the stand-ins: the rounds are measured after the swap", async () => {
    const { files, memo, first, history } = await chat();
    const seen: number[] = [];
    const measured: LargeFiles = { ...files, prepare: (ids: string[], used: { tokens: number; bytes: number }, options?: PrepareOptions) => { seen.push(used.bytes); return files.prepare(ids, used, options); } };
    // A stored round made large, so the stand-in makes a difference the plan sees.
    const big = history(first.usedDocumentIds).map((message) => (message.role === "tools" ? { ...message, calls: message.calls.map((call) => (call.args.document_id === "salary-1" ? { ...call, result: { ...call.result, text: `1| ${"x".repeat(20_000)}` } } : call)) } : message));
    // u9 off: with it (E3, since 0.99.17) every stored round is planned at its stand-in's size anyway.
    const noU9 = { ...ALL_UNITS_ON, u9: false };
    await followUp(measured, big, { documentIds: [memo.id], history: { unplanned: "send" }, units: noU9 });
    await followUp(measured, big, { documentIds: [memo.id], units: noU9 });
    expect(seen[1]!).toBeLessThan(seen[0]! - 15_000);
    // With u9 the large round is planned small in both.
    await followUp(measured, big, { documentIds: [memo.id], history: { unplanned: "send" } });
    expect(seen[2]!).toBeLessThan(seen[0]! - 15_000);
  });

  it("leaves an answer with no usedDocumentIds as it is (a record of an earlier version), and one whose files are planned", async () => {
    const { files, salary, memo, first, history } = await chat();
    const { sent } = await followUp(files, history(), { documentIds: [memo.id] });
    expect(sent).toContain("Dana earns 31,000");
    expect(sent).not.toContain(SALARY);
    const both = await followUp(files, history(first.usedDocumentIds), { documentIds: [salary.id, memo.id] });
    expect(both.sent).toContain("Dana earns 31,000");
    expect(both.sent).toContain(SALARY);
  });
});

describe("documents found missing at planning (E11, step 2)", () => {
  it("are swapped after planning, before the first request; the system still says a file is gone", async () => {
    const { files, salary, memo, first, history } = await chat();
    await files.delete(salary.id);
    const { request, sent, result } = await followUp(files, history(first.usedDocumentIds), { documentIds: [salary.id, memo.id], onMissingDocuments: "drop" });
    expect(result.missing).toEqual([salary.id]);
    expect(sent).not.toContain(SALARY);
    expect(sent).not.toContain("31,000");
    expect(sent).toContain(MEMO);
    expect(request.system).toMatch(/no longer available/);
    expect(request.messages[2]).toEqual({ role: "assistant", parts: [{ text: '[This answer is not shown: it used a file that was removed ("salary.txt").]' }] });
    // u11 off: as 0.99.16, the stored rounds go as they are.
    const off = await followUp(files, history(first.usedDocumentIds), { documentIds: [salary.id, memo.id], onMissingDocuments: "drop", units: { ...ALL_UNITS_ON, u11: false } });
    expect(off.sent).toContain(SALARY);
  });
});

describe("AskResult.usedDocumentIds (E10)", () => {
  it("holds the documents of the evidence, files sent whole included, and of the sources; IDs only", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 200 } });
    const small = await files.ingest({ id: "memo-1", name: "memo.txt", bytes: utf8(`${MEMO}\n`) });
    const large = await files.ingest({ id: "log-1", name: "app.log", bytes: utf8(Array.from({ length: 400 }, (_, i) => `2026-11-01 line ${i + 1} ok`).join("\n")) });
    const other = await files.ingest({ id: "other-1", name: "other.log", bytes: utf8(Array.from({ length: 400 }, (_, i) => `2026-11-01 other ${i + 1}`).join("\n")) });
    const model = fakeModel([calls([{ id: "c1", name: "read_document", args: { document_id: large.id, start_line: 5, end_line: 6 } }]), says("Line 5 is ok (app.log L5).")]);
    const result = await askWithFiles({ files, model, documentIds: [small.id, large.id, other.id], messages: [{ role: "user", text: "Line 5?" }], citationMarkers: "remove" });
    expect(result.usedDocumentIds).toEqual(["memo-1", "log-1"]);
    // Without sources (keep mode) the evidence alone.
    const kept = await askWithFiles({ files, model: fakeModel([says("Nothing read.")]), documentIds: [small.id, other.id], messages: [{ role: "user", text: "?" }] });
    expect(kept.usedDocumentIds).toEqual(["memo-1"]);
  });
});

describe("checks", () => {
  it("refuses a history.unplanned that is not a mode, and turn fields that are not arrays of IDs", async () => {
    const { files, history } = await chat();
    await expect(followUp(files, history(), { history: { unplanned: "drop" as "keep" } })).rejects.toThrow(/history\.unplanned must be "forget", "keep" or "send"/);
    await expect(followUp(files, [{ role: "user", text: "q", attachments: "memo-1" as unknown as string[] }, { role: "assistant", text: "a" }])).rejects.toThrow(/messages\[0\]\.attachments must be an array of document IDs/);
    await expect(followUp(files, [{ role: "user", text: "q" }, { role: "assistant", text: "a", usedDocumentIds: [7 as unknown as string] }])).rejects.toThrow(TypeError);
  });
});
