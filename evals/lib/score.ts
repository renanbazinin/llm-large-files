// How an answer's citations came out (0.99.16, CIT-16): where each citation the model wrote went,
// and how many of the answer's sentences that state a fact carry a chip. Every citation the model
// wrote is counted: the chips (`AskResult.anchors`) and what was left in the text. Read from the
// answer as the user sees it (`citationMarkers: "remove"`), its sources and its `lineTalk`.
import type { CitationAnchor, LineTalk, SourceLocator } from "../../src/index.js";
import { checkFact, locatorCovers, numbersIn, plainAnswer, withoutCitations, type Fact, type FactContext, type FactResult, type FactSource } from "./facts.js";

/** A chip as the evals keep it. */
export type AnchorRun = Pick<CitationAnchor, "at" | "status" | "kind" | "sources">;
/** A source as the evals keep it: `CitedSource` without its quote, with its key. */
export type SourceRun = FactSource & { key: string };

/**
 * Where the citations of one answer went. `written` is every citation the model wrote: each chip,
 * and each one left in the text. A resolved chip is "right" when one of its sources covers a place
 * a fact of the question names (a `mustCite` text, a `rows` row), "wrong" when it opens a row of a
 * workbook a `rows` fact does not allow, else "resolved" (no place to judge it by).
 */
export type Destinations = {
  right: number;
  wrong: number;
  resolved: number;
  ambiguous: number;
  unresolved: number;
  /** Line or row talk left in the shown text (`lineTalk` harmful mentions), and empty brackets left where a citation was ("[]", "[](file)", "()"). */
  leftInText: number;
  /** Facts that hold on what the model wrote and not on what the user sees: what the answer needed went with a citation mark. */
  removedButNeeded: number;
  /** Chips put into words because the answer needed the place (`kind: "converted"`): none since 0.99.17, counted in results of earlier builds. Also counted by status. */
  converted: number;
};

export type CitationScore = {
  /** Every citation the model wrote: chips, and citations left in the text. */
  written: number;
  destinations: Destinations;
  /** At least one chip resolved: an answer with a valid chip. */
  validChip: boolean;
  /** `lineTalk.verdict` is "harmful". */
  harmful: boolean;
  /** Wrong workbook rows: in the text (`lineTalk`) and in chips. */
  wrongWorkbookRows: number;
  /** Sentences of the answer that state a fact, and those of them with a chip. */
  coverage: { sentences: number; withChip: number };
};

/** Empty brackets left where a citation was taken out: "[]", "[](file)", "()". */
const RESIDUE = /\[\s*\]\([^()\n]*\)|\[\s*\]|\(\s*\)/g;

/** The places the facts of a question name: the lines and locators of a `mustCite` text, and the rows a `rows` fact allows. */
type Place = { document: string; lines: number[]; locators: SourceLocator[] };

function placesOf(facts: Fact[], context: FactContext): Place[] {
  const places: Place[] = [];
  for (const fact of facts) {
    if ("mustCite" in fact) {
      const lines = context.linesWith(fact.mustCite.document, fact.mustCite.text);
      places.push({ document: fact.mustCite.document, lines, locators: lines.flatMap((line) => context.locatorOf?.(fact.mustCite.document, line) ?? []) });
    } else if ("rows" in fact) {
      const lines = fact.rows.valid.flatMap((row) => context.linesWith(fact.rows.document, `Row ${row}:`));
      const locators = lines.flatMap((line) => context.locatorOf?.(fact.rows.document, line) ?? []);
      places.push({ document: fact.rows.document, lines, locators: locators.length ? locators : fact.rows.valid.map((row): SourceLocator => ({ kind: "row", row })) });
    }
  }
  return places;
}

/** True when a source covers a place: its cited lines hold one of the place's lines, or a locator covers one of its locators. */
const covers = (source: FactSource, place: Place) => source.documentId === place.document
  && ((source.form === "line" && place.lines.some((line) => source.from <= line && line <= source.to)) || source.locators.some((outer) => place.locators.some((inner) => locatorCovers(outer, inner))));

/** A chip of a resolved row that a `rows` fact of its document does not allow. */
function wrongRow(source: FactSource, facts: Fact[]): boolean {
  return facts.some((fact) => "rows" in fact && fact.rows.document === source.documentId
    && source.locators.some((locator) => locator.kind === "row" && Array.from({ length: (locator.toRow ?? locator.row) - locator.row + 1 }, (_, index) => locator.row + index).some((row) => !fact.rows.valid.includes(row))));
}

/** The sentences of a text with their offsets: a sentence ends at ".", "!", "?" before a space, or at a line break. */
function sentencesOf(text: string): Array<{ from: number; to: number; text: string }> {
  const out: Array<{ from: number; to: number; text: string }> = [];
  let from = 0;
  const boundary = /[.!?](?=\s)|\n/g;
  for (const match of text.matchAll(boundary)) {
    const to = match.index + match[0].length;
    if (text.slice(from, to).trim()) out.push({ from, to, text: text.slice(from, to) });
    from = to;
  }
  if (text.slice(from).trim()) out.push({ from, to: text.length, text: text.slice(from) });
  return out;
}

