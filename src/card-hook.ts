// CARD-HOOK (decision 79, new in 0.99.17): the card of a searched file holds text of the document,
// its first lines, outline and profiles, which reached the model without `onToolResult`. `prepare`
// now gives those parts to the application's hook, shaped like a get_document_overview result, and
// writes the card from what the hook returns, within the card's caps: a hook can mask or drop a
// part, a mask is kept whole, and the card has no more lines or entries than it had, each within
// the cap a value of the file has at that place. The hook call is no tool call: no event, step or
// evidence.
import { LOG_TEMPLATE_CHARACTERS } from "./analyze.js";
import type { CardContext, ToolResultVerdict } from "./ask.js";
import type { DocumentScope } from "./types.js";
import { cardOutlineLines, CARD_HEAD_CHARACTERS, type CardParts } from "./plan.js";
import { MAX_PROFILE_TABLE_NAME, MAX_PROFILE_TEXT } from "./table-profile.js";
import { sliceWhole, wellFormedJson } from "./text.js";
import { TOOL_NAMES } from "./tool-names.js";
import type { DocumentMeta, LogProfile, TableProfile, ToolResult } from "./types.js";

export { CARD_HEAD_CHARACTERS };

/** The hook a card goes through, as `PrepareOptions.onCard` takes it: `askWithFiles` gives its `onToolResult`. */
export type OnCard = (context: CardContext) => ToolResultVerdict | undefined | Promise<ToolResultVerdict | undefined>;

/** The `call.id` of the context a card hook is given, as `readLines` gives "preview". */
export const CARD_CALL_ID = "card";

/**
 * The IDs of the documents whose card a hook changed, on a `PreparedContext` this package's
 * `prepare` made: their sources are marked redacted, as those of a result `onToolResult` replaced.
 * A registered symbol, as `PREPARED_HERE` is. Not part of the public types.
 */
export const CARDS_REDACTED = Symbol.for("llm-large-files.cardsRedacted");

