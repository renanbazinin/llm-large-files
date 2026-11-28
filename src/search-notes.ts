// The notes of search results: what a result cut to its room says it left out (`fit`), the first
// and the last matches of an exact or regex search (`firstAndLastMatches`, `lastMatches`), and the
// way to all of a file that a cut read gives (`wholeFileHint`). Moved out of src/tools.ts in
// 0.99.16 with no change of a byte, so that the not-read words (NOT-READ-WORDS, unit u3) change
// one file. With u3 on, a note names what it does not show in the user's units (`places`, from
// src/not-shown.ts) and keeps the next call's value as an argument (from_line, to_line); a note
// given no `places` (u3 off, or a log, a text or a JSON file) is the one of 0.99.15.
import type { PlaceOf } from "./not-shown.js";
import type { LineMatch } from "./search.js";
import { plural, sliceWhole } from "./text.js";
import type { ToolResult } from "./types.js";

/**
 * Trims a result to the character budget by dropping trailing list entries, then cutting text. A
 * note the result already has (a search that stopped early) is kept, before the one that says so.
 */
export function fit(result: ToolResult, listKey: string | null, limit: number): ToolResult {
  if (JSON.stringify(result).length <= limit) return result;
  const list = listKey ? result[listKey] : undefined;
  if (Array.isArray(list)) {
    const kept = [...list];
    const before = typeof result.note === "string" ? `${result.note} ` : "";
    const note = () => `${before}Showing ${kept.length} of ${list.length} results to stay within the size limit. Narrow the query or read specific lines.`;
    const trimmed = () => ({ ...result, [listKey!]: kept, note: note() });
    while (kept.length > 1 && JSON.stringify(trimmed()).length > limit) kept.pop();
    if (JSON.stringify(trimmed()).length <= limit) return trimmed();
  }
  // Last resort: a raw prefix. Escaping grows the text, so shrink until the whole result fits.
  const serialized = JSON.stringify(result);
  let size = limit;
  let cut: ToolResult;
  do {
    size = Math.floor(size * 0.85);
    cut = { truncated: true, partial: sliceWhole(serialized, size), note: "Result cut to the size limit. Ask for a smaller range." };
  } while (JSON.stringify(cut).length > limit && size > 100);
  return cut;
}

/**
 * The result of an exact or regex search that read the whole file: the first matches, then the
 * last one of the file, and a note that says how many of how many are shown when that is not all.
 * Without the last one, a model asked when something last happened named the last line it was
 * shown. To fit `limit`, matches are dropped from the end of the first ones: the last one stays.
 */
export function firstAndLastMatches(base: ToolResult, first: LineMatch[], last: LineMatch, total: number, limit: number, places?: PlaceOf): ToolResult {
  // With `places`, the line of the last match is not named: `matches` holds it (decision 71).
  const lastLine = places ? "" : ` (line ${last.line})`;
  const which = (kept: number) => (kept === 0 ? `the last${lastLine}` : `the first${kept > 1 ? ` ${kept}` : ""} and the last${lastLine}`);
  const shown = (kept: number) => `${kept + 1} of the ${total} matching lines`;
  // Where a search for the ones in between goes on: after the last of the first ones shown.
  const next = (kept: number) => (kept > 0 ? first[kept - 1]!.line + 1 : undefined);
  const between = (kept: number) => {
    const from = next(kept);
    if (from === undefined) return "Narrow the query or read specific lines.";
    if (!places) return `To see the ones in between, search again with from_line ${from}, or count them with group_by.`;
    // The ones in between, in the user's units: the lines after the first ones shown, up to the last match.
    const place = from < last.line ? places(from, last.line - 1) : undefined;
    return `The ${total - kept - 1} in between${place ? ` (${place})` : ""} ${total - kept - 1 === 1 ? "is" : "are"} not shown: search again with from_line ${from}, or count them with group_by.`;
  };
  const withFirst = (kept: number, cut: boolean): ToolResult => ({
    ...base,
    ...(cut
      ? { note: `Showing ${shown(kept)} to stay within the size limit: ${which(kept)}. ${between(kept)}` }
      // When every match is shown, there is nothing to say.
      : kept + 1 < total ? { note: `${shown(kept)} are shown: ${which(kept)}. ${between(kept)}` } : {}),
    ...(kept + 1 < total && next(kept) !== undefined ? { next_from_line: next(kept) } : {}),
    matches: [...first.slice(0, kept), last],
  });
  const whole = withFirst(first.length, false);
  if (JSON.stringify(whole).length <= limit) return whole;
  let kept = first.length;
  while (kept > 0 && JSON.stringify(withFirst(kept, true)).length > limit) kept--;
  const cut = withFirst(kept, true);
  if (JSON.stringify(cut).length <= limit) return cut;
  // Only the last match is left, and its note is too long for the room: a shorter one. It still
  // starts with "Showing ", so the result is taken as cut. `fit` must not put its own note in its
  // place, which would say "1 of 1 results" and drop the line of the last match. When even this
  // does not fit, `fit` cuts the result as text: the note, with that line (without `places`), comes
  // before the match.
  const lastOnly = { ...base, note: `Showing 1 of the ${total} matching lines: ${which(0)}. Narrow the search.`, matches: [last] };
  return fit(lastOnly, null, limit);
}

