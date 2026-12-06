// The words a question shows a user while it runs (0.99.18): the labels of tool calls, what each
// call found, the notices, the retries and the progress of a whole-file read. Each is written from
// data by one function of a pack (`UiTexts`), so an application gets them in its users' language:
// `askWithFiles({ texts: hebrewTexts })`. `englishTexts` holds the words the library has always
// used, and is the default. None of these words is ever sent to a model. A leaf module: its types
// are in types.ts, with the other public types.
import type { CallLabel, NoticeText, ProgressText, ReadRange, RetryText, ToolSummary, UiTexts } from "./types.js";

const plural = (count: number, word: string) => (count === 1 ? word : `${word}s`);
const number = (value: number) => value.toLocaleString("en-US");
const counted = (count: number, word: string) => `${number(count)} ${plural(count, word)}`;
const tokens = (value: number) => Math.max(0, Math.round(value)).toLocaleString("en-US");
const fileOf = (call: { file?: string }) => call.file ?? "the file";

function englishRead(unit: "lines" | "rows", range: ReadRange): string {
  const one = unit === "lines" ? "line" : "row";
  switch (range.kind) {
    case "from":
      // A span of lines names its end whenever the call gave one; a span of rows, only past its start.
      return ` ${unit} ${range.from}${range.to !== undefined ? `-${range.to}` : ""}`;
    case "upTo":
      return ` ${unit} up to ${range.to}`;
    case "sheet":
      return " a sheet";
    case "last":
      return `, the last ${range.count === 1 ? one : `${range.count} ${unit}`}`;
    case "fromEnd":
      if (unit === "rows") return ` ${range.start !== undefined ? `from row ${range.start} to` : "up to"} row ${range.end}, counted from the end`;
      // A start from the end with an end of 0 or more (a line number): it starts there, and ends
      // at that line unless the end is before it, which only the file's length tells.
      if (range.start !== undefined && range.start < 0 && range.end !== undefined && range.end >= 0) {
        return range.end === 0 ? ` line ${range.start}, counted from the end` : ` from line ${range.start}, counted from the end, to line ${range.end}`;
      }
      return ` lines ${range.start}${range.end !== undefined ? ` to ${range.end}` : ""}, counted from the end`;
  }
}

function englishLabel(call: CallLabel): string {
  switch (call.tool) {
    case "view_pages":
      return `Look at ${fileOf(call)} ${call.to > call.from ? `pages ${call.from}-${call.to}` : `page ${call.from}`}`;
    case "search_document": {
      const where = call.lines ? ` in lines ${call.lines.from}-${call.lines.to ?? "end"}` : "";
      const how = call.groupBy !== undefined ? `, counted by ${call.groupBy}` : call.last ? ", the last ones" : "";
      return `Search ${fileOf(call)} (${call.mode}) for “${call.query}”${where}${how}`;
    }
    case "read_document":
      return `Read ${fileOf(call)}${englishRead(call.unit, call.range)}`;
    case "get_document_overview":
      return `Overview of ${fileOf(call)}`;
    case "aggregate_table": {
      const by = call.groupBy.length ? ` by ${call.groupBy.join(", ")}` : "";
      const where = call.filters.length ? ` where ${call.filters.map((filter) => `${filter.column} ${filter.op}${filter.value !== undefined && filter.value !== "" ? ` ${filter.value}` : ""}`).join(" and ")}` : "";
      const table = call.table !== undefined && call.table !== "" ? ` (${typeof call.table === "number" ? `table ${call.table}` : call.table})` : "";
      return `Aggregate ${fileOf(call)}${table}: ${call.metrics.join(", ")}${by}${where}`;
    }
    case "analyze_whole_document":
      return `Read all of ${fileOf(call)} for “${call.task}”${call.items ? ", as a list of items" : ""}`;
    case "unknown":
      return `Call “${call.name}”`;
  }
}

