// The rows behind a minimum or a maximum, and the top rows of a table (TOOLS-5), as
// `aggregate_table` gives them: "who earns the most" is answered from the row that holds the
// largest value, not from a group's first rows. New in 0.99.15.

/** The lines of tied rows kept for one minimum or maximum, at most. */
export const MAX_EXTREME_LINES = 5;
/** The characters `top_rows` may take in a result: rows past them are left out, and a note says so. */
const MAX_TOP_ROWS_CHARACTERS = 12_000;
/** The cells of one row `top_rows` shows, at most, and the characters of each. */
const MAX_TOP_CELLS = 30;
const MAX_TOP_CELL = 120;

/**
 * The lines of the rows that hold the minimum or the maximum of one metric of one group: every tied
 * row, up to `MAX_EXTREME_LINES`. `note` is told, for each value of the group, whether it became
 * the group's new extreme or ties it.
 */
export class ExtremeLines {
  lines: number[] = [];

  note(line: number, replaced: boolean, tied: boolean): void {
    if (replaced) this.lines = [line];
    else if (tied && this.lines.length < MAX_EXTREME_LINES && this.lines.at(-1) !== line) this.lines.push(line);
  }
}

/** A row `top_rows` lists: its line, and its cells by column, as written. */
export type TopRow = { line: number; cells: Record<string, string> };

/** What `show_rows` asked for: the top rows by the first metric, or the first rows when it has no column. */
export type TopRowsReport = { by: string; rows: TopRow[]; cut: boolean };

/**
 * The top `count` matched rows of a table by the first metric: the largest values first (the
 * smallest for `min`), ties in the order of the table; the first rows matched when the metric has
 * no column (`count`, `count_distinct`). Rows with no value in the column are not listed. Holds at
 * most `count` rows (`MAX_SHOW_ROWS`, 50).
 */
export class TopRows {
  private readonly held: Array<{ value: number | string | undefined; line: number; cells: readonly string[] }> = [];

  constructor(private readonly count: number, private readonly by: string, private readonly op: "min" | "max" | "table", private readonly header: readonly string[]) {}

  /** A matched row, with its value in the first metric's column (a number, or a date as text), or undefined. */
  offer(cells: readonly string[], line: number, value: number | string | undefined): void {
    if (this.op === "table") {
      if (this.held.length < this.count) this.held.push({ value: undefined, line, cells });
      return;
    }
    if (value === undefined) return;
    // Rows come in the order of the table: a row ranks below those of an equal value held already.
    let at = this.held.length;
    while (at > 0 && this.before(value, this.held[at - 1]!.value!)) at--;
    if (at >= this.count) return;
    this.held.splice(at, 0, { value, line, cells });
    if (this.held.length > this.count) this.held.pop();
  }

  /** Whether `value` ranks strictly before `other`. */
  private before(value: number | string, other: number | string): boolean {
    if (typeof value !== typeof other) return typeof value === "number";
    return this.op === "min" ? value < other : value > other;
  }

  report(): TopRowsReport {
    const rows: TopRow[] = [];
    let characters = 0;
    let cut = false;
    for (const entry of this.held) {
      const cells = Object.fromEntries(entry.cells.flatMap((cell, index) => {
        const text = cell.trim();
        if (!text || index >= this.header.length) return [];
        return [[this.header[index]!, text.length > MAX_TOP_CELL ? `${text.slice(0, MAX_TOP_CELL - 1)}…` : text]];
      }).slice(0, MAX_TOP_CELLS));
      const row = { line: entry.line, cells };
      characters += JSON.stringify(row).length;
      if (characters > MAX_TOP_ROWS_CHARACTERS && rows.length > 0) {
        cut = true;
        break;
      }
      rows.push(row);
    }
    return { by: this.by, rows, cut };
  }
}

/**
 * The fields of the tool's result for `show_rows`: `top_rows` and what they are ranked by. They hold
 * the file's text, so they reach events only inside the result, with `eventResults` (principle 9).
 */
export function topRowsResultFields(report: TopRowsReport | undefined): Record<string, unknown> {
  if (!report) return {};
  return {
    top_rows_by: report.by,
    top_rows: report.rows,
    ...(report.cut ? { top_rows_note: `Only the first ${report.rows.length} rows fit: ask for fewer rows, or filter.` } : {}),
  };
}
