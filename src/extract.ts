import { decodeText, plainText } from "./decode.js";
import { html } from "./html.js";
import { TimeSlicer } from "./pause.js";
import { layoutPage, plainPageText, type LayoutBox, type PdfTextItem } from "./pdf-layout.js";
import { PdfHeadingFinder } from "./pdf-outline.js";
import { findPicturePages, parsePdf, type PageGeometry } from "./pdf-pictures.js";
import { checkPageWork, HeavyPage } from "./pdf-work.js";
import { formatBytes } from "./plan.js";
import { docx, pptx } from "./office.js";
import { importPeer } from "./peers.js";
import { RunningLines } from "./running-lines.js";
import { decidePageJoins, type JoinPage, type TableShape } from "./table-joins.js";
import { MAX_META_LINES, MAX_PAGE_LABELS } from "./meta-fields.js";
import { plural, utf8Bytes } from "./text.js";
import type { DocumentFormat, ExtractedText, ExtractInput, ExtractProgress, Extractor } from "./types.js";

import { xlsx } from "./xlsx.js";

export { decodeText };
export { HIDDEN_SLIDE, HIDDEN_TEXT, officeXmlParagraphs, SPEAKER_NOTES } from "./office.js";

const EXTENSION_FORMATS: Record<string, DocumentFormat> = {
  log: "log", out: "log", err: "log",
  md: "markdown", markdown: "markdown",
  json: "json", jsonl: "json", ndjson: "json",
  csv: "csv", tsv: "csv",
  pdf: "pdf", docx: "docx", docm: "docx", pptx: "pptx", pptm: "pptx",
  xlsx: "xlsx", xlsm: "xlsx", xltx: "xlsx", xltm: "xlsx",
  html: "html", htm: "html", xhtml: "html",
};

const MIME_FORMATS: Record<string, DocumentFormat> = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-excel.sheet.macroenabled.12": "xlsx",
  "text/html": "html",
  "application/xhtml+xml": "html",
  "text/markdown": "markdown",
  "application/json": "json",
  "text/csv": "csv",
};

/**
 * The format a file's name, then its MIME type, say, and whether its bytes are to be looked at
 * (`sniff`): a name and a type that say nothing more than text, without a ".txt" extension. Both
 * come from the upload: only the tables' own keys count, not "constructor" or "__proto__", which
 * every object has.
 */
export function namedFormat(name: string, mimeType: string): { format: DocumentFormat; sniff: boolean } {
  const extension = name.toLowerCase().split(".").at(-1) ?? "";
  const mime = mimeType.toLowerCase();
  const format = (Object.hasOwn(EXTENSION_FORMATS, extension) ? EXTENSION_FORMATS[extension] : undefined)
    ?? (Object.hasOwn(MIME_FORMATS, mime) ? MIME_FORMATS[mime] : undefined)
    ?? "text";
  // A name that says text ("notes.txt") is taken at its word.
  return { format, sniff: format === "text" && extension !== "txt" };
}

/** Picks a format from the file name, then the MIME type, then the bytes, when they are given and the name and type say nothing. Unknown text-like files are "text". */
export function detectFormat(name: string, mimeType: string, bytes?: Uint8Array): DocumentFormat {
  const { format, sniff } = namedFormat(name, mimeType);
  return sniff && bytes ? sniffFormat(bytes) ?? format : format;
}

/**
 * The bytes the format of a file is told by (`sniffFormat`): its first KB, and for a ZIP (an Office
 * file) the names of its parts, in its first 64 KB and its directory, in its last MB.
 */
export const SNIFFED_FIRST = 1_024;
export const SNIFFED_HEAD = 64 * 1024;
export const SNIFFED_TAIL = 1024 * 1024;

/**
 * The format of a file whose name and type say nothing (no extension, "application/octet-stream"),
 * from its bytes: a PDF by its header, a DOCX, PPTX or XLSX by the names of its parts, an HTML page
 * by its first tag. Undefined for anything else, which is read as text. A DOCX sent without its
 * extension was told "This file is a ZIP archive".
 */