/**
 * The result of a search with `order: "last"`: the last matching lines, in the order of the file,
 * with a note that says so, and on which line the first match is. To fit `limit`, the earliest of
 * them are dropped first: the very last stays. `stopped` is given when the scan stopped early: the
 * last line of the lines searched, and the `to_line` of the call, which a search for the lines after
 * those it found keeps.
 */
export function lastMatches(base: ToolResult, first: LineMatch | undefined, last: LineMatch[], total: number, limit: number, stopped?: { end: number; toLine?: number }, places?: PlaceOf): ToolResult {
  const build = (kept: number, cut: boolean): ToolResult => {
    const shown = last.slice(last.length - kept);
    const end = shown.at(-1)?.line;
    // A scan that stopped early found these last: the lines after them were not all looked at. Its
    // note starts as those of the other searches that stopped early do, which `alreadyShown` looks
    // for: a later question has time of its own, and the call made then is run, not pointed back to.
    if (stopped) {
      // Nothing found means out of time (an exact search stops only past its limit on matches). It
      // is not known where the scan stopped, so no line is named to search from.
      if (end === undefined) {
        return { ...base, note: "The scan stopped early, out of time, before it found a matching line: the lines it did not reach may have some. Try a simpler pattern, mode \"exact\", or fewer lines with from_line and to_line.", matches: shown };
      }
      const lines = `${shown.length} ${plural(shown.length, "matching line")}`;
      const which = cut ? `Showing the last ${lines} it found to stay within the size limit` : `These are the last ${lines} it found`;
      // The search goes on after the last line found, in the same range. When that line is the last
      // of the range, the scan stopped there and missed none of it: there is nothing to search on.
      // With `places`, the lines not reached are named in words; from_line and to_line stay, the
      // arguments of the next call.
      const again = `search again with from_line ${end + 1}${stopped.toLine !== undefined ? ` and to_line ${stopped.toLine}` : ""}.`;
      const place = places && end < stopped.end ? places(end + 1, stopped.end) : undefined;
      const later = end >= stopped.end ? "" : places ? ` There may be later ones${place ? ` (${place})` : ""}: ${again}` : ` There may be later ones, after line ${end}: ${again}`;
      return { ...base, note: `The scan stopped early; the total is a lower bound. ${which}, in the order of the file.${later}`, matches: shown };
    }
    // With `places`, the first match is named in words, and its line is a field (decision 71).
    const firstPlace = places && first ? places(first.line, first.line) : undefined;
    const where = places
      ? `.${firstPlace ? ` The first match is at ${firstPlace}.` : ""}`
      : `: the last match is on line ${end}${first ? `, and the first on line ${first.line}` : ""}.`;
    const note = shown.length < total
      // A cut result's note starts with "Showing ", as `alreadyShown` looks for: a call made later may have more room.
      ? cut
        ? `Showing the last ${shown.length} of the ${total} matching lines to stay within the size limit, in the order of the file${where} Narrow the query or read specific lines.`
        : `These are the last ${shown.length} of the ${total} matching lines, in the order of the file${where}`
      : undefined;
    const firstLine = note && places && first ? { first_match_line: first.line } : {};
    return { ...base, ...(note ? { note: typeof base.note === "string" ? `${base.note} ${note}` : note } : {}), ...firstLine, matches: shown };
  };
  const whole = build(last.length, false);
  if (JSON.stringify(whole).length <= limit) return whole;
  let kept = last.length;
  while (kept > 1 && JSON.stringify(build(kept, true)).length > limit) kept--;
  return fit(build(kept, true), null, limit);
}

/**
 * The words of `whole_file` on a `read_document` result cut short of its range by the size limit,
 * for a file of `totalLines` lines read from `start`: how many lines fit (`shown`, or none whole
 * when `cut`: the text of the first line was cut), and that `analyze_whole_document` reads all of
 * it. Whether the hint is given at all is the tool set's to decide. With `inWords` (u3), the file's
 * lines are not counted (`total_lines` gives them) and the cut line is not named: an answer told
 * the user it "could not read all 1,348 lines".
 */
export function wholeFileHint(totalLines: number, start: number, shown: number, cut: boolean, inWords = false): string {
  const total = totalLines.toLocaleString("en-US");
  const fitting = cut
    ? inWords ? "Not even one line fits here: the text of the first line asked for is cut." : `Not even one line fits here: the text of line ${start.toLocaleString("en-US")} is cut.`
    : `Only ${shown.toLocaleString("en-US")} ${shown === 1 ? "line fits" : "lines fit"} here.`;
  const whole = inWords ? "To read the whole file for a task that needs all of it" : `To read all ${total} lines for a task that needs all of them`;
  return `${fitting} ${whole}, such as a full summary or a timeline, use analyze_whole_document.`;
}
