// A follow-up answered with no tool call, from the stored rounds of the question before it: its
// citations are resolved by the file's text, read when they need it, as those of a question that
// calls a tool are, and lineTalk judges its rows by that text. The recorded case is
// budget-chat-rows, question 2, on both models.
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskEvent, type AskOptions, type AskResult, type ChatMessage, type LargeFiles } from "llm-large-files";
import { evalCases } from "../evals/cases.js";
import { evalLibrary } from "../evals/fixtures.js";
import { runCase } from "../evals/lib/runner.js";
import { LOCATOR_TEXT, locatorTextOf } from "../src/locator-text.js";
import { DEFERRED_MS } from "../src/source-tracker.js";
import { calls, fakeModel, says, utf8, type FakeModel } from "./fake-model.js";
import { book, SALES_BOOK } from "./workbook-fixtures.js";

const CSV = ["id,customer,amount", "1,Acme Ltd,1200", "2,Blue Sky,900", "3,Cedar Works,300", "4,Delta Group,50"].join("\n");

/** A library whose files are too large to send whole: each is read by the tools. */
async function library() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const workbook = await files.ingest({ id: "figures", name: "figures.xlsx", bytes: await book(SALES_BOOK) });
  const table = await files.ingest({ id: "orders", name: "orders.csv", bytes: utf8(CSV) });
  return { files, workbook, table };
}

/** A question as it went: its result and events, the requests it made, and how long it took. */
type Asked = { result: AskResult; events: AskEvent[]; requests: number; ms: number };

/** A model whose text arrives in pieces of 12 characters, one a turn of the event loop, as a stream does. */
function streaming(script: Parameters<typeof fakeModel>[0]): FakeModel {
  const inner = fakeModel(script);
  return {
    ...inner,
    async send(request, hooks = {}) {
      const reply = await inner.send(request, {});
      for (let at = 0; hooks.onText && at < reply.text.length; at += 12) {
        hooks.onText(reply.text.slice(at, at + 12));
        await new Promise((resolve) => setImmediate(resolve));
      }
      return reply;
    },
  };
}

/**
 * A first question that reads `read` of a document and answers `first`, then a follow-up the model
 * answers `second` with no tool call, sent the stored rounds and the first answer as its history.
 * `options` are the follow-up's own; with `streamText`, both answers arrive in pieces.
 */
async function chat(files: LargeFiles, documentId: string, read: Record<string, unknown>, first: string, second: string, options: Partial<AskOptions> = {}): Promise<{ first: Asked; second: Asked }> {
  const ask = async (messages: ChatMessage[], script: Parameters<typeof fakeModel>[0], more: Partial<AskOptions> = {}): Promise<Asked> => {
    const model = options.streamText ? streaming(script) : fakeModel(script);
    const events: AskEvent[] = [];
    const began = Date.now();
    const result = await askWithFiles({ files, model, documentIds: [documentId], messages, citationMarkers: "remove", ...(options.streamText ? { streamText: true } : {}), onEvent: (event: AskEvent) => events.push(event), ...more } as AskOptions);
    return { result, events, requests: model.requests.length, ms: Date.now() - began };
  };
  const one = await ask([{ role: "user", text: "Which row?" }], [calls([{ id: "c1", name: "read_document", args: { document_id: documentId, ...read } }]), says(first)]);
  const history: ChatMessage[] = [{ role: "user", text: "Which row?" }, ...one.result.toolTurns, { role: "assistant", text: one.result.modelText }];
  const two = await ask([...history, { role: "user", text: "And the other one?" }], [says(second)], options);
  return { first: one, second: two };
}

const citations = (asked: Asked) => asked.events.filter((event): event is Extract<AskEvent, { type: "citation" }> => event.type === "citation");
/** The text, citation and request.end events of a question, in order: each text by its piece. */
const told = (asked: Asked) => asked.events.flatMap((event) => (event.type === "text" ? [event.delta] : event.type === "citation" || event.type === "request.end" ? [`<${event.type}>`] : []));

const ROWS = { sheet: "Sales", start_row: 2, end_row: 6 };

