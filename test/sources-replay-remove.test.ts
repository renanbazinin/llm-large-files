// 0.99.14 gates, citationMarkers "remove", on the 158 recorded answers of 0.99.17 (specs/03-privacy-sse
// G7–G10, replay 118/118, lenient): with eventResults off no quote in any event or
// SSE message; every answer with chips has anchors and sources, without quotes, in SSE run.finish,
// each anchor inside the text; every quote cut from what the model was sent; at least 333 quotes,
// the count of these recordings (the floor was 293 on the 0.99.15 recordings, and the spec's 215
// on those of 0.99.14).
import { describe, expect, it } from "vitest";
import { replayAll, sha256, SHOWN } from "./sources-replay-lib.js";
import { AWAITS_RERECORD } from "./awaits-rerecord.js";

/**
 * The 6 answers of the 0.99.17 recordings that cite and keep every citation in the text, each as
 * the model wrote it. Four name real lines of payments-service.log: Flash-Lite's third answer of
 * chat-uploads, the file in code and "L17280 ואילך"; its chat-log-orders, which quotes the log's
 * profile, "[ERROR ×37, L17280]", in code; Flash's log-pay5031 in words ("spanning lines 17280 to
 * 25680", spec 02 R3) and its log-deploy ("Reference: …, line 30000: …"). Two are Flash's answers of
 * budget-chat-rows, the row in words beside the sheet ("שורה 32 בגיליון "תקציב""). There is no chip
 * to place in any of them. On the 0.99.15 recordings there were 2 (Flash-Lite's chat-uploads#3 and
 * Flash's chat-log-orders#1), and on the 0.99.14 recordings 3. Flash's sales-east-searched#1 is the
 * seventh: its one citation is a list after words, "(e.g., see rows such as Row 53, Row 106, and
 * Row 159)", which stays whole (its last two rows had chips while the list was shown cut).
 */
const KEPT_ONLY = ["gemini-3.5-flash-lite/chat-uploads#3", "gemini-3.5-flash-lite/chat-log-orders#1", "gemini-3.8-flash/budget-chat-rows#1", "gemini-3.8-flash/budget-chat-rows#2", "gemini-3.8-flash/sales-east-searched#1", "gemini-3.8-flash/log-pay5031#1", "gemini-3.8-flash/log-deploy#1"];

describe("sources on the recorded answers: remove", { timeout: 600_000 }, async () => {
  const run = await replayAll({ citationMarkers: "remove" });

  it("replays the 118 recordings leniently, every request answered by a recorded turn, with no error", () => {
    expect(run.recordings).toBe(118);
    expect(run.answers).toHaveLength(158);
    expect(run.answers.filter((answer) => answer.misses > 0 || answer.error).map((answer) => `${answer.id}: ${answer.error ?? `${answer.misses} misses`}`)).toEqual([]);
  });

  // Awaits recordings whose answers cite with marks: the recorded ones cite in brackets, which stay in the text shown.
  it.skipIf(AWAITS_RERECORD)("shows the texts pinned for showCitations: false", () => {
    expect(run.answers.filter((answer) => sha256(answer.text) !== SHOWN[answer.id]).map((answer) => answer.id)).toEqual([]);
  });

  // Awaits recordings whose answers cite with marks: on the recorded ones no answer has a source, so this would pass on nothing.
  it.skipIf(AWAITS_RERECORD)("G7: no quote in any event or SSE message with eventResults off", () => {
    expect(run.answers.reduce((sum, answer) => sum + answer.quoteKeys, 0)).toBe(0);
  });

  // Awaits recordings whose answers cite with marks: the recorded ones hold no mark, so no answer has a chip.
  it.skipIf(AWAITS_RERECORD)("G8: every answer with chips has anchors and sources, without quotes, in SSE run.finish, each anchor inside the text", () => {
    const withChips = run.answers.filter((answer) => answer.anchors > 0);
    const missing = withChips.filter((answer) => !Array.isArray(answer.sseFinish?.anchors) || !(answer.sseFinish!.anchors as unknown[]).length || !Array.isArray(answer.sseFinish?.sources) || !(answer.sseFinish!.sources as unknown[]).length);
    expect(missing.map((answer) => answer.id)).toEqual([]);
    expect(run.answers.flatMap((answer) => answer.leaks)).toEqual([]);
    // The answers that cite and have no chip keep all their citations in the text, by the hiding
    // rules (a real log line in words or in code, a row in words beside its sheet): there is
    // nothing to place.
    const keptOnly = run.answers.filter((answer) => answer.cites && answer.anchors === 0).map((answer) => answer.id);
    expect(keptOnly, "answers that cite with no chip").toEqual(KEPT_ONLY);
    // 136 of the 158 answers of the 0.99.17 recordings have chips (the floor was 103 on the 124
    // answers of the 0.99.15 recordings).
    expect(withChips.length, `${withChips.length} answers with chips`).toBeGreaterThanOrEqual(Number(process.env.LLF_CHIP_FLOOR ?? 136));
  });

  // Awaits recordings whose answers cite with marks: with no chip there is no source, and no quote to count.
  it.skipIf(AWAITS_RERECORD)("G9 and G10: every quote is cut from what the model was sent, and at least 333 sources have one (the floor was 293 on the 0.99.15 recordings, 215 on those of 0.99.14)", () => {
    expect(run.answers.flatMap((answer) => answer.uncovered.map((key) => `${answer.id} ${key}`))).toEqual([]);
    const quotes = run.answers.reduce((sum, answer) => sum + answer.quotes.length, 0);
    const sources = run.answers.reduce((sum, answer) => sum + answer.sources, 0);
    expect({ quotes, sources }).toEqual({ quotes: expect.any(Number), sources: expect.any(Number) });
    // 333, and 332 before: Flash-Lite's second answer of budget-chat-rows, a follow-up with no tool
    // call, now has its chip resolved to the row, and so the quote of that row.
    expect(quotes, `${quotes} quotes of ${sources} sources`).toBeGreaterThanOrEqual(Number(process.env.LLF_QUOTE_FLOOR ?? 333));
  });

  // Awaits recordings whose answers cite with marks: the citations in brackets of the recorded ones stay in the text, and count as line talk left.
  it.skipIf(AWAITS_RERECORD)("CIT-6: lineTalk on every answer; harmful line talk left in no more answers than 0.99.12's 11", () => {
    const verdicts = run.answers.map((answer) => answer.lineTalk);
    expect(verdicts.every((verdict) => verdict !== undefined)).toBe(true);
    const harmful = verdicts.filter((verdict) => verdict === "harmful").length;
    expect(harmful, `${harmful} harmful, ${verdicts.filter((verdict) => verdict === "harmless").length} harmless`).toBeLessThanOrEqual(Number(process.env.LLF_HARMFUL_CEILING ?? 11));
  });
});