export function sniffFormat(bytes: Uint8Array): DocumentFormat | undefined {
  return sniffParts(bytes.subarray(0, SNIFFED_HEAD), bytes.subarray(Math.max(SNIFFED_HEAD, bytes.length - SNIFFED_TAIL)));
}

/** Whether the bytes start as a ZIP archive does: an Office file is one. */
export const isZip = (head: Uint8Array) => head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;

/**
 * `sniffFormat`, from the parts of a file it looks at, as they are read from a path without reading
 * the rest: `head`, the file from its start (its first KB, or for a ZIP its first 64 KB), and
 * `tail`, for a ZIP, the file from 64 KB (or its last MB, when it is larger) to its end.
 */
export function sniffParts(head: Uint8Array, tail: Uint8Array): DocumentFormat | undefined {
  const start = latin1(head.subarray(0, SNIFFED_FIRST)).replace(/^\xef\xbb\xbf/, "").trimStart();
  if (start.startsWith("%PDF-")) return "pdf";
  if (isZip(head)) {
    const names = latin1(head.subarray(0, SNIFFED_HEAD)) + latin1(tail);
    if (names.includes("word/document.xml")) return "docx";
    if (names.includes("ppt/presentation.xml") || names.includes("ppt/slides/")) return "pptx";
    if (names.includes("xl/workbook.xml")) return "xlsx";
    return undefined;
  }
  const tag = start.slice(0, 64).toLowerCase();
  if (tag.startsWith("<!doctype html") || tag.startsWith("<html")) return "html";
  return undefined;
}

/** Bytes as Latin-1 text, one character a byte: enough to find ASCII names in them. */
function latin1(bytes: Uint8Array): string {
  let out = "";
  for (let at = 0; at < bytes.length; at += 8_192) out += String.fromCharCode(...bytes.subarray(at, at + 8_192));
  return out;
}

export type PdfExtractorOptions = {
  /**
   * Rebuild tables from the position of the text, and write each row as `| cell | cell |  |`, so an
   * empty cell stays an empty cell. Defaults to true. With false, the text is in pdf.js order, as
   * in version 0.1.0.
   */
  tables?: boolean;
  /**
   * Write a line under the page header of every page that shows a picture or a drawing, so the
   * model knows that the text does not tell all of that page. Defaults to true. It needs the
   * optional dependency `@cantoo/pdf-lib`; without it, and with false, the text is that of 0.2.0.
   */
  pictures?: boolean;
  /**
   * Before pdf.js reads any page, add up what each page would make it run, and refuse a file with
   * a page that would hold the server for a long time: pdf.js reads a page in one block that no
   * time limit can cut short. Defaults to true. It needs the optional dependency
   * `@cantoo/pdf-lib`. With false, and `pictures: false`, the file is not read with it at ingest.
   */
  checkPages?: boolean;
};

/**
 * A page tree that lists one page more than once makes the text of that page come back each time:
 * a 3 KB file built that way held 107 MB of text. PDF writers do not do this.
 */
const REPEATED_PAGE = "This PDF lists the same page more than once. A file built that way can hold far more text than its size, so it is not read. Print it to a new PDF, and attach that.";
/**
 * pdf.js reads the text of a page in one go, and nothing can stop it. A page that paints forms
 * inside forms, or whose content is packed hundreds of times, held the server for 6 s to 2 minutes
 * from files of 2 to 650 KB. Such a page is found before pdf.js reads it (see pdf-work.ts).
 */
