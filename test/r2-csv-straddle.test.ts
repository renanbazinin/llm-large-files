import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore, type ToolResult } from "../src/index.js";
import { deriveLocatorTables } from "../src/locators.js";
import { placeOfRange } from "../src/not-shown.js";
import { utf8 } from "./fake-model.js";
import { UNITS_ON, withUnitsOption } from "./u3-fixtures.js";

// The "" escape sits at characters 2000/2001 of line 2, where wrapLongLines makes a hard cut.
const long = 'a,"' + "q".repeat(1996) + '""x';
const csv = ["item,note,amount", long, 'more text",1', "b,plain,2", "c,plain,3"].join("\n");

describe("R2-locators-1: escaped quote straddling a 2,000-character piece", () => {
  it("numbers rows after the record as a CSV reader does", async () => {
    const store = new MemoryDocumentStore();
    const files = createLargeFiles({ requireOwner: false, store, budget: { inlineTokens: 10 } });
    const meta = await files.ingest({ id: "s", name: "s.csv", bytes: utf8(csv) });
    expect(meta.lineSplits).toEqual([3]);
    const text = (await store.get("s"))!.text;
    expect(text.split("\n")[1]!.endsWith('"')).toBe(true);
    expect(text.split("\n")[2]!.startsWith('"x')).toBe(true);

    const on = files.tools([meta], withUnitsOption(UNITS_ON));
    const result = await on.execute("aggregate_table", { document_id: meta.id, group_by: ["item"], metrics: ["sum:amount"] });
    expect(JSON.stringify(result.groups)).toContain("\"a\"");
    const rows = Object.fromEntries((result.groups as ToolResult[]).map((g) => [String((g.group as Record<string, unknown>).item ?? g.group), g.row_numbers]));
    expect.soft(rows).toEqual({ a: [2], b: [3], c: [4] });

    const t = deriveLocatorTables({ meta, text });
    expect.soft(t.csvReliable).toBe(true);
    expect.soft(t.records).toEqual([{ line: 1, row: 1 }, { line: 2, row: 2 }, { line: 5, row: 3 }, { line: 6, row: 4 }]);
    expect.soft(placeOfRange(t, 5, 6)).toBe("rows 3–4");
  });
});

describe("R2-locators-1: csvQuoteAfter across a piece boundary", () => {
  it("holds a final quote inside a quoted field until the next piece settles it", async () => {
    const { csvQuoteAfter, CSV_LINE_START } = await import("../src/locators.js");
    const head = csvQuoteAfter('a,"qq"', ",", CSV_LINE_START, true);
    expect(head.quoted).toBe(true);
    // The next piece starts with a quote: the two make one escaped quote, so the field stays open.
    expect(csvQuoteAfter('"x', ",", head).quoted).toBe(true);
    // The next piece starts with anything else: the quote closed the field.
    expect(csvQuoteAfter(",1", ",", head).quoted).toBe(false);
    expect(csvQuoteAfter('",1', ",", head).quoted).toBe(true);
    // A real line break follows (no next piece): the final quote closes the field, as before.
    expect(csvQuoteAfter('a,"qq"', ",", CSV_LINE_START).quoted).toBe(false);
    expect(csvQuoteAfter('a,"qq"', ",", CSV_LINE_START, false)).toEqual({ quoted: false, blank: false });
  });

  it("a quoted field that closes exactly at the cut, then goes on with a separator", async () => {
    const closing = 'a,"' + "q".repeat(1996) + '"' + ",1";
    const text = ["item,note,amount", closing, "b,plain,2", "c,plain,3"].join("\n");
    const store = new MemoryDocumentStore();
    const files = createLargeFiles({ requireOwner: false, store, budget: { inlineTokens: 10 } });
    const meta = await files.ingest({ id: "c", name: "c.csv", bytes: utf8(text) });
    const stored = (await store.get("c"))!.text.split("\n");
    expect(meta.lineSplits).toEqual([3]);
    expect(stored[1]!.endsWith('"')).toBe(true);
    const t = deriveLocatorTables({ meta, text: stored.join("\n") });
    expect(t.csvReliable).toBe(true);
    expect(t.records).toEqual([{ line: 1, row: 1 }, { line: 2, row: 2 }, { line: 4, row: 3 }, { line: 5, row: 4 }]);
  });
});
