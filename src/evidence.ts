// What the tools showed a model, as data: the trail an application can keep with an answer, and
// the short stand-in a tool result leaves behind when the request runs out of room.
import type { ToolCall } from "./model.js";
import { sliceWhole } from "./text.js";
import { ITEMS_SHOWN, TOOL_NAMES } from "./tools.js";
import type { ToolResult } from "./types.js";
import { ALL_UNITS_ON, type Units } from "./units.js";
import { showsRowsText } from "./workbook-view.js";

/** A range of lines or pages, 1-based, both ends included. */
export type NumberRange = [from: number, to: number];

/** What one tool call showed the model of one document. */
export type Evidence = {
  /** The tool that was called: "search_document", "read_document", and so on. */
  tool: string;
  documentId: string;
  /** The file's name. */
  document?: string;
  /** The lines the model was shown, as ranges in order. */
  lines?: NumberRange[];
  /** The pages it looked at (`view_pages`), or the pages those lines are on, where the tool said. */
  pages?: NumberRange[];
  /** What was searched for, or the task of a whole-file read. */
  query?: string;
  /** "keywords", "exact" or "regex", for a search. */
  mode?: string;
  /**
   * For an exact or regex search: how many lines match in the whole stored text of the file (for a
   * workbook read in part, the part read: see `DocumentMeta.partial`). More than were shown, often.
   */
  totalMatchingLines?: number;
  /** True for a whole-file read: other model calls read every line stored, and the model saw their answer. */
  whole?: boolean;
  /** The tool call it came from, as its events name it ("call_3"). Set by `askWithFiles`. New in 0.7.0. */
  callId?: string;
  /**
   * "rows" when the result showed a workbook's rows as "Row R:" lines without line numbers
   * (CIT-11): an L-number the model wrote that no field of the question's results gave is then read
   * by the cells, not as a text line (decision 61). Absent for every other result. New in 0.99.16.
   */
  presentation?: "rows";
  /**
   * For a whole-file read: what became of the citations in the notes of its parts, checked against
   * each part's own lines (CIT-13). `kept` stayed; `dropped` were taken out, by why (into another
   * part, into a part that could not be read, past the end of the file); `converted` were written in
   * another form and put in the one form the hider reads. Counts only. New in 0.99.16.
   */
  notesChecked?: { kept: number; dropped: { otherPart: number; failedPart: number; pastEnd: number }; converted: number };
  /** For a whole-file read: the lines of each part that could not be read, as ranges in order. New in 0.99.16. */
  failedParts?: NumberRange[];
  /**
   * For a whole-file read: the lines of each part that was not read because no time was left
   * (`limits.answerWithinMs`), as ranges in order. Never counted in `failedParts`. New in 0.99.17.
   */
  skippedParts?: NumberRange[];
};

/** "12-14", "12" or 12 as a range. */
function rangeOf(value: unknown): NumberRange | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return [value, value];
  if (typeof value !== "string") return undefined;
  const match = /^(\d+)(?:-(\d+))?$/.exec(value.trim());
  if (!match) return undefined;
  const from = Number(match[1]);
  const to = match[2] === undefined ? from : Number(match[2]);
  return to >= from ? [from, to] : undefined;
}

