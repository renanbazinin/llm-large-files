// The cost of finding a number in its written forms (TOOLS-12, src/search-forms.ts): a plain exact
// search has no time limit, so its count stays whole, and the number search must stay linear. On a
// ledger where every line holds the anchor (500) several times, it took 4 to 6 times a plain exact
// search for a word on the same text on an idle machine (22.7 MB: 1.3 s against 0.3 s).
import { describe, expect, it } from "vitest";
import { grep, SearchableDocument } from "../../src/search.js";
import { timed } from "./clock.js";

describe("a number searched for in its written forms", () => {
  it("stays within a bounded multiple of a plain exact search, and its count whole", async () => {
    const lines = Array.from({ length: 120_000 }, (_, index) => (index % 3 === 0 ? `INV-${index},South,paid,12,500.00,500 1500 2500` : `INV-${index},North,open,500.00,1500`));
    const document = new SearchableDocument({ meta: { id: "doc_t", name: "ledger.txt" } as never, text: lines.join("\n") });
    // Warm, then measured: a word on every third line, and a number whose anchor is on every line.
    grep(document, "paid", { maxResults: 5, contextLines: 0 });
    grep(document, "500", { maxResults: 5, contextLines: 0 });
    const word = await timed(() => grep(document, "paid", { maxResults: 5, contextLines: 0 }));
    const number = await timed(() => grep(document, "500", { maxResults: 5, contextLines: 0 }));
    expect(number.value.stoppedEarly).toBe(false);
    expect(number.value.totalMatchingLines).toBe(120_000);
    expect(word.value.totalMatchingLines).toBe(40_000);
    // 4 to 6 times on an idle machine: 60 leaves room for a busy one, and fails a scan that is not linear.
    expect(number.ms).toBeLessThan(Math.max(60 * word.ms, 50));
  });

  it("reads a long CSV line with a quote in time linear in its length (review fixes, 0.99.15)", async () => {
    // 1,560 lines of 1,923 characters, a quoted name and 80 amounts of 500 each: every comma next to
    // the anchor once looked back over the whole line for its quotes.
    const amounts = Array.from({ length: 480 }, () => "500").join(",");
    const quoted = new SearchableDocument({ meta: { id: "doc_q", name: "q.csv", format: "csv" } as never, text: Array.from({ length: 1_560 }, () => `"x",${amounts}`).join("\n") });
    const plain = new SearchableDocument({ meta: { id: "doc_p", name: "p.csv", format: "csv" } as never, text: Array.from({ length: 1_560 }, () => `x,${amounts}`).join("\n") });
    grep(quoted, "1,500", { maxResults: 5, contextLines: 0, csvSeparator: "," });
    grep(plain, "1,500", { maxResults: 5, contextLines: 0, csvSeparator: "," });
    const withQuotes = await timed(() => grep(quoted, "1,500", { maxResults: 5, contextLines: 0, csvSeparator: "," }));
    const without = await timed(() => grep(plain, "1,500", { maxResults: 5, contextLines: 0, csvSeparator: "," }));
    expect(withQuotes.value.stoppedEarly).toBe(false);
    // About the same on an idle machine; quadratic, it was 80 times as long.
    expect(withQuotes.ms).toBeLessThan(Math.max(8 * without.ms, 300));
  });
});
