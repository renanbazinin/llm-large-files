// The audit record of an answer (0.99.18): `auditRecordOf`, the times on evidence
// (TRACE-EVIDENCE) and `AskResult.refusedReads`. The record says what was read, what was asked
// for and not shown, and what is cited, and holds no text of a document: the planted values of
// the file below must never be in it, whatever the question's options.
import { describe, expect, it } from "vitest";
import { askWithFiles, auditRecordOf, createLargeFiles, MemoryDocumentStore, partialResultOf, type AskEvent, type AskOptions, type AskResult, type ToolResultContext } from "llm-large-files";
import { sseMessageOf } from "llm-large-files/node";
import { calls, fakeModel, httpError, says, utf8, type Scripted } from "./fake-model.js";

/** Values no model below ever types: they can only come from the file. */
const PLANTED = ["QZSALARY31000", "QZDANA", "QZIBAN77"];
const LINES = ["# Salaries", ...Array.from({ length: 400 }, (_value, index) => (index === 95 ? `employee ${PLANTED[1]} salary ${PLANTED[0]} account ${PLANTED[2]}` : `employee E${index} salary ${1000 + index}`))];

async function library() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const big = await files.ingest({ id: "pay-1", name: "salaries.txt", bytes: utf8(LINES.join("\n")) });
  return { files, big };
}

const search = (id: string, query = "salary") => ({ id, name: "search_document", args: { document_id: "pay-1", query, mode: "exact", max_results: 2 } });
const read = (id: string, from: number, to: number) => ({ id, name: "read_document", args: { document_id: "pay-1", start_line: from, end_line: to } });

async function ask(script: Scripted[], more: Partial<AskOptions> = {}) {
  const { files } = await library();
  const events: AskEvent[] = [];
  const model = fakeModel(script);
  const before = Date.now();
  const outcome: { result?: AskResult; error?: unknown } = await askWithFiles({ files, model, documentIds: ["pay-1"], messages: [{ role: "user", text: "What does Dana earn?" }], questionId: "q-audit", retry: { retries: 0 }, ...more, onEvent: (event) => events.push(event) })
    .then((result) => ({ result }), (error: unknown) => ({ error }));
  return { ...outcome, events, model, before, after: Date.now() };
}

describe("times on evidence, and the reads that were refused", () => {
  it("every evidence entry says when the model was shown it, in the result and in its event", async () => {
    const { result, events, before, after } = await ask([calls([search("c1"), read("c2", 95, 99)]), says("See [[salaries.txt:L97]].")]);
    expect(result!.evidence).toHaveLength(2);
    for (const entry of result!.evidence) {
      expect(entry.time).toBeGreaterThanOrEqual(before);
      expect(entry.time).toBeLessThanOrEqual(after);
    }
    const ends = events.filter((event): event is Extract<AskEvent, { type: "tool.end" }> => event.type === "tool.end");
    expect(ends.map((end) => end.evidence)).toEqual(result!.evidence);
    expect("refusedReads" in result!).toBe(false);
  });

  it("a file sent whole has the time the question was planned", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const note = await files.ingest({ name: "note.txt", bytes: utf8("The meeting is on Tuesday.") });
    const before = Date.now();
    const result = await askWithFiles({ files, model: fakeModel([says("Tuesday.")]), documentIds: [note.id], messages: [{ role: "user", text: "When?" }] });
    expect(result.evidence).toEqual([{ tool: "inline", documentId: note.id, document: "note.txt", lines: [[1, 1]], whole: true, time: expect.any(Number) }]);
    expect(result.evidence[0]!.time).toBeGreaterThanOrEqual(before);
  });

  it("lists the calls that were refused, replaced, failed or not run, and none that showed what it asked", async () => {
    const hook = (context: ToolResultContext) => (context.call.id === "c2" ? { result: { document: "salaries.txt", lines: "95-99", total_lines: 401, text: "95| masked" } } : context.call.id === "c3" ? { reject: "Not for this user." } : undefined);
    const { result, events } = await ask([
      calls([search("c1"), read("c2", 95, 99), read("c3", 1, 5), read("c4", 9_000, 9_010), { id: "c5", name: "do_magic", args: {} }, search("c6", "employee")]),
      says("Done."),
    ], { onToolResult: hook, limits: { callsPerTurn: 5 } });
    expect(result!.refusedReads).toEqual([
      { tool: "read_document", documentId: "pay-1", document: "salaries.txt", callId: "call_2", outcome: "redacted", time: expect.any(Number) },
      { tool: "read_document", documentId: "pay-1", document: "salaries.txt", callId: "call_3", outcome: "refused", time: expect.any(Number) },
      { tool: "read_document", documentId: "pay-1", document: "salaries.txt", callId: "call_4", outcome: "error", time: expect.any(Number) },
      { tool: "do_magic", callId: "call_5", outcome: "refused", time: expect.any(Number) },
      { tool: "search_document", documentId: "pay-1", document: "salaries.txt", callId: "call_6", outcome: "not_run", time: expect.any(Number) },
    ]);
    // The same outcomes as the events tell, call by call.
    const outcomes = Object.fromEntries(events.flatMap((event) => (event.type === "tool.end" ? [[event.callId, event.outcome]] : [])));
    for (const refused of result!.refusedReads!) expect(outcomes[refused.callId]).toBe(refused.outcome);
    // What was shown: the search, and the replacement of the read the hook replaced.
    expect(result!.evidence.map((entry) => entry.callId)).toEqual(["call_1", "call_2"]);
    // In the events of the server, never in what a browser gets.
    const finish = events.at(-1) as Extract<AskEvent, { type: "run.finish" }>;
    expect(finish.result.refusedReads).toEqual(result!.refusedReads);
    expect(JSON.stringify(sseMessageOf(finish))).not.toContain("refusedReads");
  });
});