const HEAVY_PAGE = (page: number) => `Page ${page} of this PDF draws far more than its file holds, and reading it would hold the server for a long time. A file built that way is not read: it may be built to exhaust the server. Print it to a new PDF, and attach that.`;
const HEAVY_FILE = "This PDF draws far more than its file holds, and reading it would hold the server for a long time. A file built that way is not read: it may be built to exhaust the server. Print it to a new PDF, and attach that.";
const UNREADABLE_PAGE = (page: number) => `Page ${page} of this PDF stores its content in a way that cannot be checked before it is read, so it is not read. Print it to a new PDF, and attach that.`;
/**
 * The text of a PDF is smaller than the file: fonts and pictures take room, and text is
 * compressed. A page that paints one form inside another, many times over, draws the text of the
 * innermost form each time: a file of a few kilobytes can draw megabytes. Past the first 16 MB,
 * text over this many times the size of the file is refused as it is read.
 */
const MAX_PDF_EXPANSION = 100;
const PDF_ALLOWANCE = 16 * 1024 * 1024;

/** Written in place of a page that has no text at all, so the model can say so instead of guessing. */
const PAGE_WITHOUT_TEXT = "[No text on this page. It may be a scan, a photo, or a chart.]";
/**
 * Written under the header of a page that shows a picture or a drawing. The words hold whether or
 * not the model is later given a way to look at the page.
 */
export const PICTURE_ON_PAGE = "[Picture on this page. This text cannot show it.]";

/** A line of a page's text that reads as one the extractor writes: a page header, or one of the two notes above. */
const OWN_LINE = /^(?:--- Page \d+ ---|\[Picture on this page\. This text cannot show it\.\]|\[No text on this page\. It may be a scan, a photo, or a chart\.\])$/gm;

/**
 * A page's text, with each line that reads as a line of the extractor's own moved by a space: a
 * document that quotes "--- Page 3 ---" on page 2 must not start page 3 there, nor tell a model of a
 * picture it does not have. Only the extractor's lines have the exact form, which search and
 * `view_pages` look for.
 */
function ownLines(text: string): string {
  return text.includes("--- Page ") || text.includes("[Picture on this page") || text.includes("[No text on this page") ? text.replace(OWN_LINE, (line) => ` ${line}`) : text;
}

/**
 * The progress of the pages of one stage of reading a PDF, for `ExtractInput.onProgress`. The page
 * check and the picture marks give up quietly on an error of their own: an error of the listener is
 * kept, and `rethrow` throws it once they are done, as it would anywhere else.
 */
function pageProgress(input: ExtractInput | undefined, stage: ExtractProgress["stage"]): { report?: (done: number, total: number) => void; rethrow(): void } {
  const listener = input?.onProgress;
  if (!listener) return { rethrow() {} };
  let failed: { error: unknown } | undefined;
  return {
    report(done, total) {
      try {
        listener({ stage, done, total, unit: "pages" });
      } catch (error) {
        failed ??= { error };
        throw error;
      }
    },
    rethrow() {
      if (failed) throw failed.error;
    },
  };
}

/**
 * Loads pdf.js through `unpdf`, and refuses a version of unpdf that would stop the process on this
 * version of Node (`node`, as in `process.versions.node`), with a message that says what to install.
 * pdf.js calls `Promise.try`, which Node 22 does not have (Node 24 does). unpdf adds it where it is
 * missing, but 1.5.0 to 1.6.0 do not: there, the first PDF throws where nothing can catch it, and
 * the whole process stops. An error of unpdf while it loads pdf.js is passed on as it is.
 * The message gives the major version of Node only: an upload can be answered with it. Its start,
 * "The unpdf installed would stop the whole server", is what `ingestErrorCodeOf` (errors.ts) reads
 * as missing_dependency.
 */
export async function checkUnpdf(unpdf: { getResolvedPDFJS?: unknown }, node: string = process.versions.node): Promise<void> {
  if (typeof unpdf.getResolvedPDFJS !== "function") return;
  await (unpdf.getResolvedPDFJS as () => Promise<unknown>)();
  if (typeof (Promise as { try?: unknown }).try !== "function") {
    const major = Number.parseInt(node, 10);
    const advice = major < 24 ? "Install unpdf 1.6.1 or later, or run Node 24 or later." : "Install unpdf 1.6.1 or later.";
    throw new Error(`The unpdf installed would stop the whole server at the first PDF file on Node ${major}, so PDF files are not read. ${advice}`);
  }
}

