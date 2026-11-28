// PDF tables joined across pages (TOOLS-7, decisions 8 and 37), as `aggregate_table` reads them.
// The join is decided at extraction (src/extract.ts) and stored out of band, in
// `DocumentMeta.tableJoins`, so the PDF text stays as it was. This file is the hook the
// pdf-stitching area fills; it is inert in 0.99.15's foundation. New in 0.99.15.
import type { DocumentMeta } from "./types.js";

/**
 * The joins of one `aggregate_table` call, for the reader of rows (src/table-rows.ts): a line that
 * is not a row of a `| cell |` table, between two parts of one table joined across pages (a page
 * marker, a running header or footer), is skipped, and the table goes on past it.
 */
export type TableJoins = {
  /** Whether the stored line `line` lies between two parts of one joined table. */
  bridges(line: number): boolean;
  /** What the result says of the joins, or undefined when there is nothing to say. */
  report(): JoinsReport | undefined;
};

/** What the result says of a table joined across pages: its pages, `continued_without_header`. Empty today. */
export interface JoinsReport {}

/**
 * The joins a call reads: none when the document has none or the call gives `join_pages: false`.
 * Today none at all, as 0.99.14 read every PDF table page by page.
 */
export function tableJoinsFor(_meta: DocumentMeta, _joinPages: boolean | undefined): TableJoins | undefined {
  return undefined;
}

/** The fields of the tool's result that say which tables were joined across pages. None today. */
export function joinsResultFields(_report: JoinsReport | undefined): Record<string, unknown> {
  return {};
}
