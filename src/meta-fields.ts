// The fields of `DocumentMeta` that 0.99.15's extractors fill (`partial`, `filledCells`,
// `totalHints`, `tableJoins`, `runningLines`, `textNumberCells`, `formulaZeros`, `dateFormats`): their caps, how what an extractor
// returns is checked, and how its lines become lines of the stored text. Declared once here, so
// that each area fills its own field and none edits the plumbing. New in 0.99.15.
import type { CellList, DocumentMeta, ExtractedText, PartialRead, TableJoin, TotalHint } from "./types.js";

/** The most cells a `CellList` of the metadata lists (`filledCells`, `textNumberCells`, `formulaZeros`). */
export const MAX_META_CELLS = 4_096;
/** The most lines `totalHints`, `tableJoins` and `runningLines` list. */
export const MAX_META_LINES = 4_096;
/** The most sheets `partial` lists. */
export const MAX_PARTIAL_PARTS = 4_096;
/** The highest cell index a cell of a `CellList` may have (a row has at most 1,024 cells as a table is read). */
const MAX_CELL_INDEX = 16_383;

/** The fields an extractor may return besides its text, by the name they keep in the metadata. */
export const EXTRACTED_META_FIELDS = ["partial", "filledCells", "totalHints", "tableJoins", "runningLines", "textNumberCells", "formulaZeros", "dateFormats"] as const satisfies ReadonlyArray<keyof ExtractedText & keyof DocumentMeta>;

/** Those fields, as an extractor returns them: lines of its text, before lines are split. */
export type ExtractedMetaFields = Pick<ExtractedText, (typeof EXTRACTED_META_FIELDS)[number]>;

const isLine = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function cellListOf(given: unknown): CellList | undefined {
  if (typeof given !== "object" || given === null) return undefined;
  const { cells, total } = given as { cells?: unknown; total?: unknown };
  if (!Array.isArray(cells)) return undefined;
  const kept: Array<[number, number]> = [];
  for (const cell of cells) {
    if (!Array.isArray(cell) || cell.length !== 2 || !isLine(cell[0]) || !isCount(cell[1]) || cell[1] > MAX_CELL_INDEX) return undefined;
    if (kept.length < MAX_META_CELLS) kept.push([cell[0], cell[1]]);
  }
  const counted = isCount(total) ? Math.max(total, cells.length) : cells.length;
  return counted > 0 ? { cells: kept, total: counted } : undefined;
}

function totalHintsOf(given: unknown): TotalHint[] | undefined {
  if (!Array.isArray(given) || given.length === 0) return undefined;
  const hints: TotalHint[] = [];
  for (const hint of given.slice(0, MAX_META_LINES)) {
    const { line, kind } = (hint ?? {}) as { line?: unknown; kind?: unknown };
    if (!isLine(line) || (kind !== "formula" && kind !== "table")) return undefined;
    hints.push({ line, kind });
  }
  return hints;
}

function tableJoinsOf(given: unknown): TableJoin[] | undefined {
  if (!Array.isArray(given) || given.length === 0) return undefined;
  const joins: TableJoin[] = [];
  for (const join of given.slice(0, MAX_META_LINES)) {
    const { page, lines, flagged } = (join ?? {}) as { page?: unknown; lines?: unknown; flagged?: unknown };
    if (!isLine(page) || !Array.isArray(lines) || lines.length !== 2 || !isLine(lines[0]) || !isLine(lines[1]) || lines[1] < lines[0]) return undefined;
    if (flagged !== undefined && typeof flagged !== "boolean") return undefined;
    joins.push({ page, lines: [lines[0], lines[1]], ...(flagged ? { flagged: true } : {}) });
  }
  return joins;
}

/** Lines of the text, from 1, in order, each once (`runningLines`): cut to `MAX_META_LINES`. */
function lineListOf(given: unknown): number[] | undefined {
  if (!Array.isArray(given) || given.length === 0) return undefined;
  const lines: number[] = [];
  for (const line of given.slice(0, MAX_META_LINES)) {
    if (!isLine(line) || (lines.length > 0 && line <= lines.at(-1)!)) return undefined;
    lines.push(line);
  }
  return lines;
}

function partialOf(given: unknown): PartialRead | undefined {
  if (typeof given !== "object" || given === null) return undefined;
  const { sheets } = given as { sheets?: unknown };
  if (!Array.isArray(sheets) || sheets.length === 0) return undefined;
  const kept: PartialRead["sheets"] = [];
  for (const entry of sheets.slice(0, MAX_PARTIAL_PARTS)) {
    const { sheet, rowsRead, rowsNotRead, firstRowNotRead } = (entry ?? {}) as { sheet?: unknown; rowsRead?: unknown; rowsNotRead?: unknown; firstRowNotRead?: unknown };
    if (!isLine(sheet) || !isCount(rowsRead) || !(rowsNotRead === null || isCount(rowsNotRead)) || !(firstRowNotRead === undefined || isLine(firstRowNotRead))) return undefined;
    kept.push({ sheet, rowsRead, rowsNotRead, ...(firstRowNotRead !== undefined ? { firstRowNotRead } : {}) });
  }
  return { sheets: kept };
}

