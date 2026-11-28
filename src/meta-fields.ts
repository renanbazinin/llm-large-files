// The fields of `DocumentMeta` that 0.99.15's extractors fill (`partial`, `filledCells`,
// `totalHints`, `tableJoins`, `runningLines`, `tableGaps`, `textNumberCells`, `formulaZeros`, `dateFormats`): their caps, how what an extractor
// returns is checked, and how its lines become lines of the stored text. Declared once here, so
// that each area fills its own field and none edits the plumbing. New in 0.99.15.
import type { CellList, DocumentMeta, ExtractedText, PartialRead, TableJoin, TotalHint } from "./types.js";

/** The most cells a `CellList` of the metadata lists (`filledCells`, `textNumberCells`, `formulaZeros`). */
export const MAX_META_CELLS = 4_096;
/** The most lines `totalHints`, `tableJoins`, `runningLines` and `tableGaps` list. */
export const MAX_META_LINES = 4_096;
/** The most sheets `partial` lists. */
export const MAX_PARTIAL_PARTS = 4_096;
/** The highest cell index a cell of a `CellList` may have (a row has at most 1,024 cells as a table is read). */
const MAX_CELL_INDEX = 16_383;

/** The fields an extractor may return besides its text, by the name they keep in the metadata. */
export const EXTRACTED_META_FIELDS = ["partial", "filledCells", "totalHints", "tableJoins", "runningLines", "tableGaps", "textNumberCells", "formulaZeros", "dateFormats"] as const satisfies ReadonlyArray<keyof ExtractedText & keyof DocumentMeta>;

/** Those fields, as an extractor returns them: lines of its text, before lines are split. */
export type ExtractedMetaFields = Pick<ExtractedText, (typeof EXTRACTED_META_FIELDS)[number]>;

const isLine = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** Two lines, the first not after the last (`CellList.unlistedLines`); undefined for anything else. */
const linesOf = (given: unknown): [number, number] | undefined => (Array.isArray(given) && given.length === 2 && isLine(given[0]) && isLine(given[1]) && given[0] <= given[1] ? [given[0], given[1]] : undefined);

function cellListOf(given: unknown): CellList | undefined {
  if (typeof given !== "object" || given === null) return undefined;
  const { cells, total, unlisted, unlistedLines } = given as { cells?: unknown; total?: unknown; unlisted?: unknown; unlistedLines?: unknown };
  if (!Array.isArray(cells)) return undefined;
  const kept: CellList["cells"] = [];
  /** The cells the entries kept name, and those of the entries left out past the cap, with their first and last line. */
  let listed = 0;
  let cut = 0;
  let cutFirst = Infinity;
  let cutLast = 0;
  for (const cell of cells) {
    if (!Array.isArray(cell) || (cell.length !== 2 && cell.length !== 3) || !isLine(cell[0]) || !isCount(cell[1]) || cell[1] > MAX_CELL_INDEX) return undefined;
    if (cell.length === 3 && (!isLine(cell[2]) || cell[2] < cell[0])) return undefined;
    const size = cell.length === 3 ? cell[2] - cell[0] + 1 : 1;
    if (kept.length < MAX_META_CELLS) {
      kept.push(cell.length === 3 ? [cell[0], cell[1], cell[2]] : [cell[0], cell[1]]);
      listed += size;
    } else {
      cut += size;
      cutFirst = Math.min(cutFirst, cell[0]);
      cutLast = Math.max(cutLast, cell.length === 3 ? cell[2] : cell[0]);
    }
  }
  const counted = isCount(total) ? Math.max(total, listed + cut, isCount(unlisted) ? listed + cut + unlisted : 0) : listed + cut;
  // Every cell counted that no kept entry names.
  const left = counted - listed;
  // Where those cells are: the lines the list gave for its own, and those of the entries cut here.
  // Unknown when it gave none for cells of its own; then the lookup takes every line from the last entry's on.
  const stated = linesOf(unlistedLines);
  const own = left - cut;
  const lines: [number, number] | undefined = own > 0 && !stated ? undefined : cut > 0 ? [Math.min(stated?.[0] ?? Infinity, cutFirst), Math.max(stated?.[1] ?? 0, cutLast)] : stated;
  return counted > 0 ? { cells: kept, total: counted, ...(left > 0 ? { unlisted: left, ...(lines ? { unlistedLines: lines } : {}) } : {}) } : undefined;
}