function englishSummary(summary: ToolSummary, error?: string): string {
  if (summary.failed) return ` — failed: ${error ?? ""}`;
  const partial = summary.coverage === "partial" ? ", partial" : "";
  if (summary.matchingLines !== undefined) return ` — ${counted(summary.matchingLines, "matching line")}${summary.groups !== undefined ? ` in ${counted(summary.groups, "group")}` : ""}${partial}`;
  if (summary.passages !== undefined) return ` — ${summary.passages} ${plural(summary.passages, "passage")}${partial}`;
  if (summary.rows !== undefined) return ` — ${counted(summary.rows, "row")}${summary.groups !== undefined ? `, ${counted(summary.groups, "group")}` : ""}${partial}`;
  const ending = summary.coverage === "notes_only" ? ", notes only" : summary.coverage === "incomplete" ? ", incomplete" : partial;
  if (summary.items !== undefined && summary.parts !== undefined) {
    const notCounted = summary.itemsNotCounted !== undefined ? `, ${number(summary.itemsNotCounted)} not counted` : "";
    return ` — ${counted(summary.items, "item")} in ${summary.parts} ${plural(summary.parts, "part")}${notCounted}${ending}`;
  }
  if (summary.parts !== undefined) return ` — ${summary.parts} ${plural(summary.parts, "part")}, ${summary.relevantParts ?? 0} relevant${ending}`;
  if (summary.coverage === "cut") return " — cut short";
  if (summary.lines && summary.rangeDiffers) return ` — got ${summary.lines[0]}-${summary.lines[1]}`;
  if (summary.pages && summary.rangeDiffers) {
    const [from, to] = summary.pages;
    return ` — got ${to > from ? `pages ${from}-${to}` : `page ${from}`}`;
  }
  return "";
}

function englishNotice(notice: NoticeText): string {
  switch (notice.code) {
    case "searching_instead":
      return `Too large to read at once: ${notice.files.join(", ")}. Searching instead…`;
    case "writing_answer":
      return "Writing the answer…";
    case "replanned":
      return notice.limitTokens !== undefined
        ? notice.period
          ? `The first request was larger than the ${tokens(notice.limitTokens)} tokens a ${notice.period} that the provider allows: the files were planned again to fit it`
          : `The first request was larger than the model's window of ${tokens(notice.limitTokens)} tokens: the files were planned again to fit it`
        : notice.period
          ? `The first request was larger than the provider allows in a ${notice.period}: the files were planned again for a smaller request`
          : "The first request was larger than the model takes: the files were planned again for a smaller window";
    case "room_made":
      return notice.period
        ? `The request was larger than the provider allows in a ${notice.period}: older tool results were shortened, and it was sent again`
        : "The request was larger than the model takes: older tool results were shortened, and it was sent again";
    case "nudged":
      return notice.why === "malformed_call" ? "The model's tool call could not be read: it was asked to send it again" : "The model's first reply was empty: it was asked again";
    case "results_shortened":
      return "Older tool results were shortened to make room in the request";
    case "answer_again":
      return notice.why === "called_tool" ? "The model called a tool instead of answering: it was asked again for the answer" : "The model's answer was empty: it was asked again";
    case "calls_not_run":
      return `${notice.notRun} more tool ${notice.notRun === 1 ? "call in this turn was" : "calls in this turn were"} not run (at most ${notice.most} a turn)`;
    case "budget_reached":
      return notice.why === "time"
        ? "No more tools: the question is near its time limit, so the answer is written from what was found."
        : "No more tools: the question reached its limit of input tokens or requests.";
    case "no_room":
      return "There is no room left in this conversation for another tool result.";
    case "blocked":
      return `The provider refused the prompt: ${notice.reason}.`;
    case "documents_missing":
      return `${notice.count === 1 ? "1 of the attached files is" : `${notice.count} of the attached files are`} no longer available: the question is answered without ${notice.count === 1 ? "it" : "them"}.`;
    case "document_gone":
      return `${notice.file ?? "A file"} is no longer available on the server.`;
    case "page_looks_busy":
      return `The pages of ${notice.file ?? "a file"} were not looked at: the server was busy with other looks at pages.`;
    case "answer_filtered":
      return notice.text === "none"
        ? "A filter of the provider stopped the answer before any text came."
        : notice.text === "dropped"
          ? "A filter of the provider stopped the answer before it was finished: its text was dropped."
          : "A filter of the provider stopped the answer before it was finished.";
    case "answer_cut":
      return notice.text ? "The answer stopped at the model's output limit, so it is incomplete." : "The answer stopped at the model's output limit before any text came.";
    case "read_incomplete":
      return `${notice.failed} of the ${notice.parts} parts of ${notice.file ?? "a file"} could not be read, so the answer may miss what they hold.`;
    case "citations_only":
      return "The answer was only line citations, which are not shown: the lines it cited are shown in words.";
    case "remark":
      return notice.hidden
        ? "The model wrote this before it called a tool: it is a remark, not the answer, and is taken out of it."
        : "The model wrote this before it called a tool: it is a remark, not the answer.";
  }
}