/** A workbook's custom date formats by order (`dateFormats`): two counts, not both 0. */
function dateFormatsOf(given: unknown): DocumentMeta["dateFormats"] {
  if (typeof given !== "object" || given === null) return undefined;
  const { dayFirst, monthFirst } = given as { dayFirst?: unknown; monthFirst?: unknown };
  if (!isCount(dayFirst) || !isCount(monthFirst) || dayFirst + monthFirst === 0) return undefined;
  return { dayFirst, monthFirst };
}

/**
 * The fields an extractor returned besides its text, checked: a field of another shape is left out
 * whole (an extractor of your own may return anything), and the lists are cut to their caps.
 * Empty when it returned none.
 */
export function extractedMetaFields(extracted: ExtractedText): ExtractedMetaFields {
  const partial = partialOf(extracted.partial);
  const filledCells = cellListOf(extracted.filledCells);
  const totalHints = totalHintsOf(extracted.totalHints);
  const tableJoins = tableJoinsOf(extracted.tableJoins);
  const runningLines = lineListOf(extracted.runningLines);
  const textNumberCells = cellListOf(extracted.textNumberCells);
  const formulaZeros = cellListOf(extracted.formulaZeros);
  const dateFormats = dateFormatsOf(extracted.dateFormats);
  return {
    ...(partial ? { partial } : {}),
    ...(filledCells ? { filledCells } : {}),
    ...(totalHints ? { totalHints } : {}),
    ...(tableJoins ? { tableJoins } : {}),
    ...(runningLines ? { runningLines } : {}),
    ...(textNumberCells ? { textNumberCells } : {}),
    ...(formulaZeros ? { formulaZeros } : {}),
    ...(dateFormats ? { dateFormats } : {}),
  };
}

/** Whether any of the fields holds a line of the text (all but `partial` and `dateFormats`). */
export const holdsLines = (fields: ExtractedMetaFields): boolean => fields.filledCells !== undefined || fields.totalHints !== undefined || fields.tableJoins !== undefined || fields.runningLines !== undefined || fields.textNumberCells !== undefined || fields.formulaZeros !== undefined;

/**
 * The line of the stored text where a line of the extracted text begins: moved down by the pieces
 * of the lines split at 2,000 characters before it (`continued`, the stored lines that continue a
 * split line, in order). A function of one line, for lines in any order.
 */
export function storedLineOf(continued: readonly number[] | undefined): (line: number) => number {
  if (!continued || continued.length === 0) return (line) => line;
  return (line) => {
    // The stored line is the extracted line plus the pieces before it: the first k such that the
    // k-th piece (from 0) comes after line + k.
    let low = 0;
    let high = continued.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (continued[middle]! <= line + middle) low = middle + 1;
      else high = middle;
    }
    return line + low;
  };
}

/**
 * The fields as the metadata keeps them, their lines moved to lines of the stored text. Those that
 * hold lines are left out when where the lines went is not known: the text cleaned did not keep the
 * extracted lines (`keptLines` false), or lines were split and their pieces were too many to list
 * (`wrapped` above 0, `continued` absent). `partial` and `dateFormats` hold no line, and are kept.
 */
export function storedMetaFields(fields: ExtractedMetaFields, where: { keptLines: boolean | undefined; wrapped: number; continued: readonly number[] | undefined }): ExtractedMetaFields {
  const { partial, dateFormats, ...lined } = fields;
  const unlined = { ...(partial ? { partial } : {}), ...(dateFormats ? { dateFormats } : {}) };
  const known = where.keptLines !== false && (where.wrapped === 0 || where.continued !== undefined);
  if (!known || !holdsLines(fields)) return unlined;
  const at = storedLineOf(where.continued);
  const cells = (list: CellList | undefined): CellList | undefined => list && { cells: list.cells.map(([line, column]) => [at(line), column]), total: list.total };
  const filledCells = cells(lined.filledCells);
  const textNumberCells = cells(lined.textNumberCells);
  const formulaZeros = cells(lined.formulaZeros);
  return {
    ...unlined,
    ...(filledCells ? { filledCells } : {}),
    ...(lined.totalHints ? { totalHints: lined.totalHints.map((hint) => ({ ...hint, line: at(hint.line) })) } : {}),
    ...(lined.tableJoins ? { tableJoins: lined.tableJoins.map((join) => ({ ...join, lines: [at(join.lines[0]), at(join.lines[1])] as [number, number] })) } : {}),
    ...(lined.runningLines ? { runningLines: lined.runningLines.map(at) } : {}),
    ...(textNumberCells ? { textNumberCells } : {}),
    ...(formulaZeros ? { formulaZeros } : {}),
  };
}