/** True when a sentence states a fact: a number fact's number, or a `says` fact's text. */
function states(sentence: string, facts: Fact[], context: FactContext): boolean {
  const plain = plainAnswer(sentence);
  return facts.some((fact) => {
    if ("number" in fact) {
      const tolerance = fact.tolerance ?? 0.005;
      return numbersIn(withoutCitations(plain, fact.kind === "row")).some((value) => Math.abs(value - fact.number) <= tolerance);
    }
    if ("says" in fact) return checkFact(fact, sentence, context).status === "pass";
    return false;
  });
}

/**
 * The score of one answer's citations. `facts`: the question's facts; `checked` and `modelChecked`:
 * how they came out on the shown text and on `modelText`, for "removed but needed".
 */
export function scoreCitations(input: {
  text: string;
  anchors: AnchorRun[];
  sources: SourceRun[];
  lineTalk?: Pick<LineTalk, "verdict" | "left">;
  facts: Fact[];
  checked: FactResult[];
  modelChecked?: FactResult[];
  context: FactContext;
}): CitationScore {
  const { text, anchors, sources, facts, context } = input;
  const byKey = new Map(sources.map((source) => [source.key, source]));
  const places = placesOf(facts, context);
  const destinations: Destinations = { right: 0, wrong: 0, resolved: 0, ambiguous: 0, unresolved: 0, leftInText: 0, removedButNeeded: 0, converted: 0 };
  let wrongChips = 0;
  for (const anchor of anchors) {
    if (anchor.kind === "converted") destinations.converted++;
    if (anchor.status === "ambiguous") destinations.ambiguous++;
    else if (anchor.status !== "resolved") destinations.unresolved++;
    else {
      const opened = anchor.sources.flatMap((key) => byKey.get(key) ?? []);
      if (opened.some((source) => wrongRow(source, facts))) {
        destinations.wrong++;
        wrongChips++;
      } else if (opened.some((source) => places.some((place) => covers(source, place)))) destinations.right++;
      else destinations.resolved++;
    }
  }
  destinations.leftInText = (input.lineTalk?.left.harmfulMentions ?? 0) + (text.match(RESIDUE) ?? []).length;
  if (input.modelChecked) {
    destinations.removedButNeeded = input.checked.filter((fact, index) => fact.status === "fail" && input.modelChecked![index]?.status === "pass" && !fact.fact.startsWith("cites ")).length;
  }
  const stating = sentencesOf(text).filter((sentence) => states(sentence.text, facts, context));
  // A chip at the end of a sentence, or just after it before the next one starts, is the sentence's.
  const withChip = stating.filter((sentence) => anchors.some((anchor) => anchor.at > sentence.from && anchor.at <= sentence.to + (/^\s*/.exec(text.slice(sentence.to))?.[0].length ?? 0)));
  return {
    written: anchors.length + destinations.leftInText,
    destinations,
    validChip: anchors.some((anchor) => anchor.status === "resolved"),
    harmful: input.lineTalk?.verdict === "harmful",
    wrongWorkbookRows: (input.lineTalk?.left.harmful.wrongWorkbookRow ?? 0) + wrongChips,
    coverage: { sentences: stating.length, withChip: withChip.length },
  };
}

/** The counts of the phase-2 gates over one model's questions (decision 86, D30). */
export type CitationCounts = {
  answers: number;
  /** Answers that wrote a citation, and those of them with a valid chip. */
  citing: number;
  validChip: number;
  harmful: number;
  wrongWorkbookRows: number;
  /** Chips, and their statuses. */
  chips: number;
  unresolved: number;
  ambiguous: number;
  leftInText: number;
  removedButNeeded: number;
  right: number;
  wrong: number;
  coverage: { sentences: number; withChip: number };
};

/** The counts of scored answers: answers with no score (runs of earlier versions) are left out. */
export function countCitations(scores: Array<CitationScore | undefined>): CitationCounts {
  const counts: CitationCounts = { answers: 0, citing: 0, validChip: 0, harmful: 0, wrongWorkbookRows: 0, chips: 0, unresolved: 0, ambiguous: 0, leftInText: 0, removedButNeeded: 0, right: 0, wrong: 0, coverage: { sentences: 0, withChip: 0 } };
  for (const score of scores) {
    if (!score) continue;
    counts.answers++;
    if (score.written > 0) counts.citing++;
    if (score.written > 0 && score.validChip) counts.validChip++;
    if (score.harmful) counts.harmful++;
    counts.wrongWorkbookRows += score.wrongWorkbookRows;
    const { destinations } = score;
    counts.chips += destinations.right + destinations.wrong + destinations.resolved + destinations.ambiguous + destinations.unresolved;
    counts.unresolved += destinations.unresolved;
    counts.ambiguous += destinations.ambiguous;
    counts.leftInText += destinations.leftInText;
    counts.removedButNeeded += destinations.removedButNeeded;
    counts.right += destinations.right;
    counts.wrong += destinations.wrong;
    counts.coverage.sentences += score.coverage.sentences;
    counts.coverage.withChip += score.coverage.withChip;
  }
  return counts;
}
