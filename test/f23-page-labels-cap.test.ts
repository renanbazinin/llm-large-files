// F23: past MAX_PAGE_LABELS differing labels, a page's label is not known: it is never taken as its
// number, so a range never prints a label at one end and a physical number at the other.
import { describe, expect, it } from "vitest";
import { describeLocator } from "../src/describe-locator.js";
import { DEFAULT_MAX_PDF_PAGES } from "../src/library.js";
import { deriveLocatorTables, locatorsOfRange } from "../src/locators.js";
import { extractedMetaFields, MAX_PAGE_LABELS } from "../src/meta-fields.js";
import { placeOfRange } from "../src/not-shown.js";
import { pageLabelOf, pageLabelsOf } from "../src/result-places.js";
import type { DocumentMeta } from "../src/types.js";
import { metaOf, pdfText } from "./u3-fixtures.js";

const ROMAN = ["i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x"];

/** 5,000 pages: i..x front matter, then 1..4990. Every page's label differs from its number. */
function cappedLabels(): DocumentMeta["pageLabels"] {
  const labels: Array<[number, string]> = [];
  for (let page = 1; page <= DEFAULT_MAX_PDF_PAGES; page++) labels.push([page, page <= 10 ? ROMAN[page - 1]! : String(page - 10)]);
  return extractedMetaFields({ text: "", pageLabels: labels } as never).pageLabels;
}

describe("F23: page labels past MAX_PAGE_LABELS", () => {
  const pageLabels = cappedLabels();

  it("the labels are capped below the default page limit", () => {
    expect(MAX_PAGE_LABELS).toBeLessThan(DEFAULT_MAX_PDF_PAGES);
    expect(pageLabels?.length).toBe(MAX_PAGE_LABELS);
  });

  it("result fields: no label past the last page the list covers, no mixed range", () => {
    const meta = { format: "pdf", pageLabels } as unknown as DocumentMeta;
    expect(pageLabelsOf(meta, "4090-4100")).toBeUndefined();
    expect(pageLabelsOf(meta, "4500")).toBeUndefined();
    expect(pageLabelOf(meta, 4500)).toBeUndefined();
    // Inside the list, labels stay.
    expect(pageLabelsOf(meta, "4080-4090")).toBe("4070–4080");
    expect(pageLabelsOf(meta, "3")).toBe("iii");
  });

  it("locators and note words: a range past the list's end prints physical pages only", () => {
    const text = pdfText(DEFAULT_MAX_PDF_PAGES);
    const meta = metaOf("doc_big", "big.pdf", "pdf", text, { pages: DEFAULT_MAX_PDF_PAGES, textVersion: 2, pageLabels });
    const t = deriveLocatorTables({ meta, text });
    // Page N starts at line 3N-2.
    const range = locatorsOfRange(t, 3 * 4090 - 2, 3 * 4100 - 2);
    expect(range.locators.map((locator) => describeLocator(locator, "en"))).toEqual(["pages 4090–4100"]);
    expect(placeOfRange(t, 3 * 4090 - 2, 3 * 4100 - 2)).toBe("pages 4090–4100");
    expect(placeOfRange(t, 3 * 3 - 2, 3 * 4 - 2)).toBe("pages iii–iv (PDF pages 3–4)");
  });

  it("a list shorter than the cap is complete: an absent page's label is its number", () => {
    const meta = { format: "pdf", pageLabels: [[1, "i"], [2, "ii"]] } as unknown as DocumentMeta;
    expect(pageLabelsOf(meta, "2-3")).toBe("ii–3");
  });
});
