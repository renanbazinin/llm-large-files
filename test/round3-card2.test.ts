// The card past the 4,096-entry cap of `textNumberCells` (round 3 of 0.99.15's rechecks): the cells
// no entry names are recorded at ingest by column and sheet (`CellList.unlistedSpans`), so only a
// column that may hold one of them loses its range and says "some may be numbers stored as text".
// A column, or a whole sheet, of real numbers past the cap keeps its range and has no flag, and
// aggregate_table gives the unlisted note only for a metric whose column may hold such a cell.
// A list without the spans (stored before, or an extractor of your own) is read as before.
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore, type CellList, type DocumentMeta } from "../src/index.js";
import { cellLookup, CellListBuilder, extractedMetaFields, storedMetaFields } from "../src/meta-fields.js";
import { profileLines, profileTables } from "../src/table-profile.js";
import { REL, RELS, S, zip } from "./xlsx-fixtures.js";

type Sheet = { name: string; data: string };
function book(sheets: Sheet[]): Promise<Uint8Array> {
  return zip({
    "xl/workbook.xml": `<workbook ${S}><sheets>${sheets.map((sheet, i) => `<sheet name="${sheet.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships ${RELS}>${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`,
    ...Object.fromEntries(sheets.map((sheet, i) => [`xl/worksheets/sheet${i + 1}.xml`, `<worksheet ${S}><sheetData>${sheet.data}</sheetData></worksheet>`])),
  });
}
const text = (value: string, ref: string) => `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${value}</t></is></c>`;
const num = (value: number, ref: string) => `<c r="${ref}"><v>${value}</v></c>`;

/**
 * Sheet "Big": 9,000 rows, Amount a text number on every odd row (4,500 cells, one entry each, so
 * past the cap) and a real number on the others, Qty real numbers only. Sheet "Small": real numbers
 * only. Sheet "Third": real numbers, and one text number ("77") past the cap.
 */
async function capped(): Promise<Uint8Array> {
  let big = `<row r="1">${text("Item", "A1")}${text("Amount", "B1")}${text("Qty", "C1")}</row>`;
  for (let r = 2; r <= 9_000; r++) big += `<row r="${r}">${text(`i${r}`, `A${r}`)}${r % 2 ? text(String(r), `B${r}`) : num(r, `B${r}`)}${num(r % 50, `C${r}`)}</row>`;
  let small = `<row r="1">${text("K", "A1")}${text("V", "B1")}</row>`;
  for (let r = 2; r <= 50; r++) small += `<row r="${r}">${text(`k${r}`, `A${r}`)}${num(r * 3, `B${r}`)}</row>`;
  let third = `<row r="1">${text("K", "A1")}${text("V", "B1")}</row>`;
  for (let r = 2; r <= 50; r++) third += `<row r="${r}">${text(`k${r}`, `A${r}`)}${r === 10 ? text("77", `B${r}`) : num(r * 3, `B${r}`)}</row>`;
  return book([{ name: "Big", data: big }, { name: "Small", data: small }, { name: "Third", data: third }]);
}

describe("the card past the cap flags only the columns that may hold unlisted text numbers", () => {
  it("keeps the range of real-number columns and sheets, and flags the column and sheet that may hold them", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const meta = await files.ingest({ name: "cap.xlsx", bytes: await capped() });
    expect(meta.textNumberCells).toMatchObject({ total: 4_500, unlisted: 404 });
    const card = profileLines(meta.tableProfile).join("\n");
    expect(card).toMatch(/Amount \(number, over 1,000 values, at least 4,096 numbers stored as text\)/);
    // Qty holds real numbers only, on the same lines as Amount's unlisted cells.
    expect(card).toContain("Qty (number, 50 values, 0 to 49)");
    // Sheet 2 lies between unlisted cells, and holds real numbers only.
    expect(card).toMatch(/Sheet 2: Small: 49 rows; K \(text, 49 values\), V \(number, 49 values, 6 to 150\)/);
    // Sheet 3's "77" is unlisted: its column may hold one.
    expect(card).toMatch(/Sheet 3: Third: 49 rows; K \(text, 49 values\), V \(number, 49 values, some may be numbers stored as text\)/);

    const tools = files.tools([meta]);
    const run = (args: Record<string, unknown>) => tools.execute("aggregate_table", { document_id: meta.id, ...args }) as Promise<Record<string, unknown>>;
    // Small's column may hold none: no unlisted note, as its card says.
    const small = await run({ table: "Small", metrics: ["sum:V"] });
    expect(small.unlisted_text_numbers_note).toBeUndefined();
    expect((small.groups as Array<Record<string, unknown>>)[0]!["sum:V"]).toBe(3_822);
    expect((await run({ table: "Third", metrics: ["sum:V"] })).unlisted_text_numbers_note).toMatch(/404 more cells/);
    expect((await run({ metrics: ["sum:Qty"] })).unlisted_text_numbers_note).toBeUndefined();
    expect((await run({ metrics: ["sum:Amount"] })).unlisted_text_numbers_note).toMatch(/404 more cells/);
  }, 60_000);
});