/** A point of page space in the viewport: `transform` is `page.getViewport({ scale: 1 }).transform`. */
function inViewport(transform: readonly number[], x: number, y: number): [number, number] {
  return [transform[0]! * x + transform[2]! * y + transform[4]!, transform[1]! * x + transform[3]! * y + transform[5]!];
}

/**
 * The size of a page in its viewport (its width and height once turned), and its turn: the
 * rotation part of the viewport transform, which two pages share when they are turned alike.
 */
function viewportSize(view: readonly number[], transform: readonly number[]): NonNullable<JoinPage["size"]> {
  const corners = [inViewport(transform, view[0]!, view[1]!), inViewport(transform, view[2]!, view[3]!)];
  return {
    width: Math.abs(corners[1]![0] - corners[0]![0]),
    height: Math.abs(corners[1]![1] - corners[0]![1]),
    turn: transform.slice(0, 4).map((value) => Math.sign(Math.round(value))).join(","),
  };
}

/**
 * A table box with its columns: the left and right edges of the runs of text inside the box, left
 * to right, each run the pieces whose extents touch (an amount aligned to the right shares its
 * right edge with the others). The layout pass does not return its columns, so they are found
 * again here, from the pieces of text whose start lies in the box (TOOLS-7).
 */
function tableShape(box: LayoutBox, items: readonly PdfTextItem[], transform: readonly number[]): TableShape {
  const spans: Array<[number, number]> = [];
  for (const item of items) {
    if (!item.str.trim() || !Array.isArray(item.transform)) continue;
    const matrix = item.transform;
    const [x, y] = inViewport(transform, matrix[4]!, matrix[5]!);
    if (!(x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3])) continue;
    // Along the text, in the viewport, as the layout pass measures a table's box.
    const a = transform[0]! * matrix[0]! + transform[2]! * matrix[1]!;
    const scale = Math.hypot(a, transform[1]! * matrix[0]! + transform[3]! * matrix[1]!) || 1;
    const along = a / scale * (item.width > 0 ? item.width : 0);
    spans.push([Math.min(x, x + along), Math.max(x, x + along)]);
  }
  spans.sort((left, right) => left[0] - right[0]);
  const columns: Array<[number, number]> = [];
  for (const [left, right] of spans) {
    const last = columns.at(-1);
    if (last && left <= last[1] + 1) last[1] = Math.max(last[1], right);
    else columns.push([left, right]);
  }
  return { box, columns };
}

/** What the join of tables across pages needs of a page whose tables were laid out: its size, and its highest and lowest table, with their columns. */
function joinShapes(boxes: readonly LayoutBox[], items: readonly PdfTextItem[], view: readonly number[], transform: readonly number[]): Omit<JoinPage, "lines"> {
  const top = boxes.reduce((best, box) => (box[1] < best[1] ? box : best));
  const bottom = boxes.reduce((best, box) => (box[3] > best[3] ? box : best));
  const topShape = tableShape(top, items, transform);
  return { size: viewportSize(view, transform), top: topShape, bottom: bottom === top ? topShape : tableShape(bottom, items, transform) };
}

/**
 * The built-in PDF extractor (needs `unpdf`). Use it to change an option:
 * `createLargeFiles({ extractors: { pdf: createPdfExtractor({ tables: false }) } })`.
 *
 * Besides the text it returns, since 0.99.15, `tableJoins` (the tables it found to run on across
 * pages, for `aggregate_table`) and `runningLines` (the running headers and footers, which exact
 * searches count apart): lines of its text; and since 0.99.16 `pageLabels`, the labels printed on
 * pages that are not their number (pages, not lines). An extractor of your own that wraps this one and keeps
 * its text as it is passes both on; one that changes the lines leaves them out.
 */
