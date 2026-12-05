// 0.99.14 gates, citationMarkers "remove", on every recorded answer (specs/03-privacy-sse G7–G10,
// replayed leniently): with eventResults off no quote in any event or SSE message; every answer
// with chips has anchors and sources, without quotes, in SSE run.finish, each anchor inside the
// text; every quote cut from what the model was sent. The checks hold whatever is recorded: the
// counts they need are read from the cassette folder, and the two floors are shares, so a recording
// made again edits nothing here (until 0.99.17 the floors were the tallies of the recordings, 146
// answers with chips and 476 quotes, typed again at each recording).
import { describe, expect, it } from "vitest";
import { recorded, replayAll } from "./sources-replay-lib.js";

describe("sources on the recorded answers: remove", { timeout: 600_000 }, async () => {
  const run = await replayAll({ citationMarkers: "remove" });

  it("replays every recording leniently, every request answered by a recorded turn, with no error", () => {
    expect(run.recordings).toBeGreaterThan(0);
    expect({ recordings: run.recordings, answers: run.answers.length }).toEqual(recorded());
    expect(run.answers.filter((answer) => answer.misses > 0 || answer.error).map((answer) => `${answer.id}: ${answer.error ?? `${answer.misses} misses`}`)).toEqual([]);
  });

  it("G7: no quote in any event or SSE message with eventResults off", () => {
    expect(run.answers.reduce((sum, answer) => sum + answer.quoteKeys, 0)).toBe(0);
  });

  it("G8: every answer with chips has anchors and sources, without quotes, in SSE run.finish, each anchor inside the text", () => {
    const withChips = run.answers.filter((answer) => answer.anchors > 0);
    const missing = withChips.filter((answer) => !Array.isArray(answer.sseFinish?.anchors) || !(answer.sseFinish!.anchors as unknown[]).length || !Array.isArray(answer.sseFinish?.sources) || !(answer.sseFinish!.sources as unknown[]).length);
    expect(missing.map((answer) => answer.id)).toEqual([]);
    expect(run.answers.flatMap((answer) => answer.leaks)).toEqual([]);
    // No answer cites and has no chip: a citation is a mark, and a mark is a chip. (The double
    // brackets of the recordings that are no mark stay in the text with no chip: their shapes are
    // in test/citation-marks-recorded.test.ts.)
    const keptOnly = run.answers.filter((answer) => answer.cites && answer.anchors === 0).map((answer) => answer.id);
    expect(keptOnly, "answers that cite with no chip").toEqual([]);
    // A loose floor, so that chips gone from every answer fail: most recorded answers cite.
    expect(withChips.length, `${withChips.length} of ${run.answers.length} answers have chips`).toBeGreaterThan(run.answers.length / 2);
  });

  it("G9 and G10: every quote is cut from what the model was sent, and sources have quotes", () => {
    expect(run.answers.flatMap((answer) => answer.uncovered.map((key) => `${answer.id} ${key}`))).toEqual([]);
    const quotes = run.answers.reduce((sum, answer) => sum + answer.quotes.length, 0);
    const sources = run.answers.reduce((sum, answer) => sum + answer.sources, 0);
    // A loose floor, so that quotes gone from the sources fail: about half of the sources had one
    // when it was set (476 of 929).
    expect(quotes, `${quotes} quotes of ${sources} sources`).toBeGreaterThan(sources / 4);
  });

  it("CIT-6: lineTalk on every answer, and harmful line talk left in no more answers than 0.99.12's 11", () => {
    const verdicts = run.answers.map((answer) => answer.lineTalk);
    expect(verdicts.every((verdict) => verdict !== undefined)).toBe(true);
    const harmful = verdicts.filter((verdict) => verdict === "harmful").length;
    expect(harmful, `${harmful} harmful, ${verdicts.filter((verdict) => verdict === "harmless").length} harmless`).toBeLessThanOrEqual(Number(process.env.LLF_HARMFUL_CEILING ?? 11));
  });
});
