// One reader of a document's table lines, `TableLines` (src/table-rows.ts), since 0.99.17:
// `aggregate_table` takes its one table from it (`readTableRows`), and the card's profile and
// `get_document_overview` take every table (src/table-profile.ts). Until then the last two read the
// lines with code of their own, and a rule written in one reader and not the other gave a table
// two counts of rows (a header of two rows repeated on a PDF's next page, 0.99.17).
// - What the reader tells: where each table starts, the rows of the tables taken, and their end.
// - What the one reader is for: on random CSV files, workbooks and `| cell |` documents, the three
//   places count the same rows of every table.
import { describe, expect, it } from "vitest";
import { aggregateTable } from "../src/aggregate.js";
import { SearchableDocument } from "../src/search.js";
import { overviewTables, profileTables } from "../src/table-profile.js";
import { pipeCells, TableLines, tableKindOf, type TableStart } from "../src/table-rows.js";
import type { DocumentFormat, DocumentMeta } from "../src/types.js";

/** What `TableLines` tells of `lines`, a line each: a start, a row (its lines and its cells), an end. */
function told(format: DocumentFormat, lines: string[], take: (table: TableStart) => boolean = () => true, meta: Partial<DocumentMeta> | null = {}) {
  const out: string[] = [];
  const reader = new TableLines(tableKindOf(format), meta ? ({ format, ...meta } as DocumentMeta) : undefined, {
    start: (table) => {
      out.push(`start ${table.number} "${table.title}" at ${table.line}`);
      return take(table);
    },
    row: (row, to) => out.push(`row ${row.line}${to === undefined ? "" : `-${to}`}${row.sheetRow === undefined ? "" : ` (Row ${row.sheetRow}${row.hidden ? ", hidden" : ""})`}: ${row.cells.join(" ; ")}`),
    end: () => out.push("end"),
  });
  lines.forEach((text, index) => reader.push(text, index + 1));
  const read = reader.end();
  return { out, tables: read.tables, title: read.title };
}

describe("TableLines: what the one reader of table lines tells", () => {
  it("a CSV file is one table, taken, and a record written on several lines says where it ends", () => {
    const { out, tables, title } = told("csv", ["", "Name,Note", 'a,"one', "two", 'three"', "b,x"], () => false);
    expect(out).toEqual(['start 1 "the CSV file" at 2', "row 2: Name ; Note", "row 3-5: a ; one\ntwo\nthree", "row 6: b ; x"]);
    expect({ tables, title }).toEqual({ tables: 1, title: "the CSV file" });
  });

  it("a workbook: each sheet starts a table by its own number, a hidden sheet keeps its mark, and only the sheets taken give rows", () => {
    const lines = ["## Sheet 1: Sales", "Columns: | A | B |", "Row 1: | Region | Amount |", "Row 2 (hidden): | East | 5 |", "AutoFilter: A1:B2", "", "## Sheet 2: Old (hidden sheet)", "Row 4: | x \\| y | 7 |"];
    expect(told("xlsx", lines).out).toEqual([
      'start 1 "Sheet 1: Sales" at 1',
      "row 3 (Row 1): Region ; Amount",
      "row 4 (Row 2, hidden): East ; 5",
      "end",
      'start 2 "Sheet 2: Old (hidden sheet)" at 7',
      "row 8 (Row 4): x | y ; 7",
    ]);
    const second = told("xlsx", lines, (table) => table.number === 2);
    expect(second.out).toEqual(['start 1 "Sheet 1: Sales" at 1', 'start 2 "Sheet 2: Old (hidden sheet)" at 7', "row 8 (Row 4): x | y ; 7"]);
    expect({ tables: second.tables, title: second.title }).toEqual({ tables: 2, title: "Sheet 2: Old (hidden sheet)" });
  });

  it("a document of `| cell |` rows: a table starts at its first such line, a separator row is no row, and another line ends it", () => {
    const lines = ["# Report", "| Name | Amount |", "| --- | --- |", "| a | 1 |", "text", "| --- |", "| b |"];
    expect(told("markdown", lines).out).toEqual(['start 1 "table 1" at 2', "row 2: Name ; Amount", "row 4: a ; 1", "end", 'start 2 "table 2" at 6', "row 7: b"]);
    const first = told("markdown", lines, (table) => table.number === 1);
    expect(first.out).toEqual(['start 1 "table 1" at 2', "row 2: Name ; Amount", "row 4: a ; 1", "end", 'start 2 "table 2" at 6']);
    expect({ tables: first.tables, title: first.title }).toEqual({ tables: 2, title: "table 1" });
  });

  it("joins the pieces of a line split at 2,000 characters when the metadata lists them, and reads the lines as they are with none", () => {
    const lines = ["## Sheet 1: S", "Row 1: | a | b |", "Row 2: | lo", "ng | c |"];
    expect(told("xlsx", lines, undefined, { wrappedLines: 1, lineSplits: [4] }).out).toEqual(['start 1 "Sheet 1: S" at 1', "row 2 (Row 1): a ; b", "row 3 (Row 2): long ; c"]);
    expect(told("xlsx", lines, undefined, null).out).toEqual(['start 1 "Sheet 1: S" at 1', "row 2 (Row 1): a ; b"]);
  });

  it("pipeCells reads a row with no backslash by a shorter way, and gives the same cells, up to 1,024", () => {
    for (const row of ["| a | b |", "|a||  c  |", "| |", "||", "| a |", `|${" x |".repeat(1_100)}`]) {
      const cells = pipeCells(row);
      // The same row with one more cell, a backslash: read by the longer way, which looks for `\|`.
      const longer = pipeCells(`${row} \\ |`);
      expect(longer.slice(0, cells.length), row.slice(0, 20)).toEqual(cells);
      expect(cells.length === 1_024 || longer.length === cells.length + 1, row.slice(0, 20)).toBe(true);
    }
    expect(pipeCells("| a \\| b | c\\d |")).toEqual(["a | b", "c\\d"]);
  });
});

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["North", "South", "Total", "סה\"כ", "Q1", "2026", "Client", "a b", "", "", "12", "3.5", "1,200", "(15)", "₪30", "2026-03-14", "14/03/2026", "n/a", "0"];