describe("CellList.unlistedSpans", () => {
  it("is built by column and section past the cap, and read by column", () => {
    const builder = new CellListBuilder({ spans: true });
    // 4,096 entries, one per line, in column 0 every other line.
    for (let line = 1; line <= 8_191; line += 2) builder.add(line, 0);
    builder.add(8_193, 0);
    builder.add(8_195, 0);
    builder.add(8_195, 3);
    builder.section();
    builder.add(9_000, 0);
    const list = builder.list()!;
    expect(list).toMatchObject({ total: 4_100, unlisted: 4, unlistedLines: [8_193, 9_000], unlistedSpans: [[8_193, 0, 8_195], [8_195, 3, 8_195], [9_000, 0, 9_000]] });
    const lookup = cellLookup(list)!;
    expect(lookup.mayBeUnlisted(8_194, 0)).toBe(true);
    expect(lookup.mayBeUnlisted(8_194, 1)).toBe(false);
    expect(lookup.mayBeUnlisted(8_500, 0)).toBe(false);
    expect(lookup.mayBeUnlisted(9_000, 0)).toBe(true);
    // Without a column, the lines as before.
    expect(lookup.mayBeUnlisted(8_500)).toBe(true);
    // A builder without spans, as for the other lists: none.
    const plain = new CellListBuilder();
    for (let line = 1; line <= 8_195; line += 2) plain.add(line, 0);
    expect(plain.list()!.unlistedSpans).toBeUndefined();
  });

  it("is checked as an extractor returns it, and moved to the lines of the stored text", () => {
    const cells: CellList["cells"] = [[1, 0]];
    const given = { cells, total: 3, unlisted: 2, unlistedLines: [5, 9], unlistedSpans: [[5, 1, 5], [9, 2, 9]] } as CellList;
    expect(extractedMetaFields({ text: "", textNumberCells: given }).textNumberCells).toEqual(given);
    // A span of another shape leaves the spans out, and the list is read by its lines.
    for (const unlistedSpans of [[[5, 1]], [[9, 1, 5]], [[0, 1, 5]], "x", [[5, -1, 5]]]) {
      const checked = extractedMetaFields({ text: "", textNumberCells: { ...given, unlistedSpans } as unknown as CellList }).textNumberCells;
      expect(checked).toEqual({ cells, total: 3, unlisted: 2, unlistedLines: [5, 9] });
    }
    // Without lines of its own, spans say nothing: left out.
    const { unlistedLines: _, ...noLines } = given;
    expect(extractedMetaFields({ text: "", textNumberCells: noLines as CellList }).textNumberCells?.unlistedSpans).toBeUndefined();
    // Line 3 was split in two pieces: the lines below it move down by one.
    const stored = storedMetaFields({ textNumberCells: given }, { keptLines: true, wrapped: 1, continued: [4] });
    expect(stored.textNumberCells).toEqual({ cells, total: 3, unlisted: 2, unlistedLines: [6, 10], unlistedSpans: [[6, 1, 6], [10, 2, 10]] });
  });

  it("leaves a stored list without spans read by its lines, as before", async () => {
    const lines = ["## Sheet 1: Ledger", "Columns: A Account | B Amount | C Note", "Row 1: | Account | Amount | Note |"];
    for (let row = 2; row <= 21; row++) lines.push(`Row ${row}: | acct${row} | ${5 + (row % 7)} | ${row} |`);
    const list = { cells: [[4, 1]], total: 3, unlisted: 2, unlistedLines: [10, 23] };
    const card = async (textNumberCells: object) => profileLines(await profileTables(lines, "xlsx", undefined, { format: "xlsx", textNumberCells } as unknown as DocumentMeta)).join("\n");
    expect(await card(list)).toMatch(/Note \(number, \d+ values, some may be numbers stored as text\)/);
    // With spans naming Amount only, Note keeps its range.
    const spanned = await card({ ...list, unlistedSpans: [[10, 1, 23]] });
    expect(spanned).toMatch(/Amount \(number, \d+ values, at least 1 number stored as text\)/);
    expect(spanned).toMatch(/Note \(number, \d+ values, 2 to 21\)/);
  });
});