export function createPdfExtractor(options: PdfExtractorOptions = {}): Extractor {
  const tables = options.tables ?? true;
  const pictures = options.pictures ?? true;
  const checkPages = options.checkPages ?? true;
  return async (bytes, input) => {
    const unpdf = await importPeer("unpdf", () => import("unpdf"), "Reading PDF files needs the optional dependency \"unpdf\".");
    await checkUnpdf(unpdf);
    const signal = input?.signal;
    signal?.throwIfAborted();
    // pdf.js may detach the buffer it reads, so give it a copy.
    let document: Awaited<ReturnType<typeof unpdf.getDocumentProxy>>;
    try {
      document = await unpdf.getDocumentProxy(new Uint8Array(bytes));
    } catch (error) {
      if ((error as { name?: unknown } | null)?.name === "PasswordException") {
        throw new Error("This PDF is protected by a password, so it cannot be read. Open it, print it to a new PDF without the password, and attach that.", { cause: error });
      }
      throw error;
    }
    const maxPages = input?.maxPages;
    if (maxPages !== undefined && document.numPages > maxPages) {
      throw new Error(`This PDF has ${document.numPages.toLocaleString("en-US")} pages, more than the ${maxPages.toLocaleString("en-US")} read from one file. Split it, and attach the part you need.`);
    }
    // Read once with @cantoo/pdf-lib, when it is installed: to refuse a page that would hold the
    // server before pdf.js reads it, and to mark the pages that show a picture.
    let parsed = checkPages || pictures ? await parsePdf(bytes, signal) : undefined;
    signal?.throwIfAborted();
    if (parsed && checkPages) {
      const checked = pageProgress(input, "check");
      try {
        await checkPageWork(parsed.library, parsed.document, bytes.byteLength, signal, checked.report);
      } catch (error) {
        if (error instanceof HeavyPage) throw new Error(error.reason === "unreadable" ? UNREADABLE_PAGE(error.page) : error.reason === "file" ? HEAVY_FILE : HEAVY_PAGE(error.page));
        signal?.throwIfAborted();
        checked.rethrow();
        // Anything else unusual in the file: the check is given up, and the text is read as before.
      }
    }
    if (!pictures) parsed = undefined;
    const maxTextBytes = input?.maxTextBytes ?? Number.POSITIVE_INFINITY;
    const mostDrawn = Math.max(PDF_ALLOWANCE, bytes.byteLength * MAX_PDF_EXPANSION);
    const tooMuchText = () => new Error(maxTextBytes <= mostDrawn
      ? `This PDF holds more than ${formatBytes(maxTextBytes)} of text, more than is kept from one file. Split it, and attach the part you need.`
      : `This PDF draws more than ${formatBytes(mostDrawn)} of text, over ${MAX_PDF_EXPANSION} times its size. A file that grows that much is not read: it may be built to exhaust the server.`);
    const textLimit = Math.min(maxTextBytes, mostDrawn);
    const texts: string[] = [];
    const geometry: PageGeometry[] = [];
    /** Each page's size and its highest and lowest tables, for the tables joined across pages (TOOLS-7). */
    const shapes: Array<Omit<JoinPage, "lines"> | undefined> = [];
    /** Each page's table rows below a gap, as indexes of the lines of its text (decision 39). */
    const pageGaps: number[][] = [];
    // The lines set larger than the body: the outline of a PDF whose text gives few headings (0.10.0).
    const headingFinder = new PdfHeadingFinder();
    /** The page objects read so far: a page tree that lists one page twice is refused. */
    const seen = new Set<string>();
    // pdf.js reads a page through promises that never let a timer or another request run: other
    // requests get a turn every few milliseconds, or a 2,000-page file holds the server for seconds.
    const slicer = new TimeSlicer(signal);
    let textBytes = 0;
    let hasText = false;
    for (let number = 1; number <= document.numPages; number++) {
      signal?.throwIfAborted();
      const page = await document.getPage(number);
      const ref = page.ref;
      if (ref) {
        const key = `${ref.num} ${ref.gen}`;
        if (seen.has(key)) throw new Error(REPEATED_PAGE);
        seen.add(key);
      }
      const content = await page.getTextContent();
      const items = (content.items as unknown[]).filter((item): item is PdfTextItem => typeof (item as PdfTextItem).str === "string");
      const transform = page.getViewport({ scale: 1 }).transform as number[];
      headingFinder.addPage(number, items);
      let text = "";
      let found: LayoutBox[] = [];
      let gaps: number[] = [];
      if (tables) {
        try {
          ({ text, tables: found, gaps } = layoutPage(items, transform));
        } catch {
          // Unusual geometry must never lose a page: fall back to the plain order.
          text = plainPageText(items);
          found = [];
          gaps = [];
        }
      } else {
        text = plainPageText(items);
      }
      // The lines the trim takes off the top move the rows below a gap up.
      if (gaps.length > 0) {
        const lead = text.slice(0, text.length - text.trimStart().length);
        const removed = lead.split("\n").length - 1;
        gaps = gaps.map((line) => line - removed).filter((line) => line >= 0);
      }
      text = text.trim();
      if (text) hasText = true;
      // Counted as it is read: a small file can draw far more text than its own size.
      textBytes += utf8Bytes(text);
      if (textBytes > textLimit) throw tooMuchText();
      texts.push(text);
      pageGaps.push(gaps);
      geometry.push({ view: page.view, transform, tables: found });
      try {
        shapes.push(found.length > 0 ? joinShapes(found, items, page.view, transform) : undefined);
      } catch {
        // Unusual geometry joins nothing: the page's tables stay its own.
        shapes.push(undefined);
      }
      page.cleanup();
      input?.onProgress?.({ done: number, total: document.numPages, unit: "pages" });
      await slicer.maybePause();
    }
    if (!hasText) {
      // A scan has nothing to search, but a short one can be read by looking at its pages, when the
      // caller says that they can be shown. Every page then says that it has no text.
      const most = input?.scannedPages ?? 0;
      if (most <= 0) throw new Error("This PDF has no text layer (it may be scanned). It needs OCR before it can be searched.");
      if (document.numPages > most) {
        throw new Error(`This PDF has no text layer (it may be scanned) and ${document.numPages} pages. Without text it can only be read by looking at its pages, which works for up to ${most} ${plural(most, "page")}. It needs OCR first.`);
      }
    }
    // Which pages show a picture. Undefined when that could not be found out: then none is marked.
    const looked = pageProgress(input, "pictures");
    const pictured = pictures ? await findPicturePages(parsed, geometry, signal, looked.report) : undefined;
    signal?.throwIfAborted();
    looked.rethrow();
    const pages = texts.map((text, index) => `--- Page ${index + 1} ---\n${pictured?.[index] ? `${PICTURE_ON_PAGE}\n` : ""}${text ? ownLines(text) : PAGE_WITHOUT_TEXT}`);
    const headings = headingFinder.headings();
    const pageLabels = await printedPageLabels(document);
    signal?.throwIfAborted();
    return { text: pages.join("\n\n"), pages: document.numPages, ...(headings.length > 0 ? { headings } : {}), ...pageFindings(texts, shapes, pictured, pageGaps), ...(pageLabels ? { pageLabels } : {}) };
  };
}