/**
 * Builds a `CellList` in the order of the text: a cell on the line after the last one of the same
 * column extends that run, and past `MAX_META_CELLS` entries the cells are only counted, with the
 * first and last line of those (`unlistedLines`). A run still grows past the cap: what it names is
 * exact, and the cells of other columns below its end are within `unlistedLines`.
 */
export class CellListBuilder {
  private readonly cells: CellList["cells"] = [];
  /** The entry of each column's last cell. */
  private readonly lastOf = new Map<number, number>();
  private total = 0;
  private unlisted = 0;
  private firstUnlisted = 0;
  private lastUnlisted = 0;

  add(line: number, column: number): void {
    const at = this.lastOf.get(column);
    if (at !== undefined) {
      const entry = this.cells[at]!;
      const end = entry[2] ?? entry[0];
      if (line === end) return;
      if (line === end + 1) {
        this.total++;
        this.cells[at] = [entry[0], column, line];
        return;
      }
    }
    this.total++;
    if (this.cells.length >= MAX_META_CELLS) {
      this.unlisted++;
      if (this.firstUnlisted === 0) this.firstUnlisted = line;
      this.lastUnlisted = Math.max(this.lastUnlisted, line);
      this.lastOf.delete(column);
      return;
    }
    this.lastOf.set(column, this.cells.length);
    this.cells.push([line, column]);
  }

  list(): CellList | undefined {
    return this.total > 0 ? { cells: this.cells, total: this.total, ...(this.unlisted > 0 ? { unlisted: this.unlisted, unlistedLines: [this.firstUnlisted, this.lastUnlisted] as [number, number] } : {}) } : undefined;
  }
}

/**
 * A `CellList` as a lookup: whether it names a cell, the columns it names, the cells it does not
 * name (`unlisted`), and whether a cell of a line may be one of those (`mayBeUnlisted`: on the
 * list's `unlistedLines`, or without them on any line from its last entry's on).
 */
export type CellLookup = { has(line: number, column: number): boolean; columns: ReadonlySet<number>; unlisted: number; mayBeUnlisted(line: number): boolean };

/** `list` as a lookup; undefined when it has no cell. */
export function cellLookup(list: CellList | undefined): CellLookup | undefined {
  if (!list || !(list.total > 0)) return undefined;
  const single = new Map<number, Set<number>>();
  const runs = new Map<number, Array<[number, number]>>();
  const columns = new Set<number>();
  /** The line of the last entry: in the order of the text, a cell not listed comes on it or after it. */
  let lastStart = 0;
  for (const cell of list.cells) {
    const [line, column] = cell;
    const end = cell.length === 3 ? cell[2] : line;
    columns.add(column);
    if (line > lastStart) lastStart = line;
    if (end === line) {
      let set = single.get(line);
      if (!set) single.set(line, (set = new Set()));
      set.add(column);
    } else {
      let list = runs.get(column);
      if (!list) runs.set(column, (list = []));
      list.push([line, end]);
    }
  }
  for (const list of runs.values()) list.sort((left, right) => left[0] - right[0]);
  const unlisted = typeof list.unlisted === "number" ? list.unlisted : list.cells.every((cell) => cell.length === 2) ? Math.max(0, list.total - list.cells.length) : 0;
  const lines = linesOf(list.unlistedLines);
  const [from, to] = lines ?? [lastStart, Infinity];
  return {
    columns,
    unlisted,
    mayBeUnlisted: (line) => unlisted > 0 && line >= from && line <= to,
    has(line, column) {
      if (single.get(line)?.has(column)) return true;
      const ranges = runs.get(column);
      if (!ranges) return false;
      // The last run that starts at or before the line.
      let low = 0;
      let high = ranges.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (ranges[middle]![0] <= line) low = middle + 1;
        else high = middle;
      }
      return low > 0 && ranges[low - 1]![1] >= line;
    },
  };
}

