// F20: the u3 stand-in of a read that crosses a sheet boundary does not describe rows of two sheets
// as rows of the first sheet: each sheet's rows are named apart.
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore } from "../src/index.js";
import { stubResultFor } from "../src/evidence.js";
import { ALL_UNITS_ON, withUnits, type Units } from "../src/units.js";
import type { ToolOptions } from "../src/library.js";
import { book, SALES_BOOK } from "./workbook-fixtures.js";

const U2_OFF: Units = Object.freeze({ ...ALL_UNITS_ON, u2: false });

async function readAndStub(bytes: Uint8Array, start_line: number, end_line: number, units: Units = ALL_UNITS_ON) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const doc = await files.ingest({ id: "sales", name: "sales.xlsx", bytes });
  const call = { id: "c1", name: "read_document", args: { document_id: doc.id, start_line, end_line } };
  const result = await files.tools([doc], withUnits<ToolOptions>({}, units)).execute("read_document", call.args);
  return { result, stub: stubResultFor(call, result, true, units)! };
}

const sales = { name: "Sales", rows: Array.from({ length: 41 }, (_, i): [number, Array<string | number>] => [i + 1, i === 0 ? ["Region", "Amount"] : [`R${i + 1}`, i]]) };
const costs = { name: "Costs", rows: Array.from({ length: 5 }, (_, i): [number, Array<string | number>] => [i + 1, [`C${i + 1}`, i]]) };

describe("F20: stand-in rows of a read crossing sheets", () => {
  it("SALES_BOOK read lines 1-21 (three sheets)", async () => {
    const { result, stub } = await readAndStub(await book(SALES_BOOK), 1, 21);
    expect(String(result.text)).toContain("## Sheet 2: East");
    expect(stub.rows).toBeUndefined();
    expect(stub.rows_shown).toEqual([
      { section: "Sheet 1: Sales", rows: "1-8" },
      { section: "Sheet 2: East", rows: "1-2" },
      { section: "Sheet 3: 2", rows: "1-3" },
    ]);
  });

  it("Sales rows 1-41 then Costs 1-5, read crossing into Costs", async () => {
    const { result, stub } = await readAndStub(await book([sales, costs]), 20, 51);
    expect(String(result.text)).toContain("## Sheet 2: Costs");
    expect(stub.section).toBe("Sheet 1: Sales");
    expect(stub.rows).toBeUndefined();
    expect(stub.rows_shown).toEqual([{ section: "Sheet 1: Sales", rows: "18-41" }, { section: "Sheet 2: Costs", rows: "1-5" }]);
  });

  it("the same with u2 off (numbered lines)", async () => {
    const { result, stub } = await readAndStub(await book([sales, costs]), 20, 51, U2_OFF);
    expect(String(result.text)).toMatch(/^\d+\| ## Sheet 2: Costs$/m);
    expect(stub.rows).toBeUndefined();
    expect(stub.rows_shown).toEqual([{ section: "Sheet 1: Sales", rows: "18-41" }, { section: "Sheet 2: Costs", rows: "1-5" }]);
  });

  it("a read inside one sheet keeps its rows range", async () => {
    const { stub } = await readAndStub(await book([sales, costs]), 10, 20);
    expect(stub.section).toBe("Sheet 1: Sales");
    expect(stub.rows).toMatch(/^\d+-\d+$/);
    expect(stub.rows_shown).toBeUndefined();
  });
});

describe("F20: a read whose only rows are of a later sheet", () => {
  it("names that sheet with its rows, not the sheet the read starts in", async () => {
    const call = { name: "read_document", args: { document_id: "doc_wb", start_line: 9, end_line: 12 } };
    const result = { document: "wb.xlsx", lines: "9-12", section: "Sheet 1: Sales", total_lines: 20, text: "AutoFilter: on\n## Sheet 2: Costs\nRow 1: | C1 | 0 |\nRow 2: | C2 | 1 |" };
    const stub = stubResultFor(call, result, true, ALL_UNITS_ON)!;
    expect(stub.rows).toBeUndefined();
    expect(stub.rows_shown).toEqual([{ section: "Sheet 2: Costs", rows: "1-2" }]);
  });
});
