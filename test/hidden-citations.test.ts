// 0.99.12: an answer shown without its citations (`AskOptions.showCitations: false`), and the list
// of what it cited (`CitationCheck.cited`). Since 0.99.17 an answer cites with marks,
// "[[notes.md:L3]]": a mark is taken out with the spaces before it, and nothing else of the text is
// touched. The hider of 0.99.12 (`hideCitations`, `CitationHider`) is gone.
import { describe, expect, it } from "vitest";
import {
  askStream,
  askWithFiles,
  checkCitations,
  createLargeFiles,
  MemoryDocumentStore,
  type AskEvent,
  type Evidence,
  type ModelAdapter,
  type ModelReply,
  type ModelRequest,
} from "llm-large-files";
import { askGemini, geminiApi } from "llm-large-files/gemini";
import { calls, fakeModel, says, serviceLog, utf8 } from "./fake-model.js";

const NAMES = { doc_contract: "contract.docx", doc_hebrew: "חוזה.docx", doc_log: "app.log" };
const question = (text: string) => [{ role: "user" as const, text }];

describe("CitationCheck.cited", () => {
  const read = (documentId: string, document: string, lines: Array<[number, number]>): Evidence => ({ tool: "read_document", documentId, document, lines });

  it("lists every citation in order: its file, its lines, its form, and what was found", () => {
    const evidence = [read("doc_log", "app.log", [[90, 120]])];
    const names = { doc_log: "app.log", doc_db: "db.log", doc_book: "book.xlsx" };
    const text = "One with no file [[L7]].\nErrors at [[app.log:L95-L99]] and [[app.log:L400]]; the database at [[db.log:L3]]; a row [[book.xlsx:Row 12]].";
    expect(checkCitations(text, evidence, names, { doc_book: "xlsx" }).cited).toEqual([
      // No file name, none before it, and three files: unchecked, with none.
      { from: 7, to: 7, form: "line", status: "unchecked" },
      { document: "app.log", documentId: "doc_log", from: 95, to: 99, form: "line", status: "supported" },
      { document: "app.log", documentId: "doc_log", from: 400, to: 400, form: "line", status: "unsupported" },
      { document: "db.log", documentId: "doc_db", from: 3, to: 3, form: "line", status: "unsupported" },
      // A row of a workbook may be Excel's row: unchecked, with its file.
      { document: "book.xlsx", documentId: "doc_book", from: 12, to: 12, form: "row", status: "unchecked" },
    ]);
  });

  it("names the file of two of one name that shows the lines", () => {
    const evidence = [read("first", "app.log", [[1, 10]]), read("second", "app.log", [[50, 60]])];
    const { cited } = checkCitations("At [[app.log:L55]] and [[app.log:L99]].", evidence, { first: "app.log", second: "app.log" });
    expect(cited).toEqual([
      { document: "app.log", documentId: "second", from: 55, to: 55, form: "line", status: "supported" },
      { document: "app.log", documentId: "first", from: 99, to: 99, form: "line", status: "unsupported" },
    ]);
  });

  it("is empty for an answer without citations", () => {
    expect(checkCitations("Nothing cited.", [], NAMES).cited).toEqual([]);
  });
});

/** A model that streams `text` in pieces of `size` characters: a mark is cut in the middle. */
function streaming(text: string, size: number): ModelAdapter & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    id: "streaming",
    capabilities: { toolFiles: "none", pageTokens: 500 },
    requests,
    async send(request, hooks = {}): Promise<ModelReply> {
      requests.push(request);
      if (hooks.onText) for (let at = 0; at < text.length; at += size) hooks.onText(text.slice(at, at + size));
      return { text, calls: [], finish: "complete" };
    },
  };
}

