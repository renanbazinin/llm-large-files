// The array formulas of a sheet (0.99.15) held to the clock: a cached zero is looked up among the
// ranges kept by a binary search over the ranges that hold its row, not one by one (decision round
// of Nov 28, xlsx-perf 1). A workbook of 4,096 array formulas made every cached zero cost 4,096
// checks: 170,000 rows of zeros took more than the 2 minutes of an ingest, where plain formulas
// took 34 s.
import { describe, expect, it } from "vitest";
import { read, REL, RELS, S, zip } from "../xlsx-fixtures.js";

const letters = (column: number) => {
  let name = "";
  for (let left = column; left > 0; left = Math.floor((left - 1) / 26)) name = String.fromCharCode(65 + ((left - 1) % 26)) + name;
  return name;
};

/**
 * A workbook calculated on opening, with `anchors` formulas on row 2 from column `from` (every
 * `step` columns), as array formulas down to Excel's last row or as plain ones, and `rows` rows of
 * 20 cached zeros in the columns `zeroColumn(0..19)`.
 */
function workbook(mode: "array" | "plain", options: { anchors: number; rows: number; from: number; step: number; zeroColumn: (index: number) => number }): Promise<Uint8Array> {
  const parts: string[] = [`<row r="1">${Array.from({ length: 20 }, (_, index) => `<c r="${letters(options.zeroColumn(index))}1" t="inlineStr"><is><t>h${index}</t></is></c>`).join("")}</row>`];
  parts.push(`<row r="2">${Array.from({ length: options.anchors }, (_, index) => {
    const name = letters(options.from + index * options.step);
    return mode === "array" ? `<c r="${name}2"><f t="array" ref="${name}2:${name}1048576">1</f><v>5</v></c>` : `<c r="${name}2"><f>1</f><v>5</v></c>`;
  }).join("")}</row>`);
  const zeros = Array.from({ length: 20 }, (_, index) => `<c r="${letters(options.zeroColumn(index))}@"><v>0</v></c>`).join("");
  for (let row = 3; row < options.rows + 3; row++) parts.push(`<row r="${row}">${zeros.replaceAll("@", String(row))}</row>`);
  return zip({
    "xl/workbook.xml": `<workbook ${S}><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets><calcPr calcId="124519" fullCalcOnLoad="1"/></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships ${RELS}><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/worksheets/sheet1.xml": `<worksheet ${S}><sheetData>${parts.join("")}</sheetData></worksheet>`,
  });
}

/** The fastest of two reads of `bytes`, in ms, and what the last read gave. */
async function fastest(bytes: Uint8Array) {
  let best = Infinity;
  let read1: Awaited<ReturnType<typeof read>> | undefined;
  for (let run = 0; run < 2; run++) {
    const started = performance.now();
    read1 = await read(bytes);
    best = Math.min(best, performance.now() - started);
  }
  return { ms: best, read: read1! };
}

describe("the cached zeros of a sheet that keeps 4,096 array formulas (xlsx-perf 1)", () => {
  it("reads zeros outside every range about as fast as with plain formulas", async () => {
    // The ranges are in columns CV onward, the zeros in A:T: before, each zero was checked against
    // all 4,096 ranges (5 times slower than plain formulas at this size, 3.6 times at 20,000 rows).
    const shape = { anchors: 4_096, rows: 3_000, from: 100, step: 1, zeroColumn: (index: number) => index + 1 };
    const plain = await fastest(await workbook("plain", shape));
    const array = await fastest(await workbook("array", shape));
    expect(array.read.formulaZeros).toBeUndefined();
    expect(array.read.text).toBe(plain.read.text);
    expect(array.ms).toBeLessThan(plain.ms * 2 + 500);
  });

  it("reads zeros between the ranges, in the columns they span, about as fast as with plain formulas", async () => {
    // The ranges in every second column from B, the zeros in the columns between them: inside the
    // columns the ranges span, in none of them. One zero cell in each row is inside a range.
    const shape = { anchors: 4_096, rows: 3_000, from: 2, step: 2, zeroColumn: (index: number) => (index === 0 ? 2 : 1 + index * 2) };
    const plain = await fastest(await workbook("plain", shape));
    const array = await fastest(await workbook("array", shape));
    // Column B's zero of each row is the array formula's.
    expect(array.read.formulaZeros?.total).toBe(3_000);
    expect(plain.read.formulaZeros).toBeUndefined();
    expect(array.ms).toBeLessThan(plain.ms * 2 + 500);
  });
});
