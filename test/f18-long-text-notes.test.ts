// F18: a stored text longer than PLACES_TEXT_CHARACTERS, or one that cannot be read again, gives a
// count-only note with u3 on (b1-locators small decision 5, decision 71: "count only when no unit is
// certain"), not 0.99.15's notes with line numbers; order "last" keeps first_match_line.
import { describe, expect, it } from "vitest";
import { PLACES_TEXT_CHARACTERS } from "../src/not-shown.js";
import { SearchableDocument } from "../src/search.js";
import { createDocumentTools } from "../src/tools.js";
import { createLargeFiles, MemoryDocumentStore } from "../src/index.js";
import { metaOf, pdfText, toolsOver, U3_OFF, UNITS_ON } from "./u3-fixtures.js";

const LINE_IN_PROSE = /(?<![_\w])lines? \d/;
const filler = "x".repeat(2000);
/** A PDF's stored text of `count` pages, each with a "total" and a long line of filler. */
const longPdf = (count: number) =>
  Array.from({ length: count }, (_, index) => [`--- Page ${index + 1} ---`, `The total of page ${index + 1}.`, filler].join("\n")).join("\n\n");

describe("F18: notes of a text over PLACES_TEXT_CHARACTERS, every unit on", () => {
  const text = longPdf(2000);
  const tools = () => toolsOver(metaOf("doc_p", "big.pdf", "pdf", text, { pages: 2000, textVersion: 2 }), text);

  it("is long enough", () => expect(text.length).toBeGreaterThan(PLACES_TEXT_CHARACTERS));

  it("first and last: count only, no line in prose", async () => {
    const result = await tools().execute("search_document", { document_id: "doc_p", query: "total", mode: "exact", max_results: 2 });
    expect(String(result.note)).toMatch(/The \d+ in between are not shown: search again with from_line/);
    expect(String(result.note)).not.toMatch(LINE_IN_PROSE);
  });

  it("order last: first_match_line kept, no 'on line'", async () => {
    const result = await tools().execute("search_document", { document_id: "doc_p", query: "total", mode: "exact", max_results: 2, order: "last" });
    expect(String(result.note)).not.toMatch(/on line \d/);
    expect(result.first_match_line).toBe(2);
  });

  it("u3 off: 0.99.15's note, with its lines", async () => {
    const result = await toolsOver(metaOf("doc_p", "big.pdf", "pdf", text, { pages: 2000, textVersion: 2 }), text, U3_OFF)
      .execute("search_document", { document_id: "doc_p", query: "total", mode: "exact", max_results: 2 });
    expect(String(result.note)).toContain("the last (line 7998). To see the ones in between, search again with from_line 7");
  });
});

describe("F18: notes of a text that cannot be read again, every unit on", () => {
  it("count only when readText rejects", async () => {
    const text = pdfText(30);
    const meta = metaOf("doc_r", "short.pdf", "pdf", text, { pages: 30, textVersion: 2 });
    const document = new SearchableDocument({ meta, text });
    // The search reads lines; reading the whole text again for a note fails.
    Object.defineProperty(document, "readText", { value: () => Promise.reject(new Error("gone")) });
    const budget = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() }).budget;
    const tools = createDocumentTools({ load: async () => document, documentIds: [meta.id], budget, units: UNITS_ON });
    const result = await tools.execute("search_document", { document_id: "doc_r", query: "total", mode: "exact", max_results: 2 });
    expect(String(result.note)).toMatch(/The \d+ in between are not shown: search again with from_line/);
    expect(String(result.note)).not.toMatch(LINE_IN_PROSE);
  });
});
