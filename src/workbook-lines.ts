// The lines of a workbook's stored text, as src/xlsx.ts writes them, and the patterns that read
// them: a sheet's heading ("## Sheet 2: Sales", with " (hidden sheet)" after a hidden one), its
// `Columns: | A | B |` line, its rows ("Row 7: | East | 5 |", "Row 8 (hidden): | … |") and the lines
// after its rows. Each pattern is written here once, under a name that says what it matches, and the
// files that read a workbook's text take it from here. Two patterns that match different strings
// have two names: a reader that needs the "|" after a row's label does not share one with a reader
// that does not. This file imports nothing, so every file of the package may read it.

/**
 * A sheet's heading: "## Sheet 2: Sales", "## Sheet 3: Old (hidden sheet)". Its groups: the sheet's
 * number, its name, and the mark " (hidden sheet)" when the sheet is hidden.
 */
export const SHEET_HEADING = /^## Sheet (\d+): (.*?)( \(hidden sheet\))?$/;

/** The start of a sheet's heading, whatever comes after it: "## Sheet 2: ". Its group: the sheet's number. */
export const SHEET_HEADING_START = /^## Sheet (\d+): /;

/**
 * A sheet as an outline entry and a table's name give it, the heading without its "## ":
 * "Sheet 2: Sales", "Sheet 3: Old (hidden sheet)". Its groups: the sheet's number and its name.
 */
export const SHEET_TITLE = /^Sheet (\d+): (.*?)(?: \(hidden sheet\))?$/;

/** The mark at the end of a hidden sheet's heading or name. */
export const HIDDEN_SHEET_MARK = / \(hidden sheet\)$/;

/**
 * What a row line starts with, its label and the space after it: "Row 7: ", "Row 7 (hidden): ".
 * Its group: the row's number in Excel. A whole row starts so, and the first piece of a split one.
 */
export const ROW_PREFIX = /^Row (\d+)(?: \(hidden\))?: /;

/** `ROW_PREFIX` up to its colon, with or without a space after it: "Row 7:", "Row 7 (hidden):". */
export const ROW_PREFIX_NO_SPACE = /^Row \d+(?: \(hidden\))?:/;

/**
 * A row line as the extractor writes it, its label and the "|" of its first cell: "Row 7: |",
 * "Row 7 (hidden): |", the start of a split row too. Its group: the row's number in Excel. A piece
 * of a cell's own text that starts "Row 12: see above" is no such line.
 */
export const ROW_LINE = /^Row (\d+)(?: \(hidden\))?: \|/;

/** The Excel row a workbook line starts with ("Row 7: …", "Row 7 (hidden): …"), or undefined. */
export const rowNumberOf = (text: string): number | undefined => {
  const found = ROW_PREFIX.exec(text);
  return found ? Number(found[1]) : undefined;
};

/**
 * A line the XLSX extractor writes that is no piece of a row: a heading, the `Columns:` line, a
 * row, the lines after a sheet's rows (hidden columns, autoFilter, notes, what was not read), an
 * empty line. Any other line of a workbook's text continues the line before it, when its split
 * lines were too many to record. Kept in step with `isSheetOnlyLine` (src/locators.ts).
 */
export function isSheetLine(text: string): boolean {
  return text === "" || text.startsWith("## Sheet ") || text.startsWith("Columns: ") || ROW_PREFIX.test(text)
    || text.startsWith("[No values on this sheet]") || text.startsWith("[Not read:") || text.startsWith("Hidden columns: ")
    || text.startsWith("AutoFilter: ") || text === "Notes:" || /^Note \$?[A-Z]{1,3}\$?\d+(?: \((?:comment|reply)\))?: /.test(text);
}
