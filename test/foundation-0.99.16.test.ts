// The foundation of 0.99.16: the fields declared once for the areas (all optional, absent today),
// and the code moved to files of their own with no change of a byte (read_document to
// src/read-tool.ts, the search notes to src/search-notes.ts, a card written from its parts).
import { describe, expect, it } from "vitest";
import { createLargeFiles, declarationsFor, MemoryDocumentStore, type Evidence } from "llm-large-files";
import { utf8 } from "llm-large-files/testing";
import { EXTRACTED_META_FIELDS, extractedMetaFields, MAX_PAGE_LABELS, storedMetaFields } from "../src/meta-fields.js";
import { cardFrame, cardParts, renderCard } from "../src/plan.js";
import { READ_DECLARATION, requestedLines } from "../src/read-tool.js";
import { firstAndLastMatches, fit, wholeFileHint } from "../src/search-notes.js";

describe("DocumentMeta.pageLabels (decision 72)", () => {
  it("is an extracted field, checked: labels cut to 16 characters, without control characters and direction marks, none equal to its page", () => {
    expect(EXTRACTED_META_FIELDS).toContain("pageLabels");
    const labels = extractedMetaFields({ text: "", pageLabels: [[1, "i"], [2, " ii‏ "], [3, "3"], [4, "‫x\u0007".padEnd(1_000, "y")], [5, "‎\n"], [6, "A-6"]] }).pageLabels;
    expect(labels).toEqual([[1, "i"], [2, "ii"], [4, "xyyyyyyyyyyyyyyy"], [6, "A-6"]]);
    expect(labels![2]![1]).toHaveLength(16);
  });

  it("is left out whole when it is not well formed, and none is kept past the cap", () => {
    for (const bad of [[[2, "b"], [1, "a"]], [[0, "a"]], [[1, 2]], [[1.5, "a"]], [["1", "a"]], "i,ii", null, [[1, "a", "b"]]]) {
      expect(extractedMetaFields({ text: "", pageLabels: bad as never }).pageLabels, JSON.stringify(bad)).toBeUndefined();
    }
    expect(extractedMetaFields({ text: "", pageLabels: [[1, "1"], [2, "2"]] }).pageLabels).toBeUndefined();
    const many = Array.from({ length: MAX_PAGE_LABELS + 5 }, (_, index): [number, string] => [index + 1, `p${index + 1}`]);
    expect(extractedMetaFields({ text: "", pageLabels: many }).pageLabels).toHaveLength(MAX_PAGE_LABELS);
  });

  it("holds pages, not lines: kept whether or not the lines of the text are known", () => {
    const fields = extractedMetaFields({ text: "", pageLabels: [[4, "iv"]], runningLines: [3] });
    expect(storedMetaFields(fields, { keptLines: false, wrapped: 0, continued: undefined })).toEqual({ pageLabels: [[4, "iv"]] });
    expect(storedMetaFields(fields, { keptLines: true, wrapped: 1, continued: [2] })).toEqual({ pageLabels: [[4, "iv"]], runningLines: [4] });
  });

  it("goes from an extractor to the stored metadata; no built-in extractor returns it yet; hasTable is set by ingest (decision 78)", async () => {
    const store = new MemoryDocumentStore();
    const files = createLargeFiles({ requireOwner: false, store, extractors: { text: async (bytes) => ({ text: new TextDecoder().decode(bytes), pageLabels: [[1, "ii"]] }) } });
    const meta = await files.ingest({ name: "a.txt", bytes: utf8("one\ntwo\n") });
    expect(meta.pageLabels).toEqual([[1, "ii"]]);
    expect((await store.getMeta(meta.id))?.pageLabels).toEqual([[1, "ii"]]);
    const plain = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const csv = await plain.ingest({ name: "t.csv", bytes: utf8("a,b\n1,2\n") });
    expect(csv.hasTable).toBe(true);
    expect("pageLabels" in csv).toBe(false);
  });
});

describe("Evidence's fields of 0.99.16", () => {
  it("are optional, numbers and ranges only, and absent from what the tools give today", async () => {
    const entry: Required<Evidence> = {
      tool: "analyze_whole_document", documentId: "d", document: "a.txt", lines: [[1, 9]], pages: [[1, 1]], query: "q", mode: "exact",
      totalMatchingLines: 1, whole: true, callId: "call_1", presentation: "rows",
      notesChecked: { kept: 3, dropped: { otherPart: 1, failedPart: 0, pastEnd: 2 }, converted: 1 }, failedParts: [[10, 20]], skippedParts: [[21, 30]],
    };
    const numbers = JSON.stringify([entry.presentation, entry.notesChecked, entry.failedParts]);
    expect(numbers).toBe('["rows",{"kept":3,"dropped":{"otherPart":1,"failedPart":0,"pastEnd":2},"converted":1},[[10,20]]]');
  });
});

describe("the moves of 0.99.16, with no change of a byte", () => {
  it("read_document's declaration is the one a tool set declares, and its lines are read as before", () => {
    expect(declarationsFor(["read_document"])).toEqual([READ_DECLARATION]);
    expect(READ_DECLARATION.parameters).toMatchObject({ required: ["document_id", "start_line"] });
    expect(requestedLines({ start_line: "5" })).toEqual([5, 204]);
    expect(requestedLines({ start_line: 10, end_line: 9_999 })).toEqual([10, 609]);
  });

  it("the search notes say what they said", () => {
    const match = (line: number) => ({ line, text: `line ${line}` });
    expect(firstAndLastMatches({ document: "a" }, [match(1), match(2)], match(9), 5, 10_000)).toEqual({
      document: "a", note: "3 of the 5 matching lines are shown: the first 2 and the last (line 9). To see the ones in between, search again with from_line 3, or count them with group_by.", next_from_line: 3, matches: [match(1), match(2), match(9)],
    });
    expect(fit({ list: ["a".repeat(100), "b".repeat(100), "c".repeat(100)] }, "list", 250)).toEqual({ list: ["a".repeat(100)], note: "Showing 1 of 3 results to stay within the size limit. Narrow the query or read specific lines." });
    expect(wholeFileHint(1_348, 1, 16, false)).toBe("Only 16 lines fit here. To read all 1,348 lines for a task that needs all of them, such as a full summary or a timeline, use analyze_whole_document.");
    expect(wholeFileHint(1_348, 1_200, 0, true)).toBe("Not even one line fits here: the text of line 1,200 is cut. To read all 1,348 lines for a task that needs all of them, such as a full summary or a timeline, use analyze_whole_document.");
  });

  it("a card is written from its parts, not from what the metadata holds of them", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const meta = await files.ingest({ name: "notes.md", bytes: utf8("# Alpha\n\ntext\n\n# Beta\n\nmore\n") });
    const parts = cardParts(meta, ["# Alpha", "", "text"]);
    expect(parts).toEqual({ head: "1| # Alpha\n2| \n3| text", outline: meta.outline });
    const card = renderCard(meta, parts);
    expect(card).toContain(`Outline (2 of 2 headings):\n  L1 Alpha\n  L5 Beta\nFirst lines:\n  1| # Alpha\n  2| \n  3| text\n${cardFrame(meta).last}`);
    // A hook's parts take the place of the metadata's (CARD-HOOK builds on this).
    const masked = renderCard(meta, { head: "1| ***", outline: [{ line: 1, level: 1, title: "***" }] });
    expect(masked).toContain("Outline (1 of 1 headings):\n  L1 ***\nFirst lines:\n  1| ***\n");
    expect(masked).not.toContain("Alpha");
  });
});