function totalHintsOf(given: unknown): TotalHint[] | undefined {
  if (!Array.isArray(given) || given.length === 0) return undefined;
  const hints: TotalHint[] = [];
  for (const hint of given.slice(0, MAX_META_LINES)) {
    const { line, kind, columns, notSum } = (hint ?? {}) as { line?: unknown; kind?: unknown; columns?: unknown; notSum?: unknown };
    if (!isLine(line) || (kind !== "formula" && kind !== "table")) return undefined;
    const span = Array.isArray(columns) && columns.length === 2 && isCount(columns[0]) && isCount(columns[1]) && columns[0] <= columns[1] ? [columns[0], columns[1]] as [number, number] : undefined;
    if (columns !== undefined && !span) return undefined;
    hints.push({ line, kind, ...(span ? { columns: span } : {}), ...(notSum === true ? { notSum: true as const } : {}) });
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

/** Lines of the text, from 1, in order, each once (`runningLines`, `tableGaps`): none past `MAX_META_LINES`, so that every line counts the same way. */
function lineListOf(given: unknown): number[] | undefined {
  if (!Array.isArray(given) || given.length === 0 || given.length > MAX_META_LINES) return undefined;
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
  const tableGaps = lineListOf(extracted.tableGaps);
  const textNumberCells = cellListOf(extracted.textNumberCells);
  const formulaZeros = cellListOf(extracted.formulaZeros);
  const dateFormats = dateFormatsOf(extracted.dateFormats);
  return {
    ...(partial ? { partial } : {}),
    ...(filledCells ? { filledCells } : {}),
    ...(totalHints ? { totalHints } : {}),
    ...(tableJoins ? { tableJoins } : {}),
    ...(runningLines ? { runningLines } : {}),
    ...(tableGaps ? { tableGaps } : {}),
    ...(textNumberCells ? { textNumberCells } : {}),
    ...(formulaZeros ? { formulaZeros } : {}),
    ...(dateFormats ? { dateFormats } : {}),
  };
}

/** Whether any of the fields holds a line of the text (all but `partial` and `dateFormats`). */
export const holdsLines = (fields: ExtractedMetaFields): boolean => fields.filledCells !== undefined || fields.totalHints !== undefined || fields.tableJoins !== undefined || fields.runningLines !== undefined || fields.tableGaps !== undefined || fields.textNumberCells !== undefined || fields.formulaZeros !== undefined;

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
  if (!known || !holdsLines(fields)) {
    // Where the cells went is not known: their counts are kept, so that the numbers stored as text
    // and the cached zeros are still reported, never summed silently (decision 38).
    const counted = (list: CellList | undefined): CellList | undefined => list && { cells: [], total: list.total, unlisted: list.total };
    const textNumberCells = counted(lined.textNumberCells);
    const formulaZeros = counted(lined.formulaZeros);
    return { ...unlined, ...(textNumberCells ? { textNumberCells } : {}), ...(formulaZeros ? { formulaZeros } : {}) };
  }
  const at = storedLineOf(where.continued);
  const cells = (list: CellList | undefined): CellList | undefined => list && {
    cells: list.cells.map((cell): CellList["cells"][number] => (cell.length === 3 ? [at(cell[0]), cell[1], at(cell[2])] : [at(cell[0]), cell[1]])),
    total: list.total,
    ...(list.unlisted ? { unlisted: list.unlisted, ...(list.unlistedLines ? { unlistedLines: [at(list.unlistedLines[0]), at(list.unlistedLines[1])] as [number, number] } : {}) } : {}),
  };
  const filledCells = cells(lined.filledCells);
  const textNumberCells = cells(lined.textNumberCells);
  const formulaZeros = cells(lined.formulaZeros);
  return {
    ...unlined,
    ...(filledCells ? { filledCells } : {}),
    ...(lined.totalHints ? { totalHints: lined.totalHints.map((hint) => ({ ...hint, line: at(hint.line) })) } : {}),
    ...(lined.tableJoins ? { tableJoins: lined.tableJoins.map((join) => ({ ...join, lines: [at(join.lines[0]), at(join.lines[1])] as [number, number] })) } : {}),
    ...(lined.runningLines ? { runningLines: lined.runningLines.map(at) } : {}),
    ...(lined.tableGaps ? { tableGaps: lined.tableGaps.map(at) } : {}),
    ...(textNumberCells ? { textNumberCells } : {}),
    ...(formulaZeros ? { formulaZeros } : {}),
  };
}