describe("a follow-up answered from the stored rounds, with no tool call", () => {
  it("resolves a row of a workbook to its row and sheet, in the event and in the result", async () => {
    const { files, workbook } = await library();
    const { first, second } = await chat(files, workbook.id, ROWS, "East sold 1200 (figures.xlsx, Sales, Row 2).\nThat is the first.", "West sold 900 (figures.xlsx, Sales, Row 3).\nThat is the other one.");
    // The first question read the rows, and its chip is the row.
    expect(first.result.sources?.map((source) => source.locators)).toEqual([[expect.objectContaining({ kind: "row", sheet: "Sales", row: 2 })]]);
    // The follow-up made one request and called no tool.
    expect(second.requests).toBe(1);
    expect(second.result.toolTurns).toEqual([]);
    expect(second.result.text).toBe("West sold 900.\nThat is the other one.");
    expect(second.result.anchors).toMatchObject([{ status: "resolved", kind: "removed" }]);
    expect(second.result.sources).toMatchObject([{ key: "figures:3-3@Sales", documentId: "figures", form: "row", from: 3, to: 3, basis: "text", reason: "row_in_written_sheet", locators: [{ kind: "row", sheetIndex: 1, sheet: "Sales", row: 3 }], quote: "| West | 900 |" }]);
    // One event tells the chip, resolved, before the question ends.
    expect(citations(second).map((event) => [event.anchor.status, event.sources.map((source) => source.reason)])).toEqual([["resolved", ["row_in_written_sheet"]]]);
    const types = second.events.map((event) => event.type);
    expect(types.indexOf("citation")).toBeLessThan(types.indexOf("run.finish"));
  });

  it("resolves a row written with no sheet, by the cells of its claim", async () => {
    const { files, workbook } = await library();
    const { second } = await chat(files, workbook.id, ROWS, "East sold 1200 (figures.xlsx, Sales, Row 2).\nThat is the first.", "West sold 900 (figures.xlsx Row 3).\nThat is the other one.");
    expect(second.result.anchors).toMatchObject([{ status: "resolved" }]);
    expect(second.result.sources).toMatchObject([{ key: "figures:3-3", documentId: "figures", basis: "text", reason: "english_row_sheet_by_cells", locators: [{ kind: "row", sheet: "Sales", row: 3 }] }]);
  });

  it("resolves a line of a CSV to its row", async () => {
    const { files, table } = await library();
    const { second } = await chat(files, table.id, { start_line: 1, end_line: 5 }, "Acme Ltd paid 1200 (orders.csv L2).\nThat is the first.", "Blue Sky paid 900 (orders.csv L3).\nThat is the other one.");
    expect(second.requests).toBe(1);
    expect(second.result.text).toBe("Blue Sky paid 900.\nThat is the other one.");
    expect(second.result.anchors).toMatchObject([{ status: "resolved" }]);
    expect(second.result.sources).toMatchObject([{ key: "orders:3-3", documentId: "orders", basis: "text", reason: "csv_record", locators: [{ kind: "row", row: 3 }] }]);
    expect(citations(second).map((event) => event.anchor.status)).toEqual(["resolved"]);
  });

  it("judges the rows left in its words by the workbook's text: a right row is harmless, a wrong one is told", async () => {
    const { files, workbook } = await library();
    // No citation, so no chip asks for the text: "Row 3" and "שורה 3" are words of the answer.
    const right = await chat(files, workbook.id, ROWS, "East sold 1200.\n", "West sold 900, in Row 3 of the sheet (שורה 3).\nThat is the other one.");
    expect(right.second.result.anchors).toEqual([]);
    expect(right.second.result.lineTalk).toMatchObject({ verdict: "harmless", left: { mentions: 2, harmfulMentions: 0, harmless: { excelRow: 2 }, harmful: { wrongWorkbookRow: 0 } } });
    // Row 4 is not in the sheet: only the text can say so.
    const wrong = await chat(files, workbook.id, ROWS, "East sold 1200.\n", "North sold 300, in Row 4 of the sheet.\nThat is the other one.");
    expect(wrong.second.result.lineTalk).toMatchObject({ verdict: "harmful", left: { mentions: 1, harmful: { wrongWorkbookRow: 1 } } });
  });

  it("judges the rows of a CSV by its text", async () => {
    const { files, table } = await library();
    const { second } = await chat(files, table.id, { start_line: 1, end_line: 5 }, "Acme Ltd paid 1200.\n", "Blue Sky paid 900, in row 3 of the file.\nThat is the other one.");
    expect(second.result.lineTalk).toMatchObject({ verdict: "harmless", left: { mentions: 1, harmless: { csvRow: 1 }, harmful: { csvShifted: 0 } } });
  });

  describe("as the text streams", () => {
    const FIRST = "East sold 1200 (figures.xlsx, Sales, Row 2).\nThat is the first.";
    const SECOND = "West sold 900 (figures.xlsx, Sales, Row 3).\nThat is the other one.";

    it("a question that calls a tool is told its chip where it was: after the piece that ends its line, before the next", async () => {
      const { files, workbook } = await library();
      const { first } = await chat(files, workbook.id, ROWS, FIRST, SECOND, { streamText: true });
      // The request of the tool call ends, then the answer: the read began with the round, and is in hand.
      expect(told(first)).toEqual(["<request.end>", "East sold 12", "00", ".\nTha", "<citation>", "t is the fir", "st.", "<request.end>"]);
      expect(citations(first).map((event) => event.anchor.status)).toEqual(["resolved"]);
    });

    it("the follow-up is told its chip where a question that calls a tool is: the read of what its stored rounds read began before the model was asked", async () => {
      const { files, workbook } = await library();
      const { second } = await chat(files, workbook.id, ROWS, FIRST, SECOND, { streamText: true });
      expect(told(second)).toEqual(["West sold 90", "0", ".\nThat", "<citation>", " is the othe", "r one.", "<request.end>"]);
      expect(citations(second).map((event) => [event.anchor.status, event.sources.map((source) => source.reason)])).toEqual([["resolved", ["row_in_written_sheet"]]]);
    });

    it("a citation the follow-up needs in words is said by its place, as in the question that read the file", async () => {
      const { files, workbook } = await library();
      // A list of citations only: each is a place the answer needs, put in words where it stood.
      const { first, second } = await chat(files, workbook.id, ROWS, "- (figures.xlsx, Sales, Row 2)\n- That is the first.", "- (figures.xlsx, Sales, Row 3)\n- That is the other one.", { streamText: true });
      expect(first.result.text).toBe("- row 2 of sheet Sales\n- That is the first.");
      expect(second.requests).toBe(1);
      expect(second.result.text).toBe("- row 3 of sheet Sales\n- That is the other one.");
      expect(second.result.anchors).toMatchObject([{ status: "resolved", kind: "converted" }]);
    });
  });

  describe("when the text cannot be read", () => {
    /** The library with `reader` as the tool sets' reader of a document's stored text: it is given the ID, and the tool set's own reader. */
    const withReader = (files: LargeFiles, reader: (id: string, real: (id: string) => Promise<string | undefined>) => Promise<string | undefined>): LargeFiles => ({
      ...files,
      tools: (...given: Parameters<LargeFiles["tools"]>) => {
        const set = files.tools(...given);
        const real = locatorTextOf(set)!;
        return Object.defineProperty({ ...set }, LOCATOR_TEXT, { value: (id: string, signal?: AbortSignal) => reader(id, (one) => real(one, signal)) });
      },
    });
    const answer = "West sold 900 (figures.xlsx, Sales, Row 3), in Row 3 of the sheet.\nThat is the other one.";
    /** The chip as the metadata alone gives it: the sheet written, and no row. */
    const BY_METADATA = { key: "figures:3-3@Sales", documentId: "figures", basis: "outline", reason: "row_form_without_row_table", locators: [{ kind: "sheet", sheetIndex: 1, sheet: "Sales" }] };

    it("a reader that gives nothing: the question does not wait, its chip is told by the metadata before its request ends, and no row is called wrong", async () => {
      const { files, workbook } = await library();
      let reads = 0;
      const { second } = await chat(files, workbook.id, ROWS, "East sold 1200.\n", answer, { files: withReader(files, async () => void reads++) });
      // Not the second of the deferred step: a question of one request with a fake model takes some tens of milliseconds.
      expect(second.ms).toBeLessThan(DEFERRED_MS);
      // Asked for once, however many times the chip was looked at.
      expect(reads).toBe(1);
      expect(second.result.sources).toMatchObject([BY_METADATA]);
      // The read had given nothing before the answer came: the chip is not held to the end of the question.
      expect(told(second)).toEqual(["West sold 900, in Row 3 of the sheet.\nThat is the other one.", "<citation>", "<request.end>"]);
      expect(second.result.lineTalk).toMatchObject({ verdict: "harmless", left: { mentions: 1, harmless: { excelRow: 1 }, harmful: { wrongWorkbookRow: 0 } } });
    });

    it("a reader that gives nothing, as the text streams: the same chip, by the metadata, with the piece that ends its line", async () => {
      const { files, workbook } = await library();
      let reads = 0;
      const { second } = await chat(files, workbook.id, ROWS, "East sold 1200.\n", answer, { files: withReader(files, async () => void reads++), streamText: true });
      expect(reads).toBe(1);
      // What the question that does not stream is told (above), not "document_not_in_hand".
      expect(second.result.sources).toMatchObject([BY_METADATA]);
      expect(citations(second).map((event) => event.sources.map((source) => source.reason))).toEqual([["row_form_without_row_table"]]);
      expect(told(second)).toEqual(["West sold 90", "0", ", in R", "ow 3 of the", " sheet.\nThat", "<citation>", " is the other", " one.", "<request.end>"]);
      expect(second.result.lineTalk).toMatchObject({ verdict: "harmless", left: { harmful: { wrongWorkbookRow: 0 } } });
    });

    it("a reader that gives nothing: the sources and anchors are the same whether the text streams or not", async () => {
      const { files, workbook } = await library();
      const asked = async (streamText: boolean) => (await chat(files, workbook.id, ROWS, "East sold 1200.\n", answer, { files: withReader(files, async () => undefined), ...(streamText ? { streamText } : {}) })).second.result;
      const [whole, streamed] = [await asked(false), await asked(true)];
      expect(streamed.sources).toEqual(whole.sources);
      expect(streamed.anchors?.map(({ status, kind, sources }) => ({ status, kind, sources }))).toEqual(whole.anchors?.map(({ status, kind, sources }) => ({ status, kind, sources })));
    });

    it("a reader that fails: as one that gives nothing", async () => {
      const { files, workbook } = await library();
      const { second } = await chat(files, workbook.id, ROWS, "East sold 1200.\n", answer, { files: withReader(files, async () => Promise.reject(new Error("gone"))) });
      expect(second.result.sources).toMatchObject([BY_METADATA]);
      expect(citations(second)).toHaveLength(1);
      expect(second.result.lineTalk).toMatchObject({ verdict: "harmless", left: { harmful: { wrongWorkbookRow: 0 } } });
    });

    it("a reader that never answers: the question waits the deferred step and no longer, as the text streams too", async () => {
      const { files, workbook } = await library();
      for (const streamText of [false, true]) {
        const { second } = await chat(files, workbook.id, ROWS, "East sold 1200.\n", answer, { files: withReader(files, () => new Promise<string | undefined>(() => undefined)), ...(streamText ? { streamText } : {}) });
        expect(second.ms).toBeGreaterThanOrEqual(DEFERRED_MS - 50);
        expect(second.ms).toBeLessThan(DEFERRED_MS + 4_000);
        expect(second.result.answered).toBe(true);
        expect(second.result.sources).toMatchObject([BY_METADATA]);
        expect(told(second).slice(-2)).toEqual(["<request.end>", "<citation>"]);
        expect(second.result.lineTalk).toMatchObject({ verdict: "harmless", left: { harmful: { wrongWorkbookRow: 0 } } });
      }
    });

    it("a question that calls a tool and cites a file it did not read: its chips are told in the stream, with or without that file's text", async () => {
      const { files, workbook, table } = await library();
      // The workbook is read by the tool. The CSV is not: its text is asked for when its chip needs it.
      const ask = async (given: LargeFiles): Promise<Asked> => {
        const model = streaming([calls([{ id: "c1", name: "read_document", args: { document_id: workbook.id, ...ROWS } }]), says("Blue Sky paid 900 (orders.csv L3).\nEast sold 1200 (figures.xlsx, Sales, Row 2).\nThat is all of it.")]);
        const events: AskEvent[] = [];
        const began = Date.now();
        const result = await askWithFiles({ files: given, model, documentIds: [workbook.id, table.id], messages: [{ role: "user", text: "Who paid, and who sold?" }], citationMarkers: "remove", streamText: true, onEvent: (event: AskEvent) => events.push(event) });
        return { result, events, requests: model.requests.length, ms: Date.now() - began };
      };
      const order = (asked: Asked) => told(asked).filter((one) => one.startsWith("<")).join("");
      const read = await ask(files);
      expect(read.result.sources).toMatchObject([{ key: "orders:3-3", basis: "text", reason: "csv_record", locators: [{ kind: "row", row: 3 }] }, { key: "figures:2-2@Sales", basis: "text", locators: [{ kind: "row", sheet: "Sales", row: 2 }] }]);
      // A CSV with no text has no row to give: its chip is the document, as at the end of a question.
      const unread = await ask(withReader(files, async (id, real) => (id === table.id ? undefined : real(id))));
      expect(unread.result.sources).toMatchObject([{ key: "orders:3-3", basis: "none", reason: "no_text" }, { key: "figures:2-2@Sales", basis: "text", locators: [{ kind: "row", sheet: "Sales", row: 2 }] }]);
      // The read of the file the tool read gives nothing: its chip is told by the metadata, and holds no chip after it.
      const failed = await ask(withReader(files, async (id, real) => (id === workbook.id ? undefined : real(id))));
      expect(failed.result.sources).toMatchObject([{ key: "orders:3-3", basis: "text", reason: "csv_record" }, { key: "figures:2-2@Sales", basis: "outline", locators: [{ kind: "sheet", sheet: "Sales" }] }]);
      const thrown = await ask(withReader(files, async (id, real) => (id === workbook.id ? Promise.reject(new Error("gone")) : real(id))));
      expect(thrown.result.sources).toEqual(failed.result.sources);
      // Both chips before the answer's request ends, each way: neither is held to the end of the question.
      for (const asked of [read, unread, failed, thrown]) expect(order(asked)).toBe("<request.end><citation><citation><request.end>");
    });
  });
});