describe("AskOptions.showCitations", () => {
  const NOTE = "# Notes\n\nThe code word is heron.\nThe nightly import runs at 02:00 UTC.\n";
  const ANSWER = "## The code word [[notes.md:L3]]\nThe code word is heron [[notes.md:L3]], and the import runs at 02:00 [[L4]].";
  const SHOWN = "## The code word\nThe code word is heron, and the import runs at 02:00.";
  /** What the default shows: each mark in brackets, with the file's name. */
  const IN_BRACKETS = "## The code word (notes.md L3)\nThe code word is heron (notes.md L3), and the import runs at 02:00 (L4).";

  async function noteLibrary() {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const meta = await files.ingest({ name: "notes.md", bytes: utf8(NOTE) });
    return { files, meta };
  }

  it("false: shows the answer without its citations, as it streams, and still checks and lists them", async () => {
    const { files, meta } = await noteLibrary();
    for (const size of [1, 3, 7, 1_000]) {
      const model = streaming(ANSWER, size);
      const deltas: string[] = [];
      const texts: string[] = [];
      const result = await askWithFiles({
        files, model, documentIds: [meta.id], messages: question("What is the code word?"), showCitations: false,
        onText: (delta) => deltas.push(delta),
        onEvent: (event) => { if (event.type === "text") texts.push(event.delta); },
      });
      expect(deltas.join(""), `pieces of ${size}`).toBe(SHOWN);
      expect(texts.join("")).toBe(SHOWN);
      expect(deltas.every((delta) => !delta.includes("L3") && !delta.includes("["))).toBe(true);
      expect(result.text).toBe(SHOWN);
      expect(result.answered).toBe(true);
      // Read from the answer as the model wrote it.
      expect(result.citations).toEqual({
        checked: 3, supported: 3, unchecked: 0, unsupported: [],
        cited: [
          { document: "notes.md", documentId: meta.id, from: 3, to: 3, form: "line", status: "supported" },
          { document: "notes.md", documentId: meta.id, from: 3, to: 3, form: "line", status: "supported" },
          { document: "notes.md", documentId: meta.id, from: 4, to: 4, form: "line", status: "supported" },
        ],
      });
    }
  });

  it("asks the model for citations as the default does: the requests are the same", async () => {
    const { files, meta } = await noteLibrary();
    const hidden = streaming(ANSWER, 5);
    const shown = streaming(ANSWER, 5);
    await askWithFiles({ files, model: hidden, documentIds: [meta.id], messages: question("?"), showCitations: false });
    const result = await askWithFiles({ files, model: shown, documentIds: [meta.id], messages: question("?") });
    expect(hidden.requests).toEqual(shown.requests);
    // The default shows each mark in brackets.
    expect(result.text).toBe(IN_BRACKETS);
    const asTrue = await askWithFiles({ files, model: streaming(ANSWER, 5), documentIds: [meta.id], messages: question("?"), showCitations: true });
    expect(asTrue.text).toBe(IN_BRACKETS);
  });

  it("false: streams, at every piece size, exactly the text of the result, with emphasis, list items and code around citations", async () => {
    const { files, meta } = await noteLibrary();
    const answer = "## The word **[[L3]]**\n- [[notes.md:L3]]\n- The word is heron [[L3]].\n**[[L4]]** The import\nCall `run([[L4]])` at 02:00 [[notes.md:L4]].";
    // Only a mark and the spaces before it go: the emphasis and the list marker around one stay, and a mark in code is the code's.
    const shown = "## The word ****\n-\n- The word is heron.\n**** The import\nCall `run([[L4]])` at 02:00.";
    for (let size = 1; size <= 16; size++) {
      const deltas: string[] = [];
      const result = await askWithFiles({ files, model: streaming(answer, size), documentIds: [meta.id], messages: question("?"), showCitations: false, onText: (delta) => deltas.push(delta) });
      expect(deltas.join(""), `pieces of ${size}`).toBe(result.text);
      // Pieces are never taken back: their sum being the result means no piece held a part of what went.
      expect(result.text, `pieces of ${size}`).toBe(shown);
    }
  });

  it("false: works through askGemini, over a streamed reply", async () => {
    const { files, meta } = await noteLibrary();
    const encoder = new TextEncoder();
    const pieces = ["## The word **[[L", "3]]**\n- [[notes", ".md:L3]]\nThe word is heron [[notes.md:L", "3]]."];
    const fetch = async () => new Response(new ReadableStream({
      start(controller) {
        for (const piece of pieces) controller.enqueue(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: piece }] } }] })}\r\n\r\n`));
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "" }] }, finishReason: "STOP" }] })}\r\n\r\n`));
        controller.close();
      },
    }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
    const deltas: string[] = [];
    const result = await askGemini({ files, endpoint: geminiApi({ apiKey: "test-key", model: "gemini-test" }), fetch, documentIds: [meta.id], messages: question("?"), showCitations: false, onText: (delta) => deltas.push(delta) });
    expect(result.text).toBe("## The word ****\n-\nThe word is heron.");
    expect(deltas.join("")).toBe(result.text);
    expect(result.citations?.cited?.length).toBe(3);
  });

  it("false: hides them in a reply that was not streamed too", async () => {
    const { files, meta } = await noteLibrary();
    const result = await askWithFiles({ files, model: fakeModel([says(ANSWER)]), documentIds: [meta.id], messages: question("?"), showCitations: false });
    expect(result.text).toBe(SHOWN);
  });

  it("false: hides them in a remark before a tool call and in the answer after it, through askStream", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000 } });
    const log = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(5_000)) });
    const search = { id: "c1", name: "search_document", args: { document_id: log.id, query: "ERROR", mode: "exact", max_results: 3 } };
    const model = fakeModel([calls([search], { text: "Checking [[app.log:L1]]." }), says("51 errors, the first at [[app.log:L97]].")]);
    const run = askStream({ files, model, documentIds: [log.id], messages: question("How many errors?"), showCitations: false });
    const texts: string[] = [];
    for await (const event of run as AsyncIterable<AskEvent>) if (event.type === "text") texts.push(event.delta);
    const result = await run.result;
    expect(texts.join("")).toBe("Checking.\n\n51 errors, the first at.");
    expect(result.text).toBe("Checking.\n\n51 errors, the first at.");
    expect(result.citations?.cited?.map((one) => [one.from, one.status])).toEqual([[1, "unsupported"], [97, "supported"]]);
  });

  it("is a TypeError before any request when it is not true or false", async () => {
    const { files, meta } = await noteLibrary();
    const model = fakeModel([says("Heron.")]);
    await expect(askWithFiles({ files, model, documentIds: [meta.id], messages: question("?"), showCitations: "no" as unknown as boolean })).rejects.toThrow(new TypeError('showCitations must be true or false, and is "no".'));
    expect(model.requests).toHaveLength(0);
  });

  it("changes nothing in a question without documents", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const result = await askWithFiles({ files, model: fakeModel([says("A cache [[L2]] is small.")]), documentIds: [], messages: question("?"), showCitations: false });
    expect(result.text).toBe("A cache [[L2]] is small.");
  });
});
