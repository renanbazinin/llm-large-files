// The array formulas of a sheet, round 4 (group xlsx3, the recheck of xlsx2): once a row number goes
// down, going from one row to the next waits for the row's first cached zero, and a workbook not
// calculated when opened keeps no range at all. A row without a cached zero, or with a number or
// nothing in it, costs nothing (the timing of it is in test/timing/decide-xlsx-perf.timing.test.ts).
// These tests hold the zeros found to what they were: cell by cell, with rows that jump back and
// forth, rows with no zero, empty rows, and ranges that start on such rows.
import { describe, expect, it } from "vitest";
import { read, REL, RELS, S, zip } from "./xlsx-fixtures.js";

const letters = (column: number) => {
  let name = "";
  for (let left = column; left > 0; left = Math.floor((left - 1) / 26)) name = String.fromCharCode(65 + ((left - 1) % 26)) + name;
  return name;
};
const text = (value: string, at: string) => `<c r="${at}" t="inlineStr"><is><t>${value}</t></is></c>`;
const num = (value: number, at: string) => `<c r="${at}"><v>${value}</v></c>`;
const array = (at: string, ref: string, value = 5) => `<c r="${at}"><f t="array" ref="${ref}">1</f><v>${value}</v></c>`;

/** A workbook of one sheet (its `<sheetData>`), calculated when opened, or not. */
const book = (sheet: string, calculated = true) => zip({
  "xl/workbook.xml": `<workbook ${S}><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets>${calculated ? '<calcPr calcId="124519" fullCalcOnLoad="1"/>' : ""}</workbook>`,
  "xl/_rels/workbook.xml.rels": `<Relationships ${RELS}><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
  "xl/worksheets/sheet1.xml": `<worksheet ${S}><sheetData>${sheet}</sheetData></worksheet>`,
});

/** The lines and columns (from 0) of the cached zeros left out, one by one. */
const zeroCells = (list: { cells: Array<[number, number] | [number, number, number]> } | undefined) =>
  (list?.cells ?? []).flatMap((cell) => Array.from({ length: (cell.length === 3 ? cell[2] : cell[0]) - cell[0] + 1 }, (_, at) => `${cell[0] + at}:${cell[1]}`)).sort();

/** A small generator of numbers from a seed, for the same workbooks on every run. */
function random(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * below);
  };
}

type Range = { top: number; left: number; bottom: number; right: number };

/**
 * A sheet of rows 2-61 by 10 columns, with array formulas over ranges of its rows and columns, the
 * rows written in the `order` given ("jump": low and high row numbers by turns). Some rows have only
 * numbers other than 0 (no cached zero to look up), and some are empty (`<row r=".."/>`); a range
 * may start on either. The zeros that hold a formula's are worked out one cell at a time: a zero
 * whose cell an array range holds, among the ranges whose first cell was written before it.
 */
function sheetOf(seed: number, order: "jump" | "shuffled" | "pairs") {
  const next = random(seed);
  const columns = 10;
  const rowNumbers = Array.from({ length: 60 }, (_, index) => index + 2);
  const ranges = new Map<string, Range>();
  for (let count = 0; count < 16; count++) {
    const top = rowNumbers[next(rowNumbers.length)]!;
    const left = 1 + next(columns);
    ranges.set(`${left}:${top}`, { top, left, bottom: Math.min(61, top + next(25)), right: Math.min(columns, left + next(3)) });
  }
  let written = [...rowNumbers];
  if (order === "jump") written = rowNumbers.slice(0, 30).flatMap((low, index) => [low, rowNumbers[59 - index]!]);
  if (order === "shuffled") for (let index = written.length - 1; index > 0; index--) {
    const other = next(index + 1);
    [written[index], written[other]] = [written[other]!, written[index]!];
  }
  if (order === "pairs") for (let index = 0; index + 1 < written.length; index += 2) [written[index], written[index + 1]] = [written[index + 1]!, written[index]!];
  const rows = [`<row r="1">${Array.from({ length: columns }, (_, index) => text(`h${index}`, `${letters(index + 1)}1`)).join("")}</row>`];
  const known: Range[] = [];
  const expected: string[] = [];
  let line = 4;
  for (const row of written) {
    // 0: zeros; 1: numbers other than 0 only; 2: empty (unless a range starts on it).
    const kind = next(4) === 0 ? 1 : next(5) === 0 ? 2 : 0;
    const cells: string[] = [];
    let zeros: number[] = [];
    for (let column = 1; column <= columns; column++) {
      const at = `${letters(column)}${row}`;
      const range = ranges.get(`${column}:${row}`);
      if (range) {
        cells.push(array(at, `${at}:${letters(range.right)}${range.bottom}`));
        known.push(range);
        continue;
      }
      if (kind === 2) continue;
      cells.push(num(kind === 1 ? 1 + column : 0, at));
      if (kind === 0 && known.some((held) => held.top <= row && row <= held.bottom && held.left <= column && column <= held.right)) zeros.push(column - 1);
    }
    if (cells.length === 0) {
      rows.push(`<row r="${row}"/>`);
      continue;
    }
    rows.push(`<row r="${row}">${cells.join("")}</row>`);
    expected.push(...zeros.map((column) => `${line}:${column}`));
    zeros = [];
    line++;
  }
  return { sheet: rows.join(""), expected: expected.sort() };
}

describe("the zeros of array formulas when going from row to row waits for a cached zero (xlsx3)", () => {
  for (const order of ["jump", "shuffled", "pairs"] as const) {
    it(`finds the formula's zeros cell by cell, rows ${order}, with rows of no zero and empty rows`, async () => {
      for (let seed = 1; seed <= 16; seed++) {
        const { sheet, expected } = sheetOf(seed * 11 + order.length, order);
        const { formulaZeros } = await read(await book(sheet));
        expect(zeroCells(formulaZeros), `seed ${seed}`).toEqual(expected);
      }
    });
  }

  it("takes in a range that starts on a row with no zero, after rows that jumped over it", async () => {
    // Rows 3, 50, 4 (down), then 40 with no zero but the first cell of B40:B60, then 45 with no zero,
    // then 55 with a zero in B (in the range), then 10 with a zero in B (outside it).
    const rows = [
      `<row r="1">${text("a", "A1")}${text("b", "B1")}</row>`,
      `<row r="3">${num(1, "A3")}</row>`,
      `<row r="50">${num(1, "A50")}</row>`,
      `<row r="4">${num(1, "A4")}</row>`,
      `<row r="40">${num(1, "A40")}${array("B40", "B40:B60")}</row>`,
      `<row r="45">${num(1, "A45")}</row>`,
      `<row r="55">${num(1, "A55")}${num(0, "B55")}</row>`,
      `<row r="10">${num(1, "A10")}${num(0, "B10")}</row>`,
    ];
    const { formulaZeros } = await read(await book(rows.join("")));
    // Heading, Columns line, then rows 3, 50, 4, 40, 45, 55: row 55 is line 9.
    expect(zeroCells(formulaZeros)).toEqual(["9:1"]);
  });
});

describe("a workbook not calculated when opened (xlsx3)", () => {
  it("shows the zeros of an array formula's cells as numbers, rows in order or jumping", async () => {
    for (const rowsWritten of [[3, 4, 5, 6], [3, 60, 4, 61, 5]]) {
      const rows = [`<row r="1">${text("a", "A1")}${text("b", "B1")}</row>`, `<row r="2">${num(1, "A2")}${array("B2", "B2:B100")}</row>`];
      for (const row of rowsWritten) rows.push(`<row r="${row}">${num(1, `A${row}`)}${num(0, `B${row}`)}</row>`);
      const sheet = rows.join("");
      const plain = await read(await book(sheet, false));
      expect(plain.formulaZeros).toBeUndefined();
      expect(plain.text).not.toContain("=1");
      // Calculated when opened, the same sheet takes the zeros for the formula's.
      const calculated = await read(await book(sheet));
      expect(calculated.formulaZeros?.total).toBe(rowsWritten.filter((row) => row <= 100).length);
    }
  });
});
