// F40: the u3 stand-in reads `rows` only out of workbook row lines ("Row R: |", the cell bar), never
// out of a text file whose lines start "Row 12:".
import { describe, expect, it } from "vitest";
import { stubResult } from "../src/evidence.js";

describe("stand-in of a read of a non-workbook", () => {
  it("has no rows field for a text file whose lines start 'Row N:'", () => {
    const call = { name: "read_document", args: { document_id: "doc_minutes", start_line: 1, end_line: 3 } };
    const result = { document: "minutes.txt", lines: "1-3", total_lines: 3, text: "1| Seating plan\n2| Row 12: Dana, Avi\n3| Row 14: Noa" };
    const stub = stubResult(call, result, true)!;
    expect(stub.dropped).toBe(true);
    expect(stub.lines).toBe("1-3");
    expect(stub.rows).toBeUndefined();
  });

  it("keeps rows for workbook row lines, numbered or not", () => {
    const call = { name: "read_document", args: { document_id: "doc_wb", start_line: 3, end_line: 4 } };
    const plain = stubResult(call, { document: "wb.xlsx", lines: "3-4", total_lines: 9, text: "Row 2: | a | 1 |\nRow 3: | b | 2 |" }, true)!;
    const numbered = stubResult(call, { document: "wb.xlsx", lines: "3-4", total_lines: 9, text: "3| Row 2: | a | 1 |\n4| Row 3 (hidden): | b | 2 |" }, true)!;
    expect(plain.rows).toBe("2-3");
    expect(numbered.rows).toBe("2-3");
  });
});