/** A document of tables, written at random from `next`: a CSV file, a workbook, or `| cell |` tables in text. */
function randomTables(next: () => number, kind: number): { format: DocumentFormat; lines: string[] } {
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]!;
  const names = (columns: number) => Array.from({ length: columns }, (_, index) => `${pick(["Name", "Amount", "Date", "Region"])}${index}`);
  const cellsOfRow = (columns: number) => Array.from({ length: columns }, () => (next() < 0.05 ? `${pick(WORDS)} \\| ${pick(WORDS)}` : pick(WORDS)));
  const bars = (cells: string[]) => `| ${cells.join(" | ")} |`;
  const lines: string[] = [];
  if (kind === 0) {
    const separator = pick([",", ";", "\t"]);
    const columns = 1 + Math.floor(next() * 5);
    const header = names(columns).join(separator);
    if (next() < 0.9) lines.push(header);
    for (let row = Math.floor(next() * 30); row > 0; row--) {
      if (next() < 0.05) lines.push("");
      if (next() < 0.05) lines.push(header);
      // A quoted field with the separator, with line breaks, or never closed.
      const quoted = () => pick([`"${pick(WORDS)}${separator}x"`, `"${pick(WORDS)}\n${pick(WORDS)}"`, `"a ""b"" c"`, `"${pick(WORDS)}`]);
      lines.push(...Array.from({ length: next() < 0.07 ? columns + 1 : columns }, () => (next() < 0.12 ? quoted() : pick(WORDS).replace("\\|", "/"))).join(separator).split("\n"));
    }
    return { format: "csv", lines };
  }
  if (kind === 1) {
    for (let sheet = 1, sheets = 1 + Math.floor(next() * 3); sheet <= sheets; sheet++) {
      const columns = 1 + Math.floor(next() * 5);
      const header = bars(names(columns));
      lines.push(`## Sheet ${sheet}: ${pick(["Sales", "Old", "נתונים", "A: B"])}${next() < 0.2 ? " (hidden sheet)" : ""}`, `Columns: ${bars(names(columns))}`);
      let number = 0;
      if (next() < 0.1) lines.push(`Row ${++number}: ${bars(["Section", ...Array.from({ length: columns - 1 }, () => "")])}`);
      if (next() < 0.85) lines.push(`Row ${++number}: ${header}`);
      for (let row = Math.floor(next() * 30); row > 0; row--) {
        number += next() < 0.1 ? 2 : 1;
        lines.push(next() < 0.04 ? `Row ${number}: ${header}` : `Row ${number}${next() < 0.06 ? " (hidden)" : ""}: ${bars(cellsOfRow(next() < 0.05 ? columns + 1 : columns))}`);
      }
      if (next() < 0.2) lines.push("AutoFilter: A1:B9 filtering by columns B");
      lines.push("");
    }
    return { format: "xlsx", lines };
  }
  lines.push("# Title", "Some text.");
  for (let table = Math.floor(next() * 4); table > 0; table--) {
    const columns = 1 + Math.floor(next() * 5);
    const header = [bars(names(columns)), ...(next() < 0.2 ? [bars(names(columns))] : [])];
    if (next() < 0.9) lines.push(...header);
    if (next() < 0.6) lines.push(`|${" --- |".repeat(columns)}`);
    for (let row = Math.floor(next() * 25); row > 0; row--) {
      const roll = next();
      if (roll < 0.04) lines.push(...header);
      else if (roll < 0.07) lines.push(bars(["Section", ...Array.from({ length: columns - 1 }, () => "")]));
      else if (roll < 0.09) lines.push("");
      else lines.push(bars(cellsOfRow(next() < 0.04 ? columns + 1 : columns)));
    }
    lines.push("", "Text between tables.");
  }
  return { format: pick(["markdown", "docx", "pdf", "html"] as const), lines };
}

describe("the three readers of a table count the same rows", { timeout: 60_000 }, () => {
  it("on random documents: the rows the overview gives each table are those aggregate_table reads, and those of the card's profile with its total rows", async () => {
    let tables = 0;
    let profiled = 0;
    for (let seed = 1; seed <= 360; seed++) {
      const next = random(seed);
      const { format, lines } = randomTables(next, seed % 3);
      const meta = { id: "doc_a", name: `t.${format}`, format } as DocumentMeta;
      const source = new SearchableDocument({ meta: meta as never, text: lines.join("\n") });
      const overview = await overviewTables(source);
      const profile = format === "csv" || format === "xlsx" ? await profileTables(lines, format, undefined, meta) : undefined;
      for (const [index, table] of (overview?.tables ?? []).entries()) {
        const label = `seed ${seed}, ${format}, table ${index + 1}`;
        // A table with no row to make a header of ("The table is empty.") has none to count.
        const read = await aggregateTable(source, { table: index + 1 }).catch(() => undefined);
        if (read) {
          expect(read.rowsRead, label).toBe(table.rows);
          tables++;
        }
        const card = profile?.tables[index];
        if (card) {
          expect(card.rows + (card.totalRowsLeftOut ?? 0), label).toBe(table.rows);
          profiled++;
        }
      }
    }
    // The documents hold tables enough for the comparison to mean something.
    expect(tables).toBeGreaterThan(300);
    expect(profiled).toBeGreaterThan(200);
  });
});