describe("budget-chat-rows, question 2: the recorded follow-up with no tool call", { timeout: 120_000 }, () => {
  const CASSETTES = fileURLToPath(new URL("../evals/cassettes", import.meta.url));
  const replayed = async (model: string) => {
    const library = await evalLibrary();
    const evalCase = evalCases(library.facts).find((one) => one.id === "budget-chat-rows")!;
    const results: AskResult[] = [];
    const events = new Map<number, AskEvent[]>();
    // The strict replay: every request is the recorded one, byte for byte.
    const run = await runCase({ mode: "replay", evalCase, model, library, cassettes: CASSETTES, onQuestion: (_turn, outcome) => outcome.result && results.push(outcome.result), onEvent: (turn, event) => events.set(turn, [...(events.get(turn) ?? []), event]) });
    expect(run.replayProblems ?? []).toEqual([]);
    expect(results).toHaveLength(2);
    return { run, second: results[1]!, events: events.get(2) ?? [], row: library.facts.budget.lookup.row };
  };

  it("Flash names the right row in words, and lineTalk calls no row wrong", async () => {
    const { run, second, row } = await replayed("gemini-3.8-flash");
    // No tool call: the answer is from the first question's stored rounds.
    expect(run.questions[1]!.tools).toEqual([]);
    expect(second.text).toContain(`Row ${row}`);
    expect(second.text).toContain(`שורה ${row}`);
    expect(second.lineTalk).toMatchObject({ verdict: "harmless", left: { mentions: 2, harmfulMentions: 0, harmless: { excelRow: 2 }, harmful: { wrongWorkbookRow: 0 } } });
  });

  it("Flash-Lite cites the row, and its chip is that row of the sheet", async () => {
    const { run, second, events, row } = await replayed("gemini-3.5-flash-lite");
    expect(run.questions[1]!.tools).toEqual([]);
    expect(second.anchors).toMatchObject([{ status: "resolved", kind: "removed" }]);
    expect(second.sources).toHaveLength(1);
    expect(second.sources![0]).toMatchObject({ documentId: "budget-1", form: "row", from: row, to: row, basis: "text", seen: "shown", reason: "row_in_written_sheet", locators: [{ kind: "row", sheetIndex: 1, sheet: "תקציב", row }] });
    const told = events.filter((event): event is Extract<AskEvent, { type: "citation" }> => event.type === "citation");
    expect(told.map((event) => [event.anchor.status, event.sources.map((source) => source.reason)])).toEqual([["resolved", ["row_in_written_sheet"]]]);
    expect(second.lineTalk).toMatchObject({ verdict: "harmless", left: { mentions: 1, harmfulMentions: 0, harmless: { excelRow: 1 }, harmful: { wrongWorkbookRow: 0 } } });
  });
});
