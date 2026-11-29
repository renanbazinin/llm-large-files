// F22: the gap words of a document name a clause range only when the clauses between its ends run
// in order under one heading: never from the two end lines' numbers alone.
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore } from "../src/index.js";
import { deriveLocatorTables } from "../src/locators.js";
import { placeOfRange } from "../src/not-shown.js";
import { utf8 } from "./fake-model.js";
import { contract } from "./u3-fixtures.js";

async function tablesOf(name: string, text: string) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const meta = await files.ingest({ name, bytes: utf8(text) });
  return deriveLocatorTables({ meta, text });
}

const restart = ["## Payments", "1. a fee", "2. b fee", "3. c fee", "Other list:", "1. x fee", "2. y fee", "(b) z fee", "9. last fee"].join("\n");
const preamble = ["1. pre fee", "2. pre fee", "3. pre fee", "## Payments", "1. a fee", "2. b fee", "3. c fee", "4. d fee", "5. e fee"].join("\n");

describe("F22 gap words of a document", () => {
  it("a gap whose two ends both start '2.' across a restarted list names the heading only", async () => {
    expect(placeOfRange(await tablesOf("restart.md", restart), 3, 7)).toBe("Payments");
  });

  it("a gap from '2.' to '(b)' names the heading only", async () => {
    expect(placeOfRange(await tablesOf("restart.md", restart), 3, 8)).toBe("Payments");
  });

  it("a gap from a preamble clause into a headed section gives no words", async () => {
    expect(placeOfRange(await tablesOf("preamble.md", preamble), 2, 8)).toBeUndefined();
  });

  it("clauses in order under one heading keep their range", async () => {
    // contract(10): lines 5-14 are clauses 1-10 under "Payments".
    expect(placeOfRange(await tablesOf("contract.md", contract(10)), 6, 12)).toBe("Payments · clauses 2–8");
    expect(placeOfRange(await tablesOf("restart.md", restart), 2, 4)).toBe("Payments · clauses 1–3");
    expect(placeOfRange(await tablesOf("restart.md", restart), 3, 3)).toBe("Payments · clause 2");
  });
});

describe("F22 end to end: the search note the model reads", () => {
  it("names no wrong clause range", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const m1 = await files.ingest({ name: "restart.md", bytes: utf8(restart) });
    const m2 = await files.ingest({ name: "preamble.md", bytes: utf8(preamble) });
    const tools = files.tools([m1, m2]);
    const n1 = String((await tools.execute("search_document", { document_id: m1.id, query: "fee", mode: "exact", max_results: 1 })).note);
    const n2 = String((await tools.execute("search_document", { document_id: m2.id, query: "fee", mode: "exact", max_results: 1 })).note);
    expect(n1).toContain("The 5 in between (Payments) are not shown");
    expect(n2).toContain("The 6 in between are not shown");
  });
});