/** Ranges in order, with those that overlap or touch made one. */
export function mergeRanges(ranges: NumberRange[]): NumberRange[] {
  const sorted = [...ranges].sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  const merged: NumberRange[] = [];
  for (const [from, to] of sorted) {
    const last = merged.at(-1);
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

const defined = <T>(values: Array<T | undefined>): T[] => values.filter((value): value is T => value !== undefined);

/**
 * What a tool call showed of a document, read from the call and its result. Undefined for a call
 * that failed, named no document, or was answered with a stand-in for a dropped result.
 */
export function evidenceOf(call: ToolCall, result: ToolResult): Evidence | undefined {
  const documentId = call.args.document_id;
  // A stand-in of a file not part of the conversation any more (`removed`, 0.99.17) showed nothing either.
  if (typeof documentId !== "string" || !documentId || typeof result.error === "string" || result.dropped === true || result.removed === true) return undefined;
  const entry: Evidence = { tool: call.name, documentId, ...(typeof result.document === "string" ? { document: result.document } : {}) };
  const withRanges = (lines: NumberRange[], pages: NumberRange[]): Evidence => ({
    ...entry,
    ...(lines.length > 0 ? { lines: mergeRanges(lines) } : {}),
    ...(pages.length > 0 ? { pages: mergeRanges(pages) } : {}),
  });
  switch (call.name) {
    case TOOL_NAMES.read:
      return withRanges(defined([rangeOf(result.lines)]), defined([rangeOf(result.pages)]));
    case TOOL_NAMES.search: {
      const query = typeof call.args.query === "string" ? { query: call.args.query } : {};
      const mode = typeof result.mode === "string" ? { mode: result.mode } : {};
      if (Array.isArray(result.passages)) {
        const passages = result.passages as Array<{ lines?: unknown; pages?: unknown }>;
        return { ...withRanges(defined(passages.map((passage) => rangeOf(passage.lines))), defined(passages.map((passage) => rangeOf(passage.pages)))), ...query, ...mode };
      }
      const matches = (Array.isArray(result.matches) ? result.matches : []) as Array<{ line?: unknown; page?: unknown; before?: unknown; after?: unknown }>;
      const count = (value: unknown) => (Array.isArray(value) ? value.length : 0);
      const lines = defined(matches.map((match): NumberRange | undefined => (typeof match.line === "number" ? [Math.max(1, match.line - count(match.before)), match.line + count(match.after)] : undefined)));
      return {
        ...withRanges(lines, defined(matches.map((match) => rangeOf(match.page)))),
        ...query,
        ...mode,
        ...(typeof result.total_matching_lines === "number" ? { totalMatchingLines: result.total_matching_lines } : {}),
      };
    }
    case TOOL_NAMES.overview: {
      const total = typeof result.lines === "number" ? result.lines : 0;
      if (total < 1) return entry;
      return withRanges(total > 30 ? [[1, 30], [Math.max(1, total - 19), total]] : [[1, total]], []);
    }
    case TOOL_NAMES.analyze: {
      // A read that lists items (since 0.10.0) also showed the lines of the items in its result,
      // each checked against its quote: those can be cited.
      const items = (Array.isArray(result.items) ? result.items : []) as Array<{ line?: unknown }>;
      const lines = items.flatMap((item): NumberRange[] => (typeof item.line === "number" && Number.isInteger(item.line) && item.line > 0 ? [[item.line, item.line]] : []));
      return { ...withRanges(lines, []), whole: true, ...(typeof call.args.task === "string" ? { query: call.args.task } : {}) };
    }
    case TOOL_NAMES.aggregate: {
      // The rows read are all of the table; what can be cited is the header and each group's first
      // rows, and since 0.99.15 the rows the result lists: those of each minimum and maximum
      // (TOOLS-5), the top rows, and the total rows left out, possible or printed (TOOLS-1).
      const numbers = (value: unknown): number[] => (Array.isArray(value) ? value.filter((line): line is number => typeof line === "number") : []);
      const linesOf = (value: unknown): number[] => (Array.isArray(value) ? value.flatMap((entry) => (entry && typeof entry === "object" && typeof (entry as { line?: unknown }).line === "number" ? [(entry as { line: number }).line] : [])) : []);
      const groups = (Array.isArray(result.groups) ? result.groups : []) as Array<{ lines?: unknown; extreme_lines?: unknown }>;
      const lines = groups.flatMap((group) => [
        ...numbers(group.lines),
        ...(group.extreme_lines && typeof group.extreme_lines === "object" ? Object.values(group.extreme_lines).flatMap(numbers) : []),
      ]);
      const listed = [result.total_rows_left_out, result.total_rows_counted, result.possible_total_rows, result.printed_total_check, result.top_rows].flatMap(linesOf);
      const header = typeof result.header_line === "number" && result.header_line > 0 ? [result.header_line] : [];
      return withRanges([...header, ...lines, ...listed].map((line): NumberRange => [line, line]), []);
    }
    case TOOL_NAMES.view:
      return withRanges([], defined([rangeOf(result.pages)]));
    default:
      return entry;
  }
}

/** Below this a result is left as it is: a stand-in would save next to nothing. */
const SMALL_RESULT_CHARACTERS = 700;
/** What is kept of the answer of a whole-file read, which cannot be asked for again. */
const KEPT_ANSWER_CHARACTERS = 6_000;
const MOST_RANGES = 60;
/** The groups kept of a search with `group_by`, the largest (or, by time, the first) ones. */
const KEPT_GROUPS = 30;
/** The items kept of a whole-file read that lists them: their counts are kept whole. */
const KEPT_ITEMS = 20;
/**
 * The fields that say a whole-file read is incomplete, kept by its stand-in with the read's note
 * (since 0.99.13, LOOP-5): of a read that writes an answer, and of one that lists items. Since
 * 0.99.17 also `parts_not_read`, the parts a read left at the question's cut-off (E23).
 */
const INCOMPLETE_ANSWER_FIELDS = ["parts_that_failed", "parts_not_read", "notes_cut_short", "notes_left_out", "notes_only", "answer_cut_short", "file_read_in_part"] as const;
const INCOMPLETE_ITEMS_FIELDS = ["parts_failed", "parts_cut_short", "parts_not_read", "file_read_in_part"] as const;
/**
 * The fields of an `aggregate_table` result that say its numbers leave rows out (a workbook read in
 * part, TXT-6; rows too long to join, TOOLS-13), count rows Excel hides (TXT-5), or read a table
 * split from the one next to it (`tables_split`, decision 49: table and line numbers and a fixed
 * note): kept by its stand-in, so that a shortened result does not look complete. New in 0.99.15.
 */
const AGGREGATE_COVERAGE_FIELDS = ["coverage", "hidden_rows_matched", "without_hidden_rows", "filter_active", "tables_split"] as const;
/** The fields of an `aggregate_table` result on total rows that its stand-in keeps (since 0.99.15, TOOLS-1): at most 20 rows each. */
const KEPT_TOTALS_FIELDS = ["total_rows_left_out", "total_rows_left_out_count", "total_rows_counted", "total_rows_counted_count", "printed_total_check"] as const;
/**
 * The fields of an `aggregate_table` result that say its numbers leave cells out as Excel's SUM does
 * (numbers stored as text, cached zeros of formulas never calculated), kept by its stand-in
 * (decision 45): their notes, which hold counts and no cell, and `formula_zeros_left_out`, a count
 * per metric. `numbers_stored_as_text` is kept as its counts (`textNumberCounts`), its samples left out.
 */
const KEPT_NUMBERS_FIELDS = ["numbers_stored_as_text_note", "unlisted_text_numbers_note", "formula_zeros_left_out", "formula_zeros_note"] as const;

/** `numbers_stored_as_text` without its samples (cells of the file): each metric's count. */
function textNumberCounts(value: unknown): ToolResult | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const counts = Object.entries(value as Record<string, unknown>).flatMap(([metric, entry]) => {
    const count = entry && typeof entry === "object" ? (entry as { count?: unknown }).count : undefined;
    return typeof count === "number" ? [[metric, { count }] as const] : [];
  });
  return counts.length > 0 ? { numbers_stored_as_text: Object.fromEntries(counts) } : undefined;
}

/** The fields of `names` that `result` has, as they are. */
const fieldsOf = (result: ToolResult, names: readonly string[]): ToolResult => Object.fromEntries(names.filter((name) => result[name] !== undefined).map((name) => [name, result[name]]));

/** A stand-in's note, followed by the note of the read it stands in for, when that read is incomplete. */
const withReadNote = (note: string, readNote: unknown, incomplete: boolean): string =>
  incomplete && typeof readNote === "string" && readNote.trim() ? `${note} ${readNote.trim()}` : note;

const rangeText = ([from, to]: NumberRange) => (to > from ? `${from}-${to}` : String(from));

/**
 * A short stand-in for a tool result that is dropped from the request to make room: it keeps
 * which document it was about and which lines or pages it showed, so the model can read them
 * again, and says that it is a stand-in. Undefined when there is nothing to gain: the result is an
 * error, is small already, is such a stand-in, or is no larger than its stand-in would be (a search
 * counted by group, or an `aggregate_table` result, of a few short groups: the stand-in keeps the
 * groups and adds a note; since 0.9.0). `hadFiles` is true for a result whose files (pages) are
 * dropped with it, however small its JSON is: its stand-in is always given. The stand-in of a
 * whole-file read keeps the start of its answer (6,000 characters) or its first 20 items, and,
 * since 0.99.13, every field that says the read is incomplete, with the read's note after its own.
 */
export function stubResult(call: ToolCall, result: ToolResult, hadFiles = false): ToolResult | undefined {
  return stubResultFor(call, result, hadFiles, ALL_UNITS_ON);
}

/**
 * `stubResult` for a question's prompt units (src/units.ts): what `askWithFiles` calls, for the
 * stand-ins it sends and those it stores. Internal. New in 0.99.16: with u2, the stand-in of a read
 * that showed a workbook's rows says rows, not lines; with u3, a stand-in keeps the sheet, rows,
 * pages and sections the result showed (CIT-12).
 */
export function stubResultFor(call: ToolCall, result: ToolResult, hadFiles: boolean, units: Units): ToolResult | undefined {
  // The removed stand-in (0.99.17, E11) is kept as it is.
  if (typeof result.error === "string" || result.dropped === true || result.removed === true) return undefined;
  const shownAsRows = units.u2 && call.name === TOOL_NAMES.read && showsRowsText(result.text);
  if (hadFiles) return standIn(call, result, units, shownAsRows);
  const size = JSON.stringify(result).length;
  if (size < SMALL_RESULT_CHARACTERS) return undefined;
  const stub = standIn(call, result, units, shownAsRows);
  // A stand-in as large as the result would take more room than it makes.
  return JSON.stringify(stub).length < size ? stub : undefined;
}

/** The sections a stand-in of a search keeps, at most. */
const KEPT_SECTIONS = 10;

/** "2-4, 9" for the numbers given, in order, those next to each other joined. */
const numbersText = (numbers: readonly number[]): string => mergeRanges(numbers.map((number): NumberRange => [number, number])).map(rangeText).join(", ");

/** A workbook row line of a read's text, with or without its line number: "Row 7: |", "12| Row 7 (hidden): |". */
const ROW_OF_TEXT = /^(?:\d+\| )?Row (\d+)(?: \(hidden\))?: \|/;
/** A workbook sheet's heading in a read's text, with or without its line number: "## Sheet 2: East". */
const SHEET_OF_TEXT = /^(?:\d+\| )?## (Sheet \d+: .*)$/;
/** The characters a sheet's name keeps, as a result's `section` keeps (src/search-sections.ts). */
const SECTION_CHARACTERS = 80;

/**
 * The workbook rows a read showed, from its row lines ("Row R: |", with or without their line
 * numbers, never a text's own "Row 12:" line): `rows` "18-41" when they are all of the sheet the
 * read starts in, else `rows_shown`, each sheet's rows apart ([{ section, rows }]), as a search's stand-in gives them.
 * Rows restart on each sheet: a range of rows of two sheets would name rows of neither. `section` is
 * the one the read starts in, which rows before the first sheet heading of the text are in.
 */
function rowsOfText(text: unknown, section: unknown): ToolResult {
  if (typeof text !== "string") return {};
  const sheets: Array<{ section?: string; rows: number[] }> = [{ ...(typeof section === "string" ? { section } : {}), rows: [] }];
  for (const line of text.split("\n")) {
    const heading = SHEET_OF_TEXT.exec(line);
    if (heading) sheets.push({ section: sliceWhole(heading[1]!, SECTION_CHARACTERS), rows: [] });
    const row = ROW_OF_TEXT.exec(line);
    if (row) sheets.at(-1)!.rows.push(Number(row[1]));
  }
  const shown = sheets.filter((sheet) => sheet.rows.length > 0).map((sheet) => {
    const first = sheet.rows[0]!;
    const last = sheet.rows.at(-1)!;
    return { ...(sheet.section !== undefined ? { section: sheet.section } : {}), rows: last > first ? `${first}-${last}` : String(first) };
  });
  if (shown.length === 0) return {};
  // Rows of one sheet only, the one the read starts in: `rows`, next to that `section`.
  return shown.length === 1 && sheets[0]!.rows.length > 0 ? { rows: shown[0]!.rows } : { rows_shown: shown };
}

/**
 * What a stand-in of a search keeps of where its hits and passages were (U3, CIT-12): the pages
 * shown, the rows of a workbook's hits by their sheet, and the sections of the others.
 */
function searchPlaces(result: ToolResult, evidence: Evidence | undefined): ToolResult {
  const pages = evidence?.pages?.slice(0, MOST_RANGES).map(rangeText);
  const shown = [...(Array.isArray(result.matches) ? result.matches : []), ...(Array.isArray(result.passages) ? result.passages : [])] as Array<{ section?: unknown; row?: unknown }>;
  const rows = new Map<string, number[]>();
  const sections = new Set<string>();
  for (const entry of shown) {
    const section = typeof entry.section === "string" ? entry.section : undefined;
    if (typeof entry.row === "number") rows.set(section ?? "", [...rows.get(section ?? "") ?? [], entry.row]);
    else if (section !== undefined && sections.size < KEPT_SECTIONS) sections.add(section);
  }
  return {
    ...(pages && pages.length > 0 ? { pages_shown: pages } : {}),
    ...(rows.size > 0 ? { rows_shown: [...rows].map(([section, numbers]) => ({ ...(section ? { section } : {}), rows: numbersText(numbers) })) } : {}),
    ...(sections.size > 0 ? { sections_shown: [...sections] } : {}),
  };
}

/**
 * The stand-in of `stubResult`, whatever its size. `shownAsRows`: a read that showed a workbook's
 * rows without "N|" (u2), whose note then says rows.
 */
function standIn(call: ToolCall, result: ToolResult, units: Units = ALL_UNITS_ON, shownAsRows = false): ToolResult {
  const evidence = evidenceOf(call, result);
  const base: ToolResult = { ...(typeof result.document === "string" ? { document: result.document } : {}), dropped: true };
  const lines = evidence?.lines?.slice(0, MOST_RANGES).map(rangeText);
  switch (call.name) {
    case TOOL_NAMES.read: {
      // U3: where the lines were, as the result said it: pages and their labels, the section, a workbook's rows.
      const rows = units.u3 ? rowsOfText(result.text, result.section) : {};
      return {
        ...base,
        ...(typeof result.lines === "string" ? { lines: result.lines } : {}),
        ...(units.u3 && typeof result.pages === "string" ? { pages: result.pages } : {}),
        ...(units.u3 && typeof result.page_labels === "string" ? { page_labels: result.page_labels } : {}),
        ...(units.u3 && typeof result.section === "string" ? { section: result.section } : {}),
        ...rows,
        ...(typeof result.total_lines === "number" ? { total_lines: result.total_lines } : {}),
        note: shownAsRows
          ? "These rows were shown to you earlier and were dropped from the conversation to make room. Read them again with read_document if you need them."
          : "These lines were shown to you earlier and were dropped from the conversation to make room. Read them again with read_document if you need them.",
      };
    }
    case TOOL_NAMES.search:
      return {
        ...base,
        ...(typeof result.mode === "string" ? { mode: result.mode } : {}),
        ...(typeof call.args.query === "string" ? { query: sliceWhole(call.args.query, 200) } : {}),
        ...(typeof result.total_matching_lines === "number" ? { total_matching_lines: result.total_matching_lines } : {}),
        // A workbook read in part: its counts cover the text read (TXT-6, since 0.99.15).
        ...(typeof result.partial_note === "string" ? { partial_note: result.partial_note } : {}),
        ...(lines && lines.length > 0 ? { lines_shown: lines } : {}),
        ...(units.u3 ? searchPlaces(result, evidence) : {}),
        // Counts by group show no lines to read again: the largest groups are kept as they are.
        ...(typeof result.group_by === "string" ? { group_by: result.group_by } : {}),
        ...(typeof result.total_groups === "number" ? { total_groups: result.total_groups } : {}),
        ...(Array.isArray(result.groups) ? { groups: result.groups.slice(0, KEPT_GROUPS) } : {}),
        note: "The results of this search were shown to you earlier and were dropped from the conversation to make room. Read the lines listed here with read_document, or search again, if you need them.",
      };
    case TOOL_NAMES.aggregate:
      // Counts cannot be read again from lines: the largest groups are kept as they are.
      return {
        ...base,
        ...(typeof result.table === "string" ? { table: result.table } : {}),
        // U3: the sheet, and the header's row (the groups keep their rows).
        ...(units.u3 && typeof result.sheet === "string" ? { sheet: result.sheet } : {}),
        ...(units.u3 && typeof result.header_row === "number" ? { header_row: result.header_row } : {}),
        ...(typeof result.rows_matched === "number" ? { rows_matched: result.rows_matched } : {}),
        ...(typeof result.total_groups === "number" ? { total_groups: result.total_groups } : {}),
        ...fieldsOf(result, AGGREGATE_COVERAGE_FIELDS),
        ...(Array.isArray(result.groups) ? { groups: result.groups.slice(0, KEPT_GROUPS) } : {}),
        // How its dates were read (TOOLS-2, since 0.99.15): an order assumed or in conflict outlives the shortening.
        ...(result.date_order && typeof result.date_order === "object" ? { date_order: result.date_order } : {}),
        ...(Array.isArray(result.date_filters) ? { date_filters: result.date_filters } : {}),
        ...(typeof result.date_note === "string" ? { date_note: result.date_note } : {}),
        // What the table itself prints as its totals, and the rows left out as totals (since 0.99.15).
        ...fieldsOf(result, KEPT_TOTALS_FIELDS),
        // Cells left out as Excel's SUM leaves them out, counted (decision 45): a sum of null stays explained.
        ...textNumberCounts(result.numbers_stored_as_text),
        ...fieldsOf(result, KEPT_NUMBERS_FIELDS),
        note: "This result was shown to you earlier and was shortened to make room: the largest groups are kept. Run aggregate_table again for the others.",
      };
    case TOOL_NAMES.analyze: {
      // A read that lists items (since 0.10.0): its counts stay, and its first items. Since 0.99.13
      // (LOOP-5) an incomplete one keeps what says so: the parts that failed or were cut short, the
      // items it does not show (`more_items`, counted again against the items kept) and its note,
      // without the sentence on how many items its result showed. The stand-in of a complete read
      // is the one of 0.10.0, `more_items` left out.
      if (typeof result.total_items === "number") {
        const items = Array.isArray(result.items) ? result.items.slice(0, KEPT_ITEMS) : undefined;
        const incomplete = fieldsOf(result, INCOMPLETE_ITEMS_FIELDS);
        const more = typeof result.more_items === "number" && Object.keys(incomplete).length > 0 ? result.total_items - (items?.length ?? 0) : 0;
        const readNote = typeof result.note === "string" ? result.note.replace(ITEMS_SHOWN, "") : undefined;
        return {
          ...base,
          ...(typeof result.parts_read === "number" ? { parts_read: result.parts_read } : {}),
          total_items: result.total_items,
          ...(result.counts_by_label && typeof result.counts_by_label === "object" ? { counts_by_label: result.counts_by_label } : {}),
          ...(typeof result.unverified_items === "number" ? { unverified_items: result.unverified_items } : {}),
          ...(items ? { items } : {}),
          ...(more > 0 ? { more_items: more } : {}),
          ...incomplete,
          note: withReadNote("This is the start of the list of the whole-file read, with its counts. The rest of the list was dropped from the conversation to make room.", readNote, Object.keys(incomplete).length > 0),
        };
      }
      // A read that writes an answer: since 0.99.13 (LOOP-5) an incomplete one keeps every field
      // that says so, and its note.
      const answer = typeof result.answer === "string" ? result.answer : "";
      const incomplete = fieldsOf(result, INCOMPLETE_ANSWER_FIELDS);
      return {
        ...base,
        ...(typeof result.parts_read === "number" ? { parts_read: result.parts_read } : {}),
        ...incomplete,
        answer: answer.length > KEPT_ANSWER_CHARACTERS ? `${sliceWhole(answer, KEPT_ANSWER_CHARACTERS)}…` : answer,
        note: withReadNote("This is the start of the answer of the whole-file read. The rest was dropped from the conversation to make room.", result.note, Object.keys(incomplete).length > 0),
      };
    }
    case TOOL_NAMES.view:
      return {
        ...base,
        ...(typeof result.pages === "string" ? { pages: result.pages } : {}),
        ...(typeof result.total_pages === "number" ? { total_pages: result.total_pages } : {}),
        note: "These pages were shown to you earlier and are no longer attached. Look at them again with view_pages if you need them.",
      };
    case TOOL_NAMES.overview:
      return { ...base, note: "The overview was shown to you earlier and was dropped from the conversation to make room. Call get_document_overview again if you need it." };
    default:
      return { ...base, note: "This result was shown to you earlier and was dropped from the conversation to make room." };
  }
}
