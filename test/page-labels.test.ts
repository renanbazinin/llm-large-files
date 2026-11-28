// A PDF's printed page labels (FMT-10, decision 72): ingest reads them with pdf.js's
// getPageLabels() and keeps, per page, those that differ from the page's number, cut to 16
// characters with control characters and direction marks taken out (`DocumentMeta.pageLabels`).
// The physical page stays the address: hits and reads give `page_label` beside `page` only where
// they differ (unit u3), view_pages takes the physical page, and a source's locator gains
// `pageLabel`, which a chip reads as "page iv (PDF page 4)". A PDF stored by 0.99.15 has no labels,
// and none is guessed.
import { describe, expect, it } from "vitest";
import { createLargeFiles, describeLocator, MemoryDocumentStore, type DocumentMeta, type ToolResult } from "../src/index.js";
import { deriveLocatorTables, locatorOfLine, locatorsOfRange } from "../src/locators.js";
import { placeOfRange } from "../src/not-shown.js";
import { HELVETICA, pdfFromObjects, pdfStream, textLine } from "./pdf-fixtures.js";
import { toolsOver, U3_OFF, UNITS_ON, withUnitsOption } from "./u3-fixtures.js";

/** A PDF of `count` pages, each "Page N of the test file.", whose catalog holds `labels` as its /PageLabels number tree. */
function labelledPdf(count: number, labels: string): Uint8Array {
  const objects: Array<string | Uint8Array> = [
    `<< /Type /Catalog /Pages 2 0 R /PageLabels << /Nums [${labels}] >> >>`,
    `<< /Type /Pages /Kids [${Array.from({ length: count }, (_, index) => `${4 + index * 2} 0 R`).join(" ")}] /Count ${count} /MediaBox [0 0 612 792] >>`,
    HELVETICA,
  ];
  for (let index = 0; index < count; index++) {
    objects.push(`<< /Type /Page /Parent 2 0 R /Contents ${5 + index * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    objects.push(pdfStream("", textLine(`Page ${index + 1} of the test file.`)));
  }
  return pdfFromObjects(objects);
}

/** UTF-16BE with a byte order mark, as a PDF hex string: how a label holds characters past Latin-1. */
const hexString = (text: string) => `<FEFF${[...text].map((character) => character.charCodeAt(0).toString(16).padStart(4, "0")).join("")}>`;

async function ingested(bytes: Uint8Array, keepOriginals = false) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 }, ...(keepOriginals ? { keepOriginals: ["pdf"] as never } : {}) });
  const meta = await files.ingest({ name: "book.pdf", bytes });
  return { files, meta };
}

describe("ingest of a PDF's page labels", () => {
  it("keeps only the labels that differ from the page's number", async () => {
    // i, ii, then decimal from 3: pages 3 to 5 are labelled with their own number.
    const { meta } = await ingested(labelledPdf(5, "0 << /S /r >> 2 << /S /D /St 3 >>"));
    expect(meta.pageLabels).toEqual([[1, "i"], [2, "ii"]]);
    // A prefix and a restart: every page differs.
    const { meta: other } = await ingested(labelledPdf(4, "0 << /S /r >> 2 << /S /D /P (A-) >>"));
    expect(other.pageLabels).toEqual([[1, "i"], [2, "ii"], [3, "A-1"], [4, "A-2"]]);
  });

  it("gives none for a PDF without labels, or with the standard ones", async () => {
    const { meta } = await ingested(labelledPdf(3, "0 << /S /D >>"));
    expect("pageLabels" in meta).toBe(false);
  });

  it("cuts a long label to 16 characters, without control characters and direction marks", async () => {
    const label = `‏‮${"L".repeat(1_000)}`;
    const { meta } = await ingested(labelledPdf(2, `0 << /S /D >> 1 << /P ${hexString(label)} >>`));
    expect(meta.pageLabels).toEqual([[2, "L".repeat(16)]]);
  });
});

describe("a labelled PDF in the tools", () => {
  it("gives page_label beside page only where they differ, viewable or not", async () => {
    const { files, meta } = await ingested(labelledPdf(5, "0 << /S /r >> 2 << /S /D /St 3 >>"));
    const tools = files.tools([meta], withUnitsOption(UNITS_ON));
    const hits = await tools.execute("search_document", { document_id: meta.id, query: "of the test file", mode: "exact", max_results: 5 });
    expect((hits.matches as ToolResult[]).map((match) => [match.page, match.page_label])).toEqual([[1, "i"], [2, "ii"], [3, undefined], [4, undefined], [5, undefined]]);
    expect(Object.keys((hits.matches as ToolResult[])[0]!).slice(0, 3)).toEqual(["line", "page", "page_label"]);
    const read = await tools.execute("read_document", { document_id: meta.id, start_line: 1, end_line: 8 });
    expect(read).toMatchObject({ pages: "1-3", page_labels: "i–3" });
    const later = await tools.execute("read_document", { document_id: meta.id, start_line: 10, end_line: 14 });
    expect(later.pages).toBe("4-5");
    expect(later.page_labels).toBeUndefined();
    const off = files.tools([meta], withUnitsOption(U3_OFF));
    const old = await off.execute("search_document", { document_id: meta.id, query: "of the test file", mode: "exact", max_results: 5 });
    expect((old.matches as ToolResult[]).every((match) => match.page === undefined && match.page_label === undefined)).toBe(true);
  });

  it("still looks at the physical page with view_pages", async () => {
    const { files, meta } = await ingested(labelledPdf(3, "0 << /S /r >>"), true);
    const tools = files.tools([meta], { ...withUnitsOption(UNITS_ON), viewPages: true });
    const shown = await tools.executeWithFiles("view_pages", { document_id: meta.id, from_page: 2 });
    expect(shown.result).toMatchObject({ pages: "2" });
    const hit = await tools.execute("search_document", { document_id: meta.id, query: "Page 2 of", mode: "exact" });
    expect((hit.matches as ToolResult[])[0]).toMatchObject({ page: 2, page_label: "ii" });
  });

  it("gives no label for a PDF stored by 0.99.15, which has none", async () => {
    const store = new MemoryDocumentStore();
    const files = createLargeFiles({ requireOwner: false, store, budget: { inlineTokens: 10 } });
    const meta = await files.ingest({ name: "book.pdf", bytes: labelledPdf(3, "0 << /S /r >>") });
    expect(meta.pageLabels).toEqual([[1, "i"], [2, "ii"], [3, "iii"]]);
    // The same text and metadata, without the field 0.99.15 did not write.
    const stored: DocumentMeta = { ...meta };
    delete stored.pageLabels;
    const text = (await store.get(meta.id))!.text;
    const tools = toolsOver(stored, text);
    const hit = await tools.execute("search_document", { document_id: meta.id, query: "Page 2 of", mode: "exact" });
    expect((hit.matches as ToolResult[])[0]).toMatchObject({ page: 2 });
    expect((hit.matches as ToolResult[])[0]!.page_label).toBeUndefined();
  });
});

describe("a page locator with a label", () => {
  const text = ["--- Page 1 ---", "one", "", "--- Page 2 ---", "two", "", "--- Page 3 ---", "three", "", "--- Page 4 ---", "four"].join("\n");
  const meta = { id: "d", name: "book.pdf", format: "pdf", lines: 11, outline: [], pageLabels: [[1, "i"], [2, "ii"]] } as unknown as DocumentMeta;

  it("carries the label of each end where it differs, and reads it first, with the PDF's page", () => {
    const tables = deriveLocatorTables({ meta, text });
    expect(locatorOfLine(tables, 5).locator).toEqual({ kind: "page", page: 2, pageLabel: "ii" });
    expect(locatorOfLine(tables, 8).locator).toEqual({ kind: "page", page: 3 });
    expect(locatorsOfRange(tables, 2, 8).locators).toEqual([{ kind: "page", page: 1, pageLabel: "i", toPage: 3 }]);
    expect(describeLocator({ kind: "page", page: 4, pageLabel: "iv" })).toBe("page iv (PDF page 4)");
    expect(describeLocator({ kind: "page", page: 4, pageLabel: "iv" }, "he")).toBe("עמוד iv (עמוד 4 בקובץ)");
    expect(describeLocator({ kind: "page", page: 1, pageLabel: "i", toPage: 3 })).toBe("pages i–3 (PDF pages 1–3)");
    expect(describeLocator({ kind: "page", page: 1, pageLabel: "i", toPage: 2, toPageLabel: "ii" }, "he")).toBe("עמודים i–ii (עמודים 1–2 בקובץ)");
    expect(describeLocator({ kind: "page", page: 3 })).toBe("page 3");
    expect(placeOfRange(tables, 2, 8)).toBe("pages i–3 (PDF pages 1–3)");
  });

  it("has no label without the stored labels", () => {
    const plain = deriveLocatorTables({ meta: { ...meta, pageLabels: undefined }, text });
    expect(locatorOfLine(plain, 5).locator).toEqual({ kind: "page", page: 2 });
  });
});
