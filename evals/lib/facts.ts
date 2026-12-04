// The facts an answer must hold, and how each is checked. A fact is checked on the answer's text
// only: never on what the model was sent. Since 0.99.16 (CIT-16) the text is the one the user sees
// (`citationMarkers: "remove"`), and `mustCite` reads the answer's sources.
import { checkCitations, type CitationCheck, type DocumentFormat, type Evidence, type SourceLocator } from "../../src/index.js";

/**
 * What an answer must hold. Each is checked on the answer with its markdown emphasis (`**`, `_`,
 * backticks) and direction marks taken out, and its spaces made single:
 * - `{ number, tolerance }`: a number anywhere in the answer, within `tolerance` of it (0.005 when
 *   not given; thousands separators are read: 4,167.90 is 4167.9). An answer that lists its rows
 *   and gives the total after them passes. Whether the answer leads with the number (it is in its
 *   first 3 non-empty lines) is reported apart, as `leads` on the result of a fact that passed: it
 *   never changes the verdict (until 0.99.17 it was the rule, and failed right answers about half
 *   the time). With `near`, the number must stand after that label on its line, anywhere in the
 *   answer, before any of the `stop` labels: a value tied to its row, where several numbers
 *   compete. When the label ends its line (only spaces, a colon, emphasis or a list marker follow
 *   it), the value may stand on the next non-empty line ("Total:" then "- 500"). The numbers of
 *   citations are not read ("L12", "[6]", "⟦6⟧"), nor those of rows ("Row 6", "שורה 6"), unless the
 *   fact is of `kind` "row": then the row is the answer;
 * - `{ says }`: one of these texts or patterns;
 * - `{ mustCite }`: a source of `document` at a place that holds `text`: with the answer's sources
 *   (`AskResult.sources`, 0.99.16), one whose cited lines hold it or whose locator covers it; on an
 *   answer kept with its citations, a line citation read by `checkCitations` ("not checked yet"
 *   while it is not available), which names the file, or the question has that file alone;
 * - `{ mustNotClaim }`: none of this text, pattern, or number (a number read as for `number`, from
 *   the whole answer, within 0.005 of it);
 * - `{ rows: { document, valid } }`: every sheet row the answer names is one of `valid`, the Excel
 *   rows of the answer in the workbook `document`: a right number told with a wrong row fails
 *   (0.99.13). It reads "Row N", "שורה N", "שורות N-M" and the list that follows ("שורה 55, 108,
 *   161", "שורות 5, 7 ו-9"; a range by its two ends), not line citations (L55). An answer that
 *   names no row passes;
 * - `{ language: "he" }`: at least 60% of the answer's letters are Hebrew letters, once citations,
 *   file names, numbers, code (a quoted log line), identifiers (payments-service, /api/v2), names
 *   and acronyms (words that start with a capital), and Latin words in quotes or in parentheses
 *   with no Hebrew (a gloss) are left out.
 */
export type Fact = (
  | { number: number; tolerance?: number; near?: { label: string; stop?: string[] }; kind?: "row" }
  | { says: string | RegExp | Array<string | RegExp> }
  | { mustCite: { document: string; text: string } }
  | { mustNotClaim: string | RegExp | { number: number; kind?: "row" } }
  | { rows: { document: string; valid: number[] } }
  | { language: "he" }
) & {
  /** The fact in words, for the report, in place of its pattern: "says 09:31". A recording compares facts by these words. */
  name?: string;
};

/** How a fact came out: "not checked yet" when what checks it is not in this version. */
export type FactStatus = "pass" | "fail" | "not checked yet";
export type FactResult = {
  fact: string;
  status: FactStatus;
  detail?: string;
  /**
   * On a number fact with no `near` that passed: the number is in the answer's first 3 non-empty
   * lines. Reported ("Answers that lead with their number"), and never part of `status`.
   */
  leads?: boolean;
};

/** A source of an answer as the evals keep it: `CitedSource` without its quote. */
export type FactSource = { documentId?: string; from: number; to: number; form: "line" | "row"; locators: SourceLocator[]; seen?: string; reason?: string };