/** The IDs of the documents whose card a hook changed (`CARDS_REDACTED`), or none. */
export function cardsRedactedOf(prepared: object): readonly string[] {
  const ids = (prepared as { [CARDS_REDACTED]?: unknown })[CARDS_REDACTED];
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

/** Log problems a card shows, at most. */
const CARD_ISSUES = 8;
/** Log levels kept from a hook's profile, at most. */
const LOG_LEVELS = 16;
/** Tables, columns and commonest values of a table profile, at most (src/table-profile.ts). */
const PROFILE_TABLES = 10;
const PROFILE_COLUMNS = 12;
const PROFILE_VALUES = 5;
const COLUMN_TYPES = new Set(["number", "date", "text", "mixed"]);

/** Who asks, for the context: the caller's owner and scope, and a signal. */
export type CardAsker = { owner?: string; scope?: DocumentScope; signal: AbortSignal };

/** The context of the card of `meta`: its parts as a get_document_overview result, `call.id` "card", `card: true`. */
export function cardContext(meta: DocumentMeta, parts: CardParts, asker: CardAsker): CardContext {
  const result: ToolResult = {
    document: meta.name,
    format: meta.format,
    first_lines: parts.head,
    outline: cardOutlineLines(parts.outline, meta),
    // Copies: a hook that changes them in place does not change the metadata kept in memory.
    ...(parts.logProfile ? { log_profile: structuredClone(wellFormedJson(parts.logProfile)) } : {}),
    ...(parts.tableProfile ? { table_profile: structuredClone(parts.tableProfile) } : {}),
  };
  return {
    call: { id: CARD_CALL_ID, name: TOOL_NAMES.overview, args: { document_id: meta.id } },
    result,
    documentId: meta.id,
    ...(asker.owner !== undefined ? { owner: asker.owner } : {}),
    ...(asker.scope !== undefined ? { scope: asker.scope } : {}),
    signal: asker.signal,
    card: true,
  };
}

/**
 * What a hook returned, as an error about it says: its type, the length of a string or an array,
 * the keys of an object that are names, and never a value: what a hook returns is often text of the
 * document, and the error reaches `run.error` and the browser whatever `eventResults` says
 * (principle 9). Since 0.99.16's review; before, the first 80 characters of its JSON.
 */
export function describedVerdict(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return `a string of ${value.length} characters`;
  if (Array.isArray(value)) return `an array of ${value.length} items`;
  if (typeof value !== "object") return typeof value;
  const keys = Object.keys(value);
  const named = keys.filter((key) => /^[A-Za-z_$][\w$]{0,39}$/.test(key)).slice(0, 8);
  if (named.length === 0) return keys.length === 0 ? "an empty object" : `an object with ${keys.length} keys`;
  const more = keys.length - named.length;
  return `an object with the ${keys.length === 1 ? "key" : "keys"} ${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/**
 * What a card hook returned, checked as `onToolResult`'s verdict is: undefined, `{ result }` with
 * an object, or `{ reject }` with a string. Anything else is a TypeError: the hook is there to keep
 * something from the model, and a mistake in it must not let the card through.
 */
export function checkedCardVerdict(verdict: unknown): ToolResultVerdict | undefined {
  if (verdict === undefined) return undefined;
  if (verdict !== null && typeof verdict === "object") {
    if (Object.hasOwn(verdict, "result")) {
      const { result } = verdict as { result: unknown };
      if (result !== null && typeof result === "object" && !Array.isArray(result)) return { result: result as ToolResult };
    } else if (Object.hasOwn(verdict, "reject")) {
      const { reject } = verdict as { reject: unknown };
      if (typeof reject === "string") return { reject };
    }
  }
  throw new TypeError(`The card hook (onToolResult, or onCard of files.prepare) returned ${describedVerdict(verdict)}: it must return { result }, { reject: "why" } or undefined.`);
}

/**
 * `hook`, called once per card per question (docs/security.md): a card planned again, for a
 * document of `onMissingDocuments`' retry or replace, or for a question planned again for a smaller
 * window, is given the verdict its hook gave the first time, when its parts are the same. `verdicts`
 * lives as long as the question. Since 0.99.16's review: each plan called the hook again.
 */
export function oncePerCard(hook: OnCard, verdicts: Map<string, Promise<ToolResultVerdict | undefined>>): OnCard {
  return (context) => {
    let key: string;
    try {
      key = JSON.stringify([context.documentId, context.result]);
    } catch {
      return hook(context);
    }
    let verdict = verdicts.get(key);
    if (!verdict) {
      verdict = Promise.resolve().then(() => hook(context));
      verdicts.set(key, verdict);
    }
    return verdict;
  };
}

/** `PrepareOptions.onCard` checked: undefined or a function, else a TypeError. */
export function checkedOnCard(given: unknown): OnCard | undefined {
  if (given === undefined || typeof given === "function") return given as OnCard | undefined;
  throw new TypeError(`onCard must be a function, and is ${given === null ? "null" : typeof given}.`);
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
/**
 * `value` when it is a string, cut to `cap` characters: the cap a value of the file has at that
 * place when a card is written, so a mask longer than the value it hides is kept whole. Where the
 * card's own string at that place (`own`) is longer than the cap, as in a document stored by
 * another version, its length is the cap: a string given back as it was is never cut. Undefined
 * when `value` is no string.
 */
const within = (value: unknown, cap: number, own: unknown): string | undefined => {
  const room = Math.max(cap, typeof own === "string" ? own.length : typeof own === "number" ? String(own).length : 0);
  return typeof value === "string" ? sliceWhole(value, room) : undefined;
};
/** `within` for a place that has no cap of its own (an outline line, a level, a timestamp): a line of the card's first lines is the measure. */
const withinLine = (value: unknown, own: unknown): string | undefined => within(value, CARD_HEAD_CHARACTERS, own);

/** A log profile a hook returned, with no more levels and problems than the card's own (`own`), each string within its cap; undefined when it is not one. */
function logProfileOf(value: unknown, own: LogProfile): LogProfile | undefined {
  if (!isObject(value)) return undefined;
  const ownLevels = Object.keys(isObject(own.levels) ? own.levels : {});
  const levels: Record<string, number> = {};
  if (isObject(value.levels)) {
    Object.entries(value.levels).slice(0, Math.min(LOG_LEVELS, ownLevels.length)).forEach(([level, count], index) => {
      const name = withinLine(level, ownLevels[index]);
      if (name && isCount(count)) levels[name] = count;
    });
  }
  const ownIssues = Array.isArray(own.topIssues) ? own.topIssues.slice(0, CARD_ISSUES) : [];
  const topIssues: LogProfile["topIssues"] = [];
  for (const issue of Array.isArray(value.topIssues) ? value.topIssues : []) {
    const mine = ownIssues[topIssues.length];
    if (!mine) break;
    if (!isObject(issue)) continue;
    const level = withinLine(issue.level, mine.level);
    const template = within(issue.template, LOG_TEMPLATE_CHARACTERS, mine.template);
    if (level === undefined || template === undefined || !isCount(issue.count) || !isCount(issue.firstLine)) continue;
    topIssues.push({ template, level, count: issue.count, firstLine: issue.firstLine });
  }
  // A time range only where the card had one.
  const first = own.firstTimestamp ? withinLine(value.firstTimestamp, own.firstTimestamp) : undefined;
  const last = own.lastTimestamp ? withinLine(value.lastTimestamp, own.lastTimestamp) : undefined;
  return { levels, ...(first ? { firstTimestamp: first } : {}), ...(last ? { lastTimestamp: last } : {}), topIssues };
}

/** A table profile a hook returned, with no more tables, columns and values than the card's own (`own`), each string within its cap; undefined when it is not one. */
function tableProfileOf(value: unknown, own: TableProfile): TableProfile | undefined {
  if (!isObject(value) || !Array.isArray(value.tables)) return undefined;
  const ownTables = Array.isArray(own.tables) ? own.tables.slice(0, PROFILE_TABLES) : [];
  const tables: TableProfile["tables"] = [];
  for (const table of value.tables) {
    const ownTable = ownTables[tables.length];
    if (!ownTable) break;
    if (!isObject(table)) continue;
    const name = within(table.table, MAX_PROFILE_TABLE_NAME, ownTable.table);
    if (name === undefined || !isCount(table.rows)) continue;
    const ownColumns = Array.isArray(ownTable.columns) ? ownTable.columns.slice(0, PROFILE_COLUMNS) : [];
    const columns: TableProfile["tables"][number]["columns"] = [];
    for (const column of Array.isArray(table.columns) ? table.columns : []) {
      const ownColumn = ownColumns[columns.length];
      if (!ownColumn) break;
      if (!isObject(column)) continue;
      const columnName = within(column.name, MAX_PROFILE_TEXT, ownColumn.name);
      if (columnName === undefined || typeof column.type !== "string" || !COLUMN_TYPES.has(column.type) || !isCount(column.filled) || !isCount(column.distinct)) continue;
      // A smallest or largest value in words (a mask) only where the card had one.
      const end = (given: unknown, mine: unknown) => (typeof given === "number" && Number.isFinite(given) ? given : mine === undefined ? undefined : within(given, MAX_PROFILE_TEXT, mine));
      const min = end(column.min, ownColumn.min);
      const max = end(column.max, ownColumn.max);
      const ownTop = Array.isArray(ownColumn.top) ? ownColumn.top.slice(0, PROFILE_VALUES) : [];
      const top: Array<[string, number]> = [];
      for (const entry of Array.isArray(column.top) ? column.top : []) {
        const mine = ownTop[top.length];
        if (!mine) break;
        const shown = Array.isArray(entry) ? within(entry[0], MAX_PROFILE_TEXT, mine[0]) : undefined;
        if (shown !== undefined && isCount(entry[1])) top.push([shown, entry[1]]);
      }
      columns.push({
        name: columnName,
        type: column.type as "number" | "date" | "text" | "mixed",
        filled: column.filled,
        distinct: column.distinct,
        ...(column.distinctCapped === true ? { distinctCapped: true } : {}),
        ...(min !== undefined ? { min } : {}),
        ...(max !== undefined ? { max } : {}),
        ...(top.length > 0 ? { top } : {}),
        ...(isCount(column.storedAsText) ? { storedAsText: column.storedAsText } : {}),
        ...(column.storedAsTextUnlisted === true ? { storedAsTextUnlisted: true as const } : {}),
      });
    }
    tables.push({
      table: name,
      rows: table.rows,
      columns,
      ...(isCount(table.columnsNotProfiled) ? { columnsNotProfiled: table.columnsNotProfiled } : {}),
      ...(isCount(table.totalRowsLeftOut) ? { totalRowsLeftOut: table.totalRowsLeftOut } : {}),
    });
  }
  return { tables, ...(isCount(value.tablesNotProfiled) && value.tablesNotProfiled > 0 ? { tablesNotProfiled: value.tablesNotProfiled } : {}) };
}

/**
 * The parts of a card after its hook's verdict: undefined keeps them; `{ result }` takes each part
 * from the field of the same name (a field left out, or not of its shape, is dropped), with no
 * more lines, headings, problems, tables, columns or values than the card had, and each line or
 * value cut to the cap a value of the file has at that place (`within`): a hook can mask and
 * drop, a mask is kept whole, and the card stays within the caps any card has; `{ reject }` keeps
 * none, and the card says why.
 */
export function cardPartsAfter(verdict: ToolResultVerdict | undefined, parts: CardParts, meta: DocumentMeta): CardParts {
  if (verdict === undefined) return parts;
  if ("reject" in verdict) return { head: "", outline: [], outlineShown: [], withheld: sliceWhole(verdict.reject.replace(/\s+/g, " ").trim(), CARD_HEAD_CHARACTERS) };
  const result = verdict.result as Record<string, unknown>;
  // The card shows each first line cut to CARD_HEAD_CHARACTERS: a line given back is cut the same.
  const ownLines = parts.head === "" ? 0 : parts.head.split("\n").length;
  const given = typeof result.first_lines === "string" && result.first_lines !== "" ? result.first_lines.split("\n") : [];
  const head = given.slice(0, ownLines).map((line) => sliceWhole(line, CARD_HEAD_CHARACTERS)).join("\n");
  const ownOutline = cardOutlineLines(parts.outline, meta);
  const outlineShown = Array.isArray(result.outline) ? result.outline.slice(0, ownOutline.length).flatMap((line, index) => {
    const shown = withinLine(line, ownOutline[index]);
    return shown === undefined ? [] : [shown];
  }) : [];
  const logProfile = parts.logProfile ? logProfileOf(result.log_profile, parts.logProfile) : undefined;
  const tableProfile = parts.tableProfile ? tableProfileOf(result.table_profile, parts.tableProfile) : undefined;
  return { head, outline: parts.outline, outlineShown, ...(logProfile ? { logProfile } : {}), ...(tableProfile ? { tableProfile } : {}) };
}

/**
 * The parts of the card of `meta` once `hook` had its say, and whether the card it writes is not
 * the one it would be without the hook. What the hook throws, or a verdict of another shape, is
 * thrown.
 */
export async function cardThroughHook(hook: OnCard, meta: DocumentMeta, parts: CardParts, asker: CardAsker): Promise<{ parts: CardParts; verdict: ToolResultVerdict | undefined }> {
  const verdict = checkedCardVerdict(await hook(cardContext(meta, parts, asker)));
  return { parts: cardPartsAfter(verdict, parts, meta), verdict };
}