describe("auditRecordOf", () => {
  it("says who was asked, what was read and refused, what is cited and what it cost", async () => {
    const hook = (context: ToolResultContext) => (context.call.id === "c3" ? { reject: "Not for this user." } : undefined);
    const { result } = await ask([calls([search("c1"), read("c2", 95, 99), read("c3", 1, 5)]), says(`Dana earns it [[salaries.txt:L97]].`)], { onToolResult: hook, citationMarkers: "remove" });
    const record = auditRecordOf(result!);
    expect(record).toEqual({
      questionId: "q-audit",
      models: ["fake-model"],
      answered: true,
      read: [
        { tool: "search_document", documentId: "pay-1", document: "salaries.txt", lines: expect.any(Array), query: "salary", mode: "exact", totalMatchingLines: 400, callId: "call_1", time: expect.any(Number) },
        { tool: "read_document", documentId: "pay-1", document: "salaries.txt", lines: [[95, 99]], callId: "call_2", time: expect.any(Number) },
      ],
      refused: [{ tool: "read_document", documentId: "pay-1", document: "salaries.txt", callId: "call_3", outcome: "refused", time: expect.any(Number) }],
      sources: [expect.objectContaining({ documentId: "pay-1", name: "salaries.txt", from: 97, to: 97, seen: "shown", shown: true })],
      citations: expect.objectContaining({ checked: 1, supported: 1 }),
      usedDocumentIds: ["pay-1"],
      turns: 2,
      usage: expect.objectContaining({ requests: 2, byModel: { "fake-model": expect.objectContaining({ requests: 2 }) } }),
    });
    // The source's quote is the cited line itself: it is in the result, and not in the record.
    expect(result!.sources![0]!.quote).toContain(PLANTED[0]);
    expect("quote" in record.sources[0]!).toBe(false);
    // A copy, and plain JSON.
    record.read.length = 0;
    expect(result!.evidence).toHaveLength(2);
    expect(JSON.parse(JSON.stringify(auditRecordOf(result!)))).toEqual(auditRecordOf(result!));
  });

  it("holds no text of a document and no text of the answer, whatever the question's options", async () => {
    const script = (): Scripted[] => [calls([search("c1", "QZ"), read("c2", 95, 99)], { text: `A remark about ${PLANTED[1]}.` }), says(`Dana (${PLANTED[1]}) earns ${PLANTED[0]} [[salaries.txt:L97]].`)];
    for (const more of [{}, { eventResults: true }, { citationMarkers: "remove" as const }, { citationMarkers: "remove" as const, eventResults: true, remarks: "hide" as const }]) {
      const { result, events } = await ask(script(), more);
      // The result itself holds them: the answer, the tool rounds, the quotes.
      expect(JSON.stringify(result)).toContain(PLANTED[0]);
      const finish = events.at(-1) as Extract<AskEvent, { type: "run.finish" }>;
      for (const record of [auditRecordOf(result!), auditRecordOf(finish.result as unknown as AskResult)]) {
        const written = JSON.stringify(record);
        for (const value of PLANTED) expect(written, JSON.stringify(more)).not.toContain(value);
        for (const key of ["text", "modelText", "steps", "toolTurns", "plan", "remarks", "quote", "lineTalk"]) expect(record).not.toHaveProperty(key);
      }
      expect(auditRecordOf(finish.result as unknown as AskResult)).toEqual(auditRecordOf(result!));
    }
  });

  it("reads what a question found before it failed, and a result with nothing in it", async () => {
    const failed = await ask([calls([search("c1"), read("c2", 9_000, 9_001)]), httpError(500)]);
    const partial = partialResultOf(failed.error)!;
    expect(auditRecordOf(partial)).toMatchObject({
      questionId: "q-audit", answered: false,
      read: [expect.objectContaining({ tool: "search_document", callId: "call_1" })],
      refused: [expect.objectContaining({ tool: "read_document", outcome: "error", callId: "call_2" })],
      sources: [],
    });
    const error = failed.events.at(-1) as Extract<AskEvent, { type: "run.error" }>;
    expect(error.partial!.refusedReads).toHaveLength(1);

    const direct = await ask([says("I cannot tell.")]);
    expect(auditRecordOf(direct.result!)).toMatchObject({ answered: true, read: [], refused: [], sources: [], models: ["fake-model"] });
  });
});