/** What a check needs beyond the text: the evidence of the answer, and the documents' names and lines. */
export type FactContext = {
  evidence: Evidence[];
  names: Record<string, string>;
  formats: Record<string, DocumentFormat>;
  linesWith(id: string, phrase: string): number[];
  /** `AskResult.citations`, when the version fills it. */
  citations?: CitationCheck;
  /** The documents of the question: a citation without a file name goes with its one document. All of `names` when not given. */
  documentIds?: string[];
  /**
   * The answer's sources (`AskResult.sources`), when its citations were taken out of the text
   * (0.99.16): `mustCite` reads them, not the text. Absent for an answer kept with its citations.
   */
  sources?: FactSource[];
  /** Where a line of a document is, as a chip says it: `mustCite` takes a source whose locator covers it. */
  locatorOf?(id: string, line: number): SourceLocator | undefined;
};

/** A fact in words, for the report. */
export function describeFact(fact: Fact): string {
  if (fact.name) return fact.name;
  if ("number" in fact) return `number ${fact.number}${fact.tolerance ? ` ±${fact.tolerance}` : ""}${fact.near ? ` next to ${fact.near.label}` : ""}`;
  if ("says" in fact) return `says ${[fact.says].flat().map(String).join(" or ")}`;
  if ("mustCite" in fact) return `cites ${fact.mustCite.document} at "${fact.mustCite.text}"`;
  if ("mustNotClaim" in fact) {
    const claim = fact.mustNotClaim;
    return `does not claim ${typeof claim === "object" && !(claim instanceof RegExp) ? `the number ${claim.number}` : String(claim)}`;
  }
  if ("rows" in fact) {
    const { valid, document } = fact.rows;
    const listed = valid.length <= 3 ? valid.join(", ") : `${valid.slice(0, 3).join(", ")} … ${valid.at(-1)} (${valid.length} rows)`;
    return `names only ${valid.length === 1 ? "row" : "rows"} ${listed} of ${document}`;
  }
  return `answers in ${fact.language === "he" ? "Hebrew" : fact.language}`;
}

