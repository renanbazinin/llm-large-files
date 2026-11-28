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
function workbook(mode: "array" | "plain", options: { anchors: number; rows: number; from: number; step: number; zeroColumn: (index: number) => number; shuffled?: boolean; rowDown?: boolean; arrayEachRow?: boolean }): Promise<Uint8Array> {
  const parts: string[] = [`<row r="1">${Array.from({ length: 20 }, (_, index) => `<c r="${letters(options.zeroColumn(index))}1" t="inlineStr"><is><t>h${index}</t></is></c>`).join("")}</row>`];
  const anchors = Array.from({ length: options.anchors }, (_, index) => options.from + index * options.step);
  if (options.shuffled) {
    // The same columns, declared in an order of their own (a fixed seed).
    let seed = 7;
    for (let index = anchors.length - 1; index > 0; index--) {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      const other = seed % (index + 1);
      [anchors[index], anchors[other]] = [anchors[other]!, anchors[index]!];
    }
  }
  parts.push(`<row r="2">${anchors.map((column) => {
    const name = letters(column);
    return mode === "array" ? `<c r="${name}2"><f t="array" ref="${name}2:${name}1048576">1</f><v>5</v></c>` : `<c r="${name}2"><f>1</f><v>5</v></c>`;
  }).join("")}</row>`);
  const zeros = Array.from({ length: 20 }, (_, index) => `<c r="${letters(options.zeroColumn(index))}@"><v>0</v></c>`).join("");
  const order = Array.from({ length: options.rows }, (_, index) => index + 3);
  // Rows 4, 3, 5, 6, …: a single row number goes down.
  if (options.rowDown) [order[0], order[1]] = [order[1]!, order[0]!];
  for (const row of order) {
    // A one-row array formula in A:B of each row (zero in B), so the ranges that hold the row change every row.
    const first = !options.arrayEachRow ? "" : mode === "array" ? `<c r="A${row}"><f t="array" ref="A${row}:B${row}">1</f><v>5</v></c>` : `<c r="A${row}"><f>1</f><v>5</v></c>`;
    const zeroB = options.arrayEachRow ? `<c r="B${row}"><v>0</v></c>` : "";
    parts.push(`<row r="${row}">${first}${zeroB}${zeros.replaceAll("@", String(row))}</row>`);
  }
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

  it("keeps that speed once a single row number goes down", async () => {
    // Rows 4, 3, 5, …: before, from the row that goes down on, every row sorted all 4,096 ranges again.
    const shape = { anchors: 4_096, rows: 3_000, from: 100, step: 1, zeroColumn: (index: number) => index + 1, rowDown: true };
    const plain = await fastest(await workbook("plain", shape));
    const array = await fastest(await workbook("array", shape));
    expect(array.read.formulaZeros).toBeUndefined();
    expect(array.read.text).toBe(plain.read.text);
    expect(array.ms).toBeLessThan(plain.ms * 2 + 500);
  });

  it("keeps that speed when a one-row array formula comes on every row, with the long ones declared in shuffled column order", async () => {
    // 4,095 long ranges declared out of column order, and A_r:B_r on each row: before, every row
    // sorted the 4,096 ranges that hold it again.
    const shape = { anchors: 4_095, rows: 3_000, from: 100, step: 1, zeroColumn: (index: number) => index + 3, shuffled: true, arrayEachRow: true };
    const plain = await fastest(await workbook("plain", shape));
    const array = await fastest(await workbook("array", shape));
    // Column B's zero of each row is its one-row array formula's.
    expect(array.read.formulaZeros?.total).toBe(3_000);
    expect(plain.read.formulaZeros).toBeUndefined();
    expect(array.ms).toBeLessThan(plain.ms * 2 + 500);
  });
});

/**
 * A workbook with 4,096 array formulas on row 2 (column CV + i over rows 100,000 + i to
 * 900,000 - i: each with a first and last row of its own), then `rows` rows whose numbers go low and
 * high by turns (3, 500000, 4, 500001, …), so going from one row to the next crosses every first and
 * last row. Each row has a number in A (`cells: "number"`) or nothing (`<row r=".."/>`).
 */
function jumpWorkbook(mode: "array" | "plain", options: { rows: number; cells: "number" | "empty"; calculated: boolean }): Promise<Uint8Array> {
  const parts: string[] = [`<row r="1"><c r="A1" t="inlineStr"><is><t>a</t></is></c></row>`];
  parts.push(`<row r="2">${Array.from({ length: 4_096 }, (_, index) => {
    const name = letters(100 + index);
    return mode === "array" ? `<c r="${name}2"><f t="array" ref="${name}${100_000 + index}:${name}${900_000 - index}">1</f><v>5</v></c>` : `<c r="${name}2"><f>1</f><v>5</v></c>`;
  }).join("")}</row>`);
  for (let index = 0; index < options.rows; index++) {
    const row = index % 2 === 0 ? 3 + index / 2 : 500_000 + (index - 1) / 2;
    parts.push(options.cells === "empty" ? `<row r="${row}"/>` : `<row r="${row}"><c r="A${row}"><v>1</v></c></row>`);
  }
  return zip({
    "xl/workbook.xml": `<workbook ${S}><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets>${options.calculated ? '<calcPr calcId="124519" fullCalcOnLoad="1"/>' : ""}</workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships ${RELS}><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/worksheets/sheet1.xml": `<worksheet ${S}><sheetData>${parts.join("")}</sheetData></worksheet>`,
  });
}

describe("rows that jump back and forth over the first and last rows of 4,096 array formulas (xlsx3)", () => {
  // Round 3 went from one row to the next on every row once a row number went down, empty rows too,
  // and kept the ranges in a workbook not calculated when opened: 4,000 such rows took about 9 s
  // (plain formulas 0.2 s), and 60,000 timed out an ingest.
  for (const shape of [
    { rows: 4_000, cells: "number", calculated: true },
    { rows: 4_000, cells: "empty", calculated: false },
    { rows: 4_000, cells: "number", calculated: false },
  ] as const) {
    it(`reads rows with ${shape.cells === "number" ? "a number and no zero" : "nothing"}, ${shape.calculated ? "" : "not "}calculated when opened, about as fast as with plain formulas`, async () => {
      const plain = await fastest(await jumpWorkbook("plain", shape));
      const array = await fastest(await jumpWorkbook("array", shape));
      expect(array.read.formulaZeros).toBeUndefined();
      expect(array.read.text).toBe(plain.read.text);
      expect(array.ms).toBeLessThan(plain.ms * 2 + 500);
    });
  }
});
