// 0.99.14 gates, citationMarkers "remove", on the 158 recorded answers of 0.99.17 (specs/03-privacy-sse
// G7–G10, replay 118/118, lenient): with eventResults off no quote in any event or
// SSE message; every answer with chips has anchors and sources, without quotes, in SSE run.finish,
// each anchor inside the text; every quote cut from what the model was sent; at least 476 quotes,
// the count of these recordings, made with citation marks (333 on the recordings before them, 293
// on those of 0.99.15, and the spec's 215 on those of 0.99.14).
import { describe, expect, it } from "vitest";
import { replayAll, sha256, SHOWN } from "./sources-replay-lib.js";

/**
 * The answers that cite and have no chip: none. A citation is a mark, and a mark is a chip. On the
 * recordings made before the citation marks there were 7, each a citation written into a sentence
 * that stayed in the text. The double brackets of these recordings that are no mark, which stay in
 * the text with no chip, are listed in test/citation-marks-recorded.test.ts.
 */
const KEPT_ONLY: string[] = [];

describe("sources on the recorded answers: remove", { timeout: 600_000 }, async () => {
  const run = await replayAll({ citationMarkers: "remove" });

  it("replays the 118 recordings leniently, every request answered by a recorded turn, with no error", () => {
    expect(run.recordings).toBe(118);
    expect(run.answers).toHaveLength(158);
    expect(run.answers.filter((answer) => answer.misses > 0 || answer.error).map((answer) => `${answer.id}: ${answer.error ?? `${answer.misses} misses`}`)).toEqual([]);
  });

  it("shows the texts pinned for showCitations: false", () => {
    expect(run.answers.filter((answer) => sha256(answer.text) !== SHOWN[answer.id]).map((answer) => answer.id)).toEqual([]);
  });

  it("G7: no quote in any event or SSE message with eventResults off", () => {
    expect(run.answers.reduce((sum, answer) => sum + answer.quoteKeys, 0)).toBe(0);
  });

  it("G8: every answer with chips has anchors and sources, without quotes, in SSE run.finish, each anchor inside the text", () => {
    const withChips = run.answers.filter((answer) => answer.anchors > 0);
    const missing = withChips.filter((answer) => !Array.isArray(answer.sseFinish?.anchors) || !(answer.sseFinish!.anchors as unknown[]).length || !Array.isArray(answer.sseFinish?.sources) || !(answer.sseFinish!.sources as unknown[]).length);
    expect(missing.map((answer) => answer.id)).toEqual([]);
    expect(run.answers.flatMap((answer) => answer.leaks)).toEqual([]);
    // No answer cites and has no chip.
    const keptOnly = run.answers.filter((answer) => answer.cites && answer.anchors === 0).map((answer) => answer.id);
    expect(keptOnly, "answers that cite with no chip").toEqual(KEPT_ONLY);
    // 146 of the 158 recorded answers have chips (136 on the recordings before the citation marks,
    // 103 of the 124 answers of the 0.99.15 recordings).
    expect(withChips.length, `${withChips.length} answers with chips`).toBeGreaterThanOrEqual(Number(process.env.LLF_CHIP_FLOOR ?? 146));
  });

  it("G9 and G10: every quote is cut from what the model was sent, and at least 476 sources have one (333 on the recordings before the citation marks, 293 on those of 0.99.15)", () => {
    expect(run.answers.flatMap((answer) => answer.uncovered.map((key) => `${answer.id} ${key}`))).toEqual([]);
    const quotes = run.answers.reduce((sum, answer) => sum + answer.quotes.length, 0);
    const sources = run.answers.reduce((sum, answer) => sum + answer.sources, 0);
    expect({ quotes, sources }).toEqual({ quotes: expect.any(Number), sources: expect.any(Number) });
    // 476 quotes of 929 sources, on 820 chips.
    expect(quotes, `${quotes} quotes of ${sources} sources`).toBeGreaterThanOrEqual(Number(process.env.LLF_QUOTE_FLOOR ?? 476));
  });

  it("CIT-6: lineTalk on every answer; harmful line talk left in 3 answers of these recordings, and in no more than 0.99.12's 11", () => {
    const verdicts = run.answers.map((answer) => answer.lineTalk);
    expect(verdicts.every((verdict) => verdict !== undefined)).toBe(true);
    const harmful = verdicts.filter((verdict) => verdict === "harmful").length;
    expect(harmful, `${harmful} harmful, ${verdicts.filter((verdict) => verdict === "harmless").length} harmless`).toBeLessThanOrEqual(Number(process.env.LLF_HARMFUL_CEILING ?? 11));
  });
});