function englishRetry(retry: RetryText): string {
  // A 401 sent again at once with a new token (0.99.13): no wait, and no failed connection.
  if (retry.why === "auth_refresh") return "The model refused the token (HTTP 401). Trying again with a new one…";
  const seconds = retry.delayMs >= 1_000 ? ` in ${Math.round(retry.delayMs / 1_000)} s` : "";
  const what = retry.why === "timeout" ? "The model sent nothing for too long"
    // The model was reached, and its reply began to arrive.
    : retry.why === "cut" ? "The model's reply was cut off on its way"
    : retry.why === "status" ? `The model did not answer (HTTP ${retry.status})` : "The model could not be reached";
  return `${what}. Trying again${seconds}…`;
}

function englishProgress(progress: ProgressText): string {
  switch (progress.stage) {
    case "reading":
      return `Reading ${progress.file}: part ${progress.done} of ${progress.total}`;
    case "combining":
      return `Combining notes on ${progress.file} (round ${progress.round}): ${progress.done} of ${progress.total}`;
    case "writing":
      return `Writing the answer from ${progress.relevantParts} relevant ${plural(progress.relevantParts, "part")} of ${progress.file}`;
  }
}

/**
 * The library's own words, in English: what `label`, `step`, the notices, the retries and
 * `onActivity` have always said, and the default of `AskOptions.texts`. New in 0.99.18.
 */
export const englishTexts: UiTexts = Object.freeze({
  label: englishLabel,
  summary: englishSummary,
  alreadyShown: () => " — already shown above",
  notice: englishNotice,
  retry: englishRetry,
  progress: englishProgress,
  activity: (text: string) => `${text}…`,
});

const FUNCTIONS = ["label", "summary", "alreadyShown", "notice", "retry", "progress", "activity"] as const satisfies ReadonlyArray<keyof UiTexts>;

/**
 * `AskOptions.texts`, checked: a pack with every function of `UiTexts`. Anything else is a
 * `TypeError` before any request, which names what is missing.
 */
export function checkTexts(texts: unknown): UiTexts {
  if (texts === undefined) return englishTexts;
  if (typeof texts !== "object" || texts === null) throw new TypeError(`texts must be a pack of UI texts, such as englishTexts or hebrewTexts, and is ${texts === null ? "null" : typeof texts}.`);
  const missing = FUNCTIONS.filter((name) => typeof (texts as Record<string, unknown>)[name] !== "function");
  if (missing.length > 0) throw new TypeError(`texts must have every function of UiTexts, and has no ${missing.join(", ")}. Spread a pack and replace what you need: { ...englishTexts, activity: (text) => text }.`);
  return texts as UiTexts;
}

/** The pack a question shows its words in: `AskOptions.texts`, already checked, or the English one. */
export const textsOf = (options: { texts?: UiTexts | undefined }): UiTexts => options.texts ?? englishTexts;
