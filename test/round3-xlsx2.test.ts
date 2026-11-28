// The array formulas of a sheet, round 3 (decisions of Nov 28 after the 0.99.15 build's second
// review; group xlsx2, the recheck of xlsx-perf):
// - the ranges that hold the row being read are kept by column as rows come and go, both while row
//   numbers go up and once one goes down: no row sorts all of them again (the timing of it is in
//   test/timing/decide-xlsx-perf.timing.test.ts);
// - once a row number goes down, the ranges remembered as done do not count toward the 4,096 cap:
//   only those still active or to come at that point, and those added after.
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

/** A workbook of one sheet (its `<sheetData>`), calculated when opened. */
const book = (sheet: string) => zip({
  "xl/workbook.xml": `<workbook ${S}><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets><calcPr calcId="124519" fullCalcOnLoad="1"/></workbook>`,
  "xl/_rels/workbook.xml.rels": `<Relationships ${RELS}><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
  "xl/worksheets/sheet1.xml": `<worksheet ${S}><sheetData>${sheet}</sheetData></worksheet>`,
});

/** The lines and columns (from 0) of the cached zeros left out, one by one. */
const zeroCells = (list: { cells: Array<[number, number] | [number, number, number]> } | undefined) =>
  (list?.cells ?? []).flatMap((cell) => Array.from({ length: (cell.length === 3 ? cell[2] : cell[0]) - cell[0] + 1 }, (_, at) => `${cell[0] + at}:${cell[1]}`)).sort();

describe("the 4,096 cap once a row number goes down (xlsx2 3)", () => {
  it("counts only the ranges active or to come at that point, and those added after (variants case cap-after-ooo)", async () => {
    // 5,000 one-row arrays B_r:C_r with a zero in C on rows 2-5001, then row 5003, then row 5002,
    // then D6000:D6002 with zeros in D6001 and D6002. Before, the 5,000 remembered done ranges
    // filled the cap, and D6001/D6002 were taken for real zeros (5,000 in all).
    const rows = [`<row r="1">${["a", "b", "c", "d"].map((value, index) => text(value, `${letters(index + 1)}1`)).join("")}</row>`];
    for (let row = 2; row <= 5001; row++) rows.push(`<row r="${row}">${num(1, `A${row}`)}${array(`B${row}`, `B${row}:C${row}`)}${num(0, `C${row}`)}</row>`);
    rows.push(`<row r="5003">${num(1, "A5003")}</row>`, `<row r="5002">${num(1, "A5002")}</row>`);
    rows.push(`<row r="6000">${num(1, "A6000")}${array("D6000", "D6000:D6002")}</row>`);
    rows.push(`<row r="6001">${num(1, "A6001")}${num(0, "D6001")}</row>`, `<row r="6002">${num(1, "A6002")}${num(0, "D6002")}</row>`);
    const { formulaZeros } = await read(await book(rows.join("")));
    expect(formulaZeros?.total).toBe(5_002);
    // Heading, Columns line, then the rows in the order written: row 6001 is the 5,005th.
    expect(zeroCells(formulaZeros).filter((cell) => cell.endsWith(":3"))).toEqual(["5007:3", "5008:3"]);
  });

  it("still keeps no more than 4,096 added after that point", async () => {
    // Row 3 then row 2 (down), then 4,100 one-row arrays B_r:C_r with a zero in C: the first 4,096 are kept.
    const rows = [`<row r="1">${text("a", "A1")}${text("b", "B1")}${text("c", "C1")}</row>`, `<row r="3">${num(1, "A3")}</row>`, `<row r="2">${num(1, "A2")}</row>`];
    for (let row = 4; row < 4 + 4_100; row++) rows.push(`<row r="${row}">${num(1, `A${row}`)}${array(`B${row}`, `B${row}:C${row}`)}${num(0, `C${row}`)}</row>`);
    const { formulaZeros } = await read(await book(rows.join("")));
    expect(formulaZeros?.total).toBe(4_096);
  });
});

/** A small generator of numbers from a seed, for the same workbooks on every run. */
function random(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * below);
  };
}

/**
 * A sheet of `rowCount` rows (2 on) by 12 columns, with array formulas over ranges of its rows and
 * columns (overlapping at times), the rows written in the `order` given; and which of its zeros
 * hold a formula's, worked out one cell at a time: a zero whose cell an array range holds, among
 * the ranges whose first cell was written before it.
 */
function sheetOf(seed: number, order: "up" | "shuffled" | "pairs" | "reversed") {
  const next = random(seed);
  const columns = 12;
  const rowNumbers = Array.from({ length: 40 }, (_, index) => index + 2);
  const ranges = new Map<string, { top: number; left: number; bottom: number; right: number }>();
  for (let count = 0; count < 14; count++) {
    const top = rowNumbers[next(rowNumbers.length)]!;
    const left = 1 + next(columns);
    const range = { top, left, bottom: Math.min(41, top + next(15)), right: Math.min(columns, left + next(3)) };
    ranges.set(`${left}:${top}`, range);
  }
  const written = [...rowNumbers];
  if (order === "shuffled") for (let index = written.length - 1; index > 0; index--) {
    const other = next(index + 1);
    [written[index], written[other]] = [written[other]!, written[index]!];
  }
  if (order === "pairs") for (let index = 0; index + 1 < written.length; index += 2) [written[index], written[index + 1]] = [written[index + 1]!, written[index]!];
  if (order === "reversed") written.reverse();
  const rows = [`<row r="1">${Array.from({ length: columns }, (_, index) => text(`h${index}`, `${letters(index + 1)}1`)).join("")}</row>`];
  const known: Array<{ top: number; left: number; bottom: number; right: number }> = [];
  const expected: string[] = [];
  for (const [index, row] of written.entries()) {
    const cells: string[] = [];
    for (let column = 1; column <= columns; column++) {
      const at = `${letters(column)}${row}`;
      const range = ranges.get(`${column}:${row}`);
      if (range) {
        cells.push(array(at, `${at}:${letters(range.right)}${range.bottom}`));
        known.push(range);
        continue;
      }
      cells.push(num(0, at));
      if (known.some((held) => held.top <= row && row <= held.bottom && held.left <= column && column <= held.right)) expected.push(`${index + 4}:${column - 1}`);
    }
    rows.push(`<row r="${row}">${cells.join("")}</row>`);
  }
  return { sheet: rows.join(""), expected: expected.sort() };
}

describe("the zeros of array formulas, with rows in order and out of it (xlsx2 1, 2)", () => {
  for (const order of ["up", "shuffled", "pairs", "reversed"] as const) {
    it(`finds the formula's zeros cell by cell, rows ${order}`, async () => {
      for (let seed = 1; seed <= 12; seed++) {
        const { sheet, expected } = sheetOf(seed * 7 + order.length, order);
        const { formulaZeros } = await read(await book(sheet));
        expect(zeroCells(formulaZeros), `seed ${seed}`).toEqual(expected);
      }
    });
  }
});
