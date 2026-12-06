// S3 (0.10.0): the line citations of an answer, checked against what the tools showed
// (`checkCitations`, `AskResult.citations`). An answer cites with marks ("[[app.log:L97]]"), and
// nothing written in prose is read.
import { describe, expect, it } from "vitest";
import { askWithFiles, checkCitations, createLargeFiles, MemoryDocumentStore, type Evidence } from "llm-large-files";
import { calls, fakeModel, says, serviceLog, utf8 } from "./fake-model.js";

const read = (documentId: string, document: string, lines: Array<[number, number]>): Evidence => ({ tool: "read_document", documentId, document, lines });
/** What `checkCitations` counts, without the list of citations (`cited`, 0.99.12), which test/hidden-citations.test.ts checks. */
const counts = (...args: Parameters<typeof checkCitations>) => {
  const { cited: _cited, ...rest } = checkCitations(...args);
  return rest;
};

describe("checkCitations", () => {
  const names = { "doc_log": "app.log", "doc_db": "db.log" };
  const evidence = [read("doc_log", "app.log", [[90, 120]]), read("doc_db", "db.log", [[1, 40]])];

  it("tells citations of lines that were shown from those that were not", () => {
    const text = "The first error is at [[app.log:L97]], and the database failed at [[db.log:L12]]. The retry is at [[app.log:L400]].";
    expect(counts(text, evidence, names)).toEqual({ checked: 3, supported: 2, unchecked: 0, unsupported: [{ document: "app.log", line: 400 }] });
  });

  it("reads ranges, and lists in one mark", () => {
    const text = "See [[app.log:L95-110, L118]] and [[db.log:L39-41]]; also [[app.log:L100]] and [[app.log:L97–L99]].";
    expect(counts(text, evidence, names)).toEqual({ checked: 5, supported: 4, unchecked: 0, unsupported: [{ document: "db.log", line: 41 }] });
  });

  it("counts a citation with no file name as unchecked when there are several files, and as the file's when there is one", () => {
    expect(counts("It failed [[L97]].", evidence, names)).toEqual({ checked: 0, supported: 0, unchecked: 1, unsupported: [] });
    expect(counts("It failed [[L97]], then [[L500]].", [evidence[0]!], { "doc_log": "app.log" })).toEqual({ checked: 2, supported: 1, unchecked: 0, unsupported: [{ document: "app.log", line: 500 }] });
    // A bare "L2" outside a mark is no citation.
    expect(counts("The L2 cache was full.", [evidence[0]!], { "doc_log": "app.log" })).toEqual({ checked: 0, supported: 0, unchecked: 0, unsupported: [] });
  });

  it("matches two files of one name by either", () => {
    const twins = { "doc_a": "report.docx", "doc_b": "report.docx" };
    const shown = [read("doc_a", "report.docx", [[1, 10]]), read("doc_b", "report.docx", [[50, 60]])];
    expect(counts("[[report.docx:L5]] and [[report.docx:L55]] and [[report.docx:L30]]", shown, twins)).toEqual({ checked: 3, supported: 2, unchecked: 0, unsupported: [{ document: "report.docx", line: 30 }] });
  });

  it("counts a file read or sent whole as shown, every line of it, and no line past its end", () => {
    const whole: Evidence[] = [{ tool: "inline", documentId: "doc_log", document: "app.log", whole: true }];
    expect(counts("[[app.log:L4000]]", whole, { "doc_log": "app.log" })).toEqual({ checked: 1, supported: 1, unchecked: 0, unsupported: [] });
    // With its lines, as P1's evidence of a file sent whole has them: a line the file does not have is not supported.
    const counted: Evidence[] = [{ tool: "inline", documentId: "doc_n", document: "notes.md", lines: [[1, 3]], whole: true }];
    expect(counts("[[notes.md:L3]] and [[notes.md:L4000]]", counted, { "doc_n": "notes.md" })).toEqual({ checked: 2, supported: 1, unchecked: 0, unsupported: [{ document: "notes.md", line: 4000 }] });
  });

  it("reads a mark with marks of direction in it, and \"L 97\" or \"l97\"", () => {
    const shown = [read("doc_log", "app.log", [[90, 120]])];
    expect(counts("[[app.log:L 97]] [[app.log:l98]] [[‎app.log‎:L99]]", shown, { "doc_log": "app.log" })).toEqual({ checked: 3, supported: 3, unchecked: 0, unsupported: [] });
  });

  it("counts a row of a workbook as unchecked, and its L citations as lines", () => {
    const sheet = { "doc_x": "sales.xlsx" };
    const shown = [read("doc_x", "sales.xlsx", [[1, 30]])];
    const formats = { "doc_x": "xlsx" as const };
    expect(counts("The total is in [[sales.xlsx:Sales:Row 12]], and in [[sales.xlsx:L12]].", shown, sheet, formats)).toEqual({ checked: 1, supported: 1, unchecked: 1, unsupported: [] });
    // Of a CSV, a row is a line.
    expect(counts("[[sales.csv:Row 12]]", [read("doc_s", "sales.csv", [[1, 30]])], { "doc_s": "sales.csv" }, { "doc_s": "csv" })).toMatchObject({ checked: 1, supported: 1 });
  });

  it("finds nothing in a text without citations, and takes the names of evidence it was not given", () => {
    expect(counts("There are 51 errors.", evidence, names)).toEqual({ checked: 0, supported: 0, unchecked: 0, unsupported: [] });
    expect(counts("", evidence, names)).toEqual({ checked: 0, supported: 0, unchecked: 0, unsupported: [] });
    expect(counts("[[app.log:L97]] [[db.log:L3]]", evidence, {})).toMatchObject({ checked: 2, supported: 2 });
    // A part of a file name is no citation.
    expect(counts("[[report-L3.docx:L5]]", [read("doc_r", "report-L3.docx", [[1, 9]])], { "doc_r": "report-L3.docx" })).toEqual({ checked: 1, supported: 1, unchecked: 0, unsupported: [] });
  });
});