/** The numbers of a text, with thousands separators read. */
export function numbersIn(text: string): number[] {
  const plain = text.replace(/(?<=\d)[,٬’'](?=\d{3}(?!\d))/g, "");
  return [...plain.matchAll(/(?<![\d.])\d+(?:\.\d+)?/g)].map((match) => Number(match[0]));
}

/**
 * A sheet row the answer names, with the list or range that follows it: "Row 32", "rows 53, 106 and
 * 159", "שורה 55, 108, 161", "בשורות 5, 7 ו-9", "שורות 53-106", "שורה מס' 8". "22 rows" names
 * none: the number comes first.
 */
const ROW_REF = /(?<![\p{L}\p{N}_])(?:[בלמוהכש]{0,2}שור(?:ה|ות)|[Rr]ows?)\s+(?:(?:מס['׳"]?|מספר)\s*)?(\d{1,7}(?:\s*(?:,|;|[-–—־]|ו[-־]?|and|&|עד|to)\s*\d{1,7})*)(?![\p{L}\p{N}_])/gu;

/** The sheet rows an answer names (see `ROW_REF`), in order, a row named twice twice. */
export function rowsNamed(text: string): number[] {
  return [...plainAnswer(text).matchAll(ROW_REF)].flatMap((match) => (match[1]!.match(/\d+/g) ?? []).map(Number));
}

/**
 * A number of a citation or row list: not the start of a number with thousands ("4,500") or a
 * decimal, which is a value (F53).
 */
const ITEM = String.raw`\d{1,7}(?![,٬’']\d{3}(?!\d))(?!\.\d)`;
/** A singular reference's range: "5-7" (no spaces) or "5 to 7". "Row 32 - 250" and "line 12, 15" keep the value. */
const RANGE = String.raw`(?:[-–—־]${ITEM}|[ \t]+(?:to|עד)[ \t]+${ITEM})?`;
/** A plural reference's list ("rows 5, 7 and 9", "שורות 5, 7 ו-9", "lines 10-11"), on its own line only. */
const LIST = (separators: string) => String.raw`(?:[ \t]*(?:${separators})[ \t]*${ITEM})*`;
const EDGE_BEFORE = String.raw`(?<![\p{L}\p{N}_])`;
const EDGE_AFTER = String.raw`(?![\p{L}\p{N}_])`;

/**
 * Citation forms whose numbers are no answer: "L12", "L12-14", "L12, L15", "line 12", "line 12-14",
 * "lines 12–14", "lines 12, 15", "[6]", "[6, 7]", "⟦6⟧". A singular "line" takes one number or a
 * range, so "line 12, 15" keeps the 15 (decision 6); no form crosses a line break; a bracket holds
 * at most 3 digits, so "[2026]" is a value (F53).
 */
const CITATION_NUMBERS = new RegExp(
  [
    String.raw`\bL\d+(?:[ \t]*[-–][ \t]*L?${ITEM}|[ \t]*,[ \t]*L\d+)*\b`,
    String.raw`${EDGE_BEFORE}line[ \t]+${ITEM}${RANGE}${EDGE_AFTER}`,
    String.raw`${EDGE_BEFORE}lines[ \t]+${ITEM}${LIST("[-–]|,|and|to")}${EDGE_AFTER}`,
    String.raw`\[[ \t]*\d{1,3}(?:[ \t]*[,–-][ \t]*\d{1,3})*[ \t]*\]`,
    String.raw`⟦\s*\d+(?:\s*[,–-]\s*\d+)*\s*⟧`,
  ].join("|"),
  "giu",
);

/**
 * The rows a text names, as `withoutCitations` takes them out: like `ROW_REF`, but a singular "Row
 * 32" / "שורה 32" takes one number or a range, and a plural takes its list on its own line only,
 * so a value after the row ("Row 32 - 250", "שורה 32, 250", "Row 6\n- 4,500") is kept (F53).
 */
const ROW_NUMBERS = new RegExp(
  `${EDGE_BEFORE}(?:` +
    String.raw`(?:[בלמוהכש]{0,2}שורה|[Rr]ow)[ \t]+(?:(?:מס['׳"]?|מספר)[ \t]*)?${ITEM}${RANGE}` +
    "|" +
    String.raw`(?:[בלמוהכש]{0,2}שורות|[Rr]ows)[ \t]+(?:(?:מס['׳"]?|מספר)[ \t]*)?${ITEM}${LIST(",|;|[-–—־]|ו[-־]?|and|&|עד|to")}` +
    `)${EDGE_AFTER}`,
  "gu",
);

/** A citation mark as the model writes it (`modelText`): two brackets, on one line. Read here as text: what is in it is no answer. */
const MARK = /\[\[([^[\]\n]{1,300})\]\]/gu;

/**
 * The text without the numbers of its citations, whose numbers are no answer (0.99.16, CIT-16):
 * a citation mark whole (0.99.17), "L12", "line 12", "[6]", "⟦6⟧", and the rows it names ("Row 6",
 * "שורה 6", "שורות 5, 7 ו-9"), unless `rows` is true: for a fact of kind "row", whose answer is a row.
 */
export function withoutCitations(text: string, rows = false): string {
  // A citation mark (0.99.17), "[[budget-1:Sheet 1:Row 32]]": the numbers of its file and its sheet
  // are no answer, and neither are its places, but the row of a fact of kind "row".
  const unmarked = text.replace(MARK, (_whole, inside: string) => (rows ? ` ${inside.slice(inside.lastIndexOf(":") + 1)} ` : " "));
  const plain = unmarked.replace(CITATION_NUMBERS, " ");
  return rows ? plain : plain.replace(ROW_NUMBERS, " ");
}

/** The first `count` non-empty lines of a text: where the number of an answer that leads with it stands. */
export function headlineOf(text: string, count = 3): string {
  return text.split("\n").filter((line) => line.trim() !== "").slice(0, count).join("\n");
}

/**
 * The answer as its facts read it: NFC, without direction marks, without markdown emphasis
 * ("ברבעון **2**" reads "ברבעון 2"), with single spaces. An underscore inside a word stays.
 */
export function plainAnswer(text: string): string {
  return text
    .normalize("NFC")
    .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "")
    .replace(/[*`~]/g, "")
    .replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, "")
    .replace(/[ \t\u00A0\u202F]+/g, " ");
}

const matches = (text: string, pattern: string | RegExp) => (typeof pattern === "string" ? text.toLowerCase().includes(plainAnswer(pattern).toLowerCase()) : new RegExp(pattern.source, pattern.flags.replace("g", "")).test(text));

/** A word as a pattern that does not match inside a longer word ("east" is not in "least"). */
const word = (text: string, flags = "giu") => new RegExp(`(?<![\\p{L}\\p{N}])${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, flags);

/** What may follow a label that ends its line: spaces, a colon, markdown emphasis, a list marker. */
const ENDS_LINE = /^[\s:*_`~\-–—•·]*$/;

/**
 * The text after each `label` on its line, up to the first `stop` label: where a value tied to it
 * stands. A label that ends its line ("Total:") has its value on the next non-empty line ("- 500"),
 * read up to the first `stop` label too.
 */
function textNear(text: string, near: { label: string; stop?: string[] }): string[] {
  const out: string[] = [];
  const lineEnd = (from: number) => {
    const at = text.indexOf("\n", from);
    return at < 0 ? text.length : at;
  };
  const upToStop = (from: number, to: number) => {
    let end = to;
    for (const stop of near.stop ?? []) {
      const found = word(stop).exec(text.slice(from, end));
      if (found) end = from + found.index;
    }
    return text.slice(from, end);
  };
  for (const match of text.matchAll(word(near.label))) {
    const from = match.index + match[0].length;
    const to = lineEnd(from);
    if (!ENDS_LINE.test(text.slice(from, to))) {
      out.push(upToStop(from, to));
      continue;
    }
    // The label ends its line: the next line that is not empty holds its value.
    let next = to + 1;
    while (next < text.length && text.slice(next, lineEnd(next)).trim() === "") next = lineEnd(next) + 1;
    out.push(next < text.length ? upToStop(next, lineEnd(next)) : "");
  }
  return out;
}

/** Numbers as a detail lists them: all of 12 or fewer, else the first 6 and the last 6, so a total given last is shown. */
const listed = (values: number[]) => (values.length === 0 ? "none" : values.length <= 12 ? values.join(", ") : `${values.slice(0, 6).join(", ")} … ${values.slice(-6).join(", ")}`);

/**
 * Where `text` cites `document`, read by `checkCitations` as it reads `AskResult.citations`: the
 * file name next to a citation, ranges, "line N", the Hebrew "שורה N". `cited` is the first line of
 * each citation of the document; `at` is true when one of them holds a line of `lines`.
 * `CitationCheck` lists only the citations of lines that were not shown, with the first such line:
 * so the document is shown whole but `lines` for `at`, and not at all for `cited`.
 */
export function citationsAt(text: string, document: string, lines: number[], context: Pick<FactContext, "names" | "formats" | "documentIds">): { at: boolean; cited: number[] } {
  const ids = context.documentIds ?? Object.keys(context.names);
  const names = Object.fromEntries([...ids, document].map((id) => [id, context.names[id] ?? id]));
  const name = names[document]!;
  const linesOf = (check: CitationCheck) => check.unsupported.filter((entry) => entry.document === name).map((entry) => entry.line);
  const wanted = [...new Set(lines)].filter((line) => Number.isInteger(line) && line > 0).sort((a, b) => a - b);
  const others: Array<[number, number]> = [];
  let from = 1;
  for (const line of wanted) {
    if (line > from) others.push([from, line - 1]);
    from = line + 1;
  }
  others.push([from, Number.MAX_SAFE_INTEGER]);
  const at = wanted.length > 0 && linesOf(checkCitations(text, [{ tool: "fact", documentId: document, lines: others }], names, context.formats)).some((line) => wanted.includes(line));
  return { at, cited: linesOf(checkCitations(text, [], names, context.formats)) };
}

/**
 * The share of an answer's letters that are Hebrew letters, once citations, file names, numbers,
 * code, identifiers, names, acronyms and Latin glosses are left out. Niqqud and gershayim are not
 * letters, so the share is never above 1.
 */
export function hebrewShare(text: string, names: string[] = []): number {
  // Code blocks and code spans quote the file (a log line), in its language, not the answer's.
  let plain = text.normalize("NFC").replace(/```[\s\S]*?(?:```|$)/g, " ").replace(/`[^`\n]*`/g, " ");
  for (const name of names) plain = plain.split(name.normalize("NFC")).join(" ");
  plain = plain
    .replace(/\([^()]*\bL\d+[^()]*\)/g, " ")
    .replace(/\bL\d+(?:-\d+)?/g, " ")
    // A gloss in parentheses with no Hebrew in it: "(card processor timeout after 30000ms)".
    .replace(/\([^()\p{Script=Hebrew}]*\)/gu, " ")
    .replace(/[`"“”'‘’][A-Za-z0-9 ._:/,()-]+[`"“”'‘’]/g, " ")
    .replace(/[\w.-]+\.(?:docx|xlsx|pptx|csv|pdf|log|md|txt)\b/gi, " ")
    // Identifiers: payments-service, db-2, /api/v2/payments, worker_3, a.b.
    .replace(/\/?[A-Za-z0-9]+(?:[-_/.:@][A-Za-z0-9]+)+\/?/g, " ")
    .replace(/\b\w*\d\w*\b/g, " ")
    // Names and acronyms: Northwind Traders, Payments API, East. An English answer still has its
    // small words (the, is, of), so it stays mostly Latin.
    .replace(/\b[A-Z][A-Za-z]*\b/g, " ");
  const hebrew = (plain.match(/(?=\p{Script=Hebrew})\p{L}/gu) ?? []).length;
  const letters = (plain.match(/\p{L}/gu) ?? []).length;
  return letters === 0 ? 0 : hebrew / letters;
}

/** `AskResult.citations`, else `checkCitations` of the text; undefined for a version whose checkCitations is a stub. */
export function citationsOf(text: string, context: FactContext): CitationCheck | undefined {
  if (context.citations) return context.citations;
  try {
    return checkCitations(text, context.evidence, context.names, context.formats);
  } catch (error) {
    if (error instanceof Error && /not available yet/.test(error.message)) return undefined;
    throw error;
  }
}

/** How far a number of the answer may be from a number fact's, or from a claimed number, when the fact names no tolerance. */
const DEFAULT_TOLERANCE = 0.005;

/** Checks one fact on an answer. */
export function checkFact(fact: Fact, text: string, context: FactContext): FactResult {
  const named = describeFact(fact);
  const result = (ok: boolean, detail?: string): FactResult => ({ fact: named, status: ok ? "pass" : "fail", ...(detail && !ok ? { detail } : {}) });
  const plain = plainAnswer(text);
  if ("number" in fact) {
    const tolerance = fact.tolerance ?? DEFAULT_TOLERANCE;
    const read = withoutCitations(plain, fact.kind === "row");
    const near = (value: number) => Math.abs(value - fact.number) <= tolerance;
    if (fact.near) {
      const found = textNear(read, fact.near).map(numbersIn);
      return result(found.some((values) => values.some(near)), found.length ? `numbers next to ${fact.near.label}: ${found.flat().slice(0, 12).join(", ") || "none"}` : `${fact.near.label} is not in the answer`);
    }
    // The gate: the number is in the answer. Reported apart: the answer leads with it.
    const found = numbersIn(read);
    if (!found.some(near)) return result(false, `numbers in the answer: ${listed(found)}`);
    return { ...result(true), leads: numbersIn(headlineOf(read)).some(near) };
  }
  if ("says" in fact) return result([fact.says].flat().some((pattern) => matches(plain, pattern)), "not in the answer");
  if ("mustNotClaim" in fact) {
    const claim = fact.mustNotClaim;
    // A claimed number is compared as a number fact is: within the default tolerance.
    if (typeof claim === "object" && !(claim instanceof RegExp)) return result(!numbersIn(withoutCitations(plain, claim.kind === "row")).some((value) => Math.abs(value - claim.number) <= DEFAULT_TOLERANCE), `the answer gives ${claim.number}`);
    return result(!matches(plain, claim), "the answer has it");
  }
  if ("rows" in fact) {
    const { document, valid } = fact.rows;
    const wrong = [...new Set(rowsNamed(text))].filter((row) => !valid.includes(row));
    // A wrong row that is the text line of a right one: the model counted lines, not Excel rows.
    const why = (row: number) => {
      const meant = valid.find((excel) => context.linesWith(document, `Row ${excel}:`).includes(row));
      return meant === undefined ? `row ${row} is not a row of the answer` : `row ${row} is text line ${row}, Excel row ${meant}`;
    };
    return result(wrong.length === 0, wrong.map(why).join("; "));
  }
  if ("language" in fact) {
    const share = hebrewShare(text, Object.values(context.names));
    return result(share >= 0.6, `${Math.round(share * 100)}% of its letters are Hebrew`);
  }
  // mustCite on an answer whose citations were taken out: a source of the document at the place.
  if (context.sources) return sourceAt(fact.mustCite, context.sources, context, result);
  // mustCite: a citation of the document, as checkCitations reads it, at a line that holds the text.
  if (!citationsOf(text, context)) return { fact: named, status: "not checked yet", detail: "checkCitations is not available in this version" };
  const lines = context.linesWith(fact.mustCite.document, fact.mustCite.text);
  const { at, cited } = citationsAt(text, fact.mustCite.document, lines, context);
  return result(at, `cited ${cited.length ? `L${cited.join(", L")}` : "nothing"} of ${context.names[fact.mustCite.document] ?? fact.mustCite.document}; the fact is at ${lines.length ? `L${lines.join(", L")}` : "no line"}`);
}

/** True when `outer` covers the place `inner` names: the same kind, sheet, section or file, and a range that holds it. */
export function locatorCovers(outer: SourceLocator, inner: SourceLocator): boolean {
  const within = (from: number, to: number | undefined, at: number, atTo?: number) => from <= at && (atTo ?? at) <= (to ?? from);
  switch (outer.kind) {
    case "row":
      return inner.kind === "row" && (outer.sheetIndex === undefined || outer.sheetIndex === inner.sheetIndex) && within(outer.row, outer.toRow, inner.row, inner.toRow);
    case "page":
      return inner.kind === "page" && within(outer.page, outer.toPage, inner.page, inner.toPage);
    case "slide":
      return inner.kind === "slide" && within(outer.slide, outer.toSlide, inner.slide, inner.toSlide) && Boolean(outer.notes) === Boolean(inner.notes);
    case "line":
      return inner.kind === "line" && outer.line !== undefined && inner.line !== undefined && within(outer.line, outer.toLine, inner.line, inner.toLine);
    case "section":
      // The same headings and, when the fact's line has one, the same numbering.
      return inner.kind === "section" && JSON.stringify(outer.headings ?? []) === JSON.stringify(inner.headings ?? []) && (inner.numbering === undefined || outer.numbering === inner.numbering);
    case "sheet":
    case "cell":
    case "document":
      // A sheet or the file alone covers no one place.
      return false;
  }
}

/** A source in the report's words: "L17-18" or "Row 32", and its locators. */
const sourceWords = (source: FactSource) => `${source.form === "row" ? "Row " : "L"}${source.from}${source.to !== source.from ? `-${source.to}` : ""}${source.locators.length ? ` (${source.locators.map((locator) => locator.kind).join(", ")})` : ""}`;

/** `mustCite` read from the answer's sources: one of the document whose lines hold the fact's text, or whose locator covers its line. */
function sourceAt(cite: { document: string; text: string }, sources: FactSource[], context: FactContext, result: (ok: boolean, detail?: string) => FactResult): FactResult {
  const lines = context.linesWith(cite.document, cite.text);
  const own = sources.filter((source) => source.documentId === cite.document);
  const places = context.locatorOf ? lines.flatMap((line) => {
    const locator = context.locatorOf!(cite.document, line);
    return locator ? [locator] : [];
  }) : [];
  const at = own.some((source) => (source.form === "line" && lines.some((line) => source.from <= line && line <= source.to)) || source.locators.some((outer) => places.some((inner) => locatorCovers(outer, inner))));
  return result(at, `sources of ${context.names[cite.document] ?? cite.document}: ${own.length ? own.map(sourceWords).join(", ") : "none"}; the fact is at ${lines.length ? `L${lines.join(", L")}` : "no line"}`);
}
