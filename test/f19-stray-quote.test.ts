// F19: a stray quote inside an unquoted CSV field (an inch mark) is a literal character, as RFC 4180
// parsers and Excel read it: it opens no quoted record, so it folds no lines into one row.
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore, type ToolResult } from "../src/index.js";
import { deriveLocatorTables } from "../src/locators.js";
import { placeOfRange } from "../src/not-shown.js";
import { utf8 } from "./fake-model.js";
import { U3_OFF, UNITS_ON, withUnitsOption } from "./u3-fixtures.js";

async function ingested(name: string, bytes: Uint8Array) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 }, keepOriginals: [] as never });
  const meta = await files.ingest({ name, bytes });
  return { meta, on: files.tools([meta], withUnitsOption(UNITS_ON)), off: files.tools([meta], withUnitsOption(U3_OFF)) };
}

// No quoted field and no quoted line break: every text line is its own spreadsheet row.
const csv = ["item,region,amount", 'ruler 12",east,10', "pen,west,5", "cup,east,7", 'ruler 6",west,3', "mug,east,4", "box,west,9"].join("\n");

describe("F19: a stray inch mark in an unquoted CSV field", () => {
  it("aggregate_table row_numbers equal the lines (each line is one row)", async () => {
    const { on, meta } = await ingested("stock.csv", utf8(csv));
    const result = await on.execute("aggregate_table", { document_id: meta.id, group_by: ["region"], metrics: ["sum:amount"] });
    const groups = result.groups as ToolResult[];
    expect(groups.length).toBe(2);
    for (const group of groups) expect(group.row_numbers).toEqual(group.lines);
  });

  it("an exact search note does not name rows folded by the stray quote", async () => {
    const { on, meta } = await ingested("stock.csv", utf8(csv));
    const result = await on.execute("search_document", { document_id: meta.id, query: ",", mode: "exact", max_results: 1 });
    // Lines 2-6 are rows 2-6: no quoted field spans lines.
    expect(String(result.note)).toContain("(rows 2–6)");
  });

  it("the locator tables give each line its own row", async () => {
    const { meta } = await ingested("stock.csv", utf8(csv));
    const t = deriveLocatorTables({ meta, text: csv });
    expect(t.csvReliable).toBe(true);
    expect(placeOfRange(t, 2, 6)).toBe("rows 2–6");
  });

  it("a real quoted line break still joins its lines into one row", async () => {
    const text = ["item,note,amount", 'a,"two', 'lines",1', 'b 3",plain,2', "c,x,3"].join("\n");
    const { meta, on } = await ingested("notes.csv", utf8(text));
    const t = deriveLocatorTables({ meta, text });
    expect(placeOfRange(t, 4, 5)).toBe("rows 3–4");
    const result = await on.execute("aggregate_table", { document_id: meta.id, group_by: ["item"], metrics: ["sum:amount"] });
    const rows = Object.fromEntries((result.groups as ToolResult[]).map((group) => [String((group.group as { item: string }).item), group.row_numbers]));
    expect(rows).toEqual({ a: [2], 'b 3"': [3], c: [4] });
  });
});
