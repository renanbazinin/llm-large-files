// F24: the NOT-READ-WORDS note cuts long headings as the `section` field of a hit is cut (80 characters).
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore } from "../src/index.js";
import { utf8 } from "./fake-model.js";
import { U3_OFF, UNITS_ON, withUnitsOption } from "./u3-fixtures.js";

describe("F24", () => {
  it("cuts long headings in the not-read words like the section field", async () => {
    const headingA = "Alpha ".repeat(300).trim();
    const headingB = "Bravo ".repeat(300).trim();
    const text = [`# ${headingA}`, "", "The fee one.", "The fee two.", "Some text.", "", `# ${headingB}`, "", "More text.", "The fee three."].join("\n");
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const meta = await files.ingest({ name: "long-headings.md", bytes: utf8(text) });
    const tools = files.tools([meta], withUnitsOption(UNITS_ON));
    const args = { document_id: meta.id, query: "fee", mode: "exact", max_results: 1 };
    const result = await tools.execute("search_document", args);
    const note = String(result.note);
    expect(note.length).toBeLessThan(400);
    expect(note).toContain(`(from ${JSON.stringify(headingA.slice(0, 80))} to ${JSON.stringify(headingB.slice(0, 80))})`);
    // With a room of 3,000 characters, the u3-on note keeps both matches, as the u3-off note does.
    const off = files.tools([meta], withUnitsOption(U3_OFF));
    const roomy = (t: typeof tools) => t.executeWithFiles("search_document", args, { maxResultCharacters: 3000 }).then((out) => out.result);
    const [onCut, offCut] = await Promise.all([roomy(tools), roomy(off)]);
    expect((onCut.matches as unknown[]).length).toBe((offCut.matches as unknown[]).length);
  });
});