describe("AskResult.citations", () => {
  it("checks the answer's citations against the evidence of the question, a file sent whole as shown", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000 } });
    const log = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(5_000)) });
    const note = await files.ingest({ name: "notes.md", bytes: utf8("# Notes\n\nThe nightly import runs at 02:00 UTC.\n") });
    const model = fakeModel([
      calls([{ id: "r", name: "read_document", args: { document_id: log.id, start_line: 90, end_line: 100 } }]),
      says("The first error is at [[app.log:L97]], the import at [[notes.md:L3]], and another at [[app.log:L194]]."),
    ]);
    const result = await askWithFiles({ files, model, documentIds: [log.id, note.id], messages: [{ role: "user", text: "When did it fail?" }] });
    expect(result.citations).toEqual({ checked: 3, supported: 2, unchecked: 0, unsupported: [{ document: "app.log", line: 194 }], cited: [
      { document: "app.log", documentId: log.id, from: 97, to: 97, form: "line", status: "supported" },
      { document: "notes.md", documentId: note.id, from: 3, to: 3, form: "line", status: "supported" },
      { document: "app.log", documentId: log.id, from: 194, to: 194, form: "line", status: "unsupported" },
    ] });
    // The run's end carries it too.
    const events: unknown[] = [];
    await askWithFiles({ files, model: fakeModel([says("Nothing cited.")]), documentIds: [note.id], messages: [{ role: "user", text: "?" }], onEvent: (event) => events.push(event) });
    expect(events.at(-1)).toMatchObject({ type: "run.finish", result: { citations: { checked: 0, supported: 0, unchecked: 0, unsupported: [] } } });
  });

  it("does not support a line past the end of a file sent whole or read whole", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000, mapChunkTokens: 8_000 } });
    const log = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(1_500)) });
    const note = await files.ingest({ name: "notes.md", bytes: utf8("# Notes\n\nThe nightly import runs at 02:00 UTC.\n") });
    const model = fakeModel([
      calls([{ id: "a", name: "analyze_whole_document", args: { document_id: log.id, task: "errors" } }]),
      says(`The import [[notes.md:L3]], not [[notes.md:L${note.lines + 40}]]; errors at [[app.log:L97]] and [[app.log:L${log.lines + 1}]].`),
    ], { generateText: async () => "Notes [[L97]]." });
    const result = await askWithFiles({ files, model, documentIds: [log.id, note.id], messages: [{ role: "user", text: "When?" }] });
    // The file sent whole first, with every line (since 0.10.0), then the whole-file read.
    expect(result.evidence).toEqual([
      { tool: "inline", documentId: note.id, document: "notes.md", lines: [[1, note.lines]], whole: true, time: expect.any(Number) },
      expect.objectContaining({ tool: "analyze_whole_document", whole: true }),
    ]);
    // Since 0.99.14 the evidence of the read says it read every line (CIT-9), so checkCitations given
    // this evidence agrees with result.citations: a line past the end is not supported.
    expect(result.evidence[1]).toMatchObject({ lines: [[1, log.lines]], whole: true });
    expect(checkCitations(result.modelText, result.evidence, { [note.id]: "notes.md", [log.id]: "app.log" }).unsupported).toEqual(result.citations!.unsupported);
    expect(result.citations).toEqual({ checked: 4, supported: 2, unchecked: 0, unsupported: [{ document: "notes.md", line: note.lines + 40 }, { document: "app.log", line: log.lines + 1 }], cited: [
      { document: "notes.md", documentId: note.id, from: 3, to: 3, form: "line", status: "supported" },
      { document: "notes.md", documentId: note.id, from: note.lines + 40, to: note.lines + 40, form: "line", status: "unsupported" },
      { document: "app.log", documentId: log.id, from: 97, to: 97, form: "line", status: "supported" },
      { document: "app.log", documentId: log.id, from: log.lines + 1, to: log.lines + 1, form: "line", status: "unsupported" },
    ] });
  });

  it("is absent for a question without documents", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const result = await askWithFiles({ files, model: fakeModel([says("Hello [[L1]].")]), documentIds: [], messages: [{ role: "user", text: "Hi" }] });
    expect(result).not.toHaveProperty("citations");
  });
});