/**
 * The labels a PDF prints on its pages (its /PageLabels: "i", "ii", "A-1"), from pdf.js, for the
 * pages whose label is not their number: [page, label] in page order, at most `MAX_PAGE_LABELS`.
 * Ingest cleans and cuts them (`DocumentMeta.pageLabels`). Undefined for a PDF without labels, or
 * when they cannot be read: a label is never guessed. The text is not changed. New in 0.99.16 (FMT-10).
 */
async function printedPageLabels(document: { getPageLabels(): Promise<Array<string> | null> }): Promise<Array<[number, string]> | undefined> {
  let labels: unknown;
  try {
    labels = await document.getPageLabels();
  } catch {
    return undefined;
  }
  if (!Array.isArray(labels)) return undefined;
  const differ: Array<[number, string]> = [];
  for (let index = 0; index < labels.length && differ.length < MAX_PAGE_LABELS; index++) {
    const label = labels[index];
    if (typeof label === "string" && label !== "" && label !== String(index + 1)) differ.push([index + 1, label]);
  }
  return differ.length > 0 ? differ : undefined;
}

/**
 * What a PDF's pages tell besides their text, as lines of the text the extractor returns (each
 * page is "--- Page N ---", the picture note when the page has one, then its text, and a blank line
 * before the next page): the tables that run on across pages (`tableJoins`, TOOLS-7), the running
 * headers and footers (`runningLines`, FMT-31), and the table rows below a gap on their page
 * (`tableGaps`, decision 39: `gaps` gives each page's, as indexes of the lines of its text, as
 * `layoutPage` finds them). The text itself is not changed.
 */
