// Running headers and footers of a PDF: the lines at the top or the bottom of its pages that come
// back on other pages, as a company's name, a statement's title or "Page 3 of 9" do. Found once, at
// extraction (src/extract.ts), from the text of every page. Two features read them:
// - a table that runs across pages is joined only over such lines (TOOLS-7, src/table-joins.ts);
// - exact and regex searches count the matches on them apart (FMT-31, `DocumentMeta.runningLines`).
// New in 0.99.15.

/**
 * The lines at each end of a page that may be a running header or footer: the first and the last
 * this many lines of its text that are not blank. A line further inside the page is body text,
 * even when it comes back on other pages.
 */
export const EDGE_LINES = 6;
/** A line longer than this is body text, not a running header or footer. */
const LONGEST_RUNNING_LINE = 300;

/** Marks of direction, which PDFs of Hebrew text put around numbers and words: left out of the comparison. */
const DIRECTION_MARKS = /[‎‏؜‪-‮⁦-⁩]/g;

/** Whether a line of a page's text is a row of a `| cell | cell |` table (the layout pass writes them). */
export function isTableRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length > 1 && trimmed.startsWith("|") && trimmed.endsWith("|");
}

/**
 * A page number as a header or footer writes it: after a word for a page ("Page 3", "p. 3",
 * "עמוד 3"), with its count ("of 9", "/ 9", "מתוך 9"), or a number and its count ("3 of 9").
 */
const PAGE_NUMBER = /(?:\b(?:page|pg|p)\.?\s*|(?:עמוד|עמ['׳]?|דף)\s*)\p{Nd}+(?:\s*(?:of|from|\/|-|מתוך)\s*\p{Nd}+)?|\p{Nd}+\s*(?:of|מתוך)\s*\p{Nd}+/giu;
/** A line of a number alone, with dashes, slashes or brackets around it: "3", "- 3 -", "3/9", "(3)". */
const NUMBER_ALONE = /^[\p{Nd}\s\-–—/.()[\]|]+$/u;

/**
 * A line as running lines are compared: its spaces made one, its marks of direction left out, and
 * its page numbers made "#" (`PAGE_NUMBER`, or a line that is a number alone), so that "Page 1 of
 * 2" and "Page 2 of 2" are the same line. Every other digit stays: "Sales 2023" is not "Sales
 * 2024", nor "Invoice No. 1001" "Invoice No. 1002" (since 0.99.15's review). Undefined for a blank
 * line, a table row, or a line too long to be a header or footer.
 */
export function runningKey(line: string): string | undefined {
  const key = line.replace(DIRECTION_MARKS, "").replace(/\s+/g, " ").trim();
  if (!key || key.length > LONGEST_RUNNING_LINE || isTableRow(key)) return undefined;
  if (NUMBER_ALONE.test(key)) return key.replace(/\p{Nd}+/gu, "#");
  return key.replace(PAGE_NUMBER, (found) => found.replace(/\p{Nd}+/gu, "#"));
}

/** The indexes of the lines of a page's text at its edges: the first and the last `EDGE_LINES` that are not blank. */
export function edgeLines(lines: readonly string[]): number[] {
  const filled: number[] = [];
  lines.forEach((line, index) => {
    if (line.trim()) filled.push(index);
  });
  if (filled.length <= EDGE_LINES * 2) return filled;
  return [...filled.slice(0, EDGE_LINES), ...filled.slice(-EDGE_LINES)];
}

/**
 * The running lines of a document's pages, each page given as the lines of its text. Only lines at
 * the edges of the pages are compared (`edgeLines`), with their page numbers left out (`runningKey`).
 */
export class RunningLines {
  /** The pages (from 0) whose edges hold each key. */
  private readonly onPages = new Map<string, Set<number>>();

  constructor(private readonly pages: ReadonlyArray<readonly string[]>) {
    pages.forEach((lines, page) => {
      for (const index of edgeLines(lines)) {
        const key = runningKey(lines[index]!);
        if (key === undefined) continue;
        let on = this.onPages.get(key);
        if (!on) this.onPages.set(key, (on = new Set()));
        on.add(page);
      }
    });
  }

  /**
   * Whether a line of page `page` (from 0) is found at the edge of another page, page numbers aside: the
   * test for a line that stands between two parts of a table (TOOLS-7). A heading of one page is
   * not; a page footer that says "Page 1 of 2" is, as page 2's says "Page 2 of 2".
   */
  foundElsewhere(line: string, page: number): boolean {
    const key = runningKey(line);
    if (key === undefined) return false;
    const on = this.onPages.get(key);
    return on !== undefined && [...on].some((other) => other !== page);
  }

  /**
   * Whether a line is a running header or footer that searches count apart (FMT-31): at the edge
   * of 3 pages or more, or of 2 pages and at least half the pages, as the PDF outline tells a
   * running heading (src/pdf-outline.ts). Stricter than `foundElsewhere`: a heading at the top of 2
   * pages of 40 is counted as any other line.
   */
  isRunning(line: string): boolean {
    const key = runningKey(line);
    if (key === undefined) return false;
    const on = this.onPages.get(key)?.size ?? 0;
    return on >= 3 || (on >= 2 && on * 2 >= this.pages.length);
  }

  /**
   * The running lines of each page (`isRunning`), as indexes into the page's lines, in order. None
   * on a page that has nothing else: a page of one line, "Page 3 of the report", or a slide's title
   * alone, is that page's text, not its header.
   */
  runningOf(page: number): number[] {
    const lines = this.pages[page] ?? [];
    const running = edgeLines(lines).filter((index) => this.isRunning(lines[index]!));
    const filled = lines.reduce((count, line) => count + (line.trim() ? 1 : 0), 0);
    return running.length < filled ? running : [];
  }
}