export function pageFindings(texts: readonly string[], shapes: ReadonlyArray<Omit<JoinPage, "lines"> | undefined>, pictured: readonly boolean[] | undefined, gaps?: ReadonlyArray<readonly number[]>): Pick<ExtractedText, "tableJoins" | "runningLines" | "tableGaps"> {
  const lines = texts.map((text) => (text ? text.split("\n") : []));
  // The line of the text where each page's own text starts.
  const starts: number[] = [];
  let line = 1;
  texts.forEach((_, index) => {
    const head = pictured?.[index] ? 2 : 1;
    starts.push(line + head);
    line += head + Math.max(1, lines[index]!.length) + 1;
  });
  // Past the most lines kept, the rest are left out: those rows only lose the gap rule.
  const tableGaps = (gaps ?? []).flatMap((page, index) => (index < texts.length ? page.filter((at) => at < lines[index]!.length).map((at) => starts[index]! + at) : [])).slice(0, MAX_META_LINES);
  const gapped = tableGaps.length > 0 ? { tableGaps } : {};
  if (texts.length < 2) return gapped;
  const running = new RunningLines(lines);
  const tableJoins = decidePageJoins(lines.map((page, index) => ({ lines: page, ...shapes[index] })), running)
    .slice(0, MAX_META_LINES)
    .map((join) => ({ page: join.page, lines: [starts[join.page - 2]! + join.after + 1, starts[join.page - 1]! + join.before - 1] as [number, number], ...(join.flagged ? { flagged: true } : {}) }));
  const found = lines.flatMap((_, page) => running.runningOf(page).map((index) => starts[page]! + index));
  // Past the most lines kept, none are: cut, the later pages' headers would be counted as matches
  // and the earlier ones' apart (since 0.99.15's review).
  const runningLines = found.length <= MAX_META_LINES ? found : [];
  return { ...(tableJoins.length > 0 ? { tableJoins } : {}), ...(runningLines.length > 0 ? { runningLines } : {}), ...gapped };
}

export const defaultExtractors: Record<DocumentFormat, Extractor> = {
  text: plainText,
  markdown: plainText,
  log: plainText,
  json: plainText,
  csv: plainText,
  pdf: createPdfExtractor(),
  docx,
  pptx,
  xlsx,
  html,
};

/** The extractor of a format: the application's own (`LargeFilesOptions.extractors`), or the built-in one. */
export function extractorFor(format: DocumentFormat, extractors: Partial<Record<DocumentFormat, Extractor>> = {}): Extractor {
  return extractors[format] ?? defaultExtractors[format];
}

export async function extractText(
  bytes: Uint8Array,
  input: ExtractInput,
  extractors: Partial<Record<DocumentFormat, Extractor>> = {},
): Promise<ExtractedText> {
  return extractorFor(input.format, extractors)(bytes, input);
}
