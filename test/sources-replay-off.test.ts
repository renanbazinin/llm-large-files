// 0.99.14 gate CIT-17, sources "off", on every recorded answer (replayed leniently): no citation
// event, empty anchors and sources, no locator or quote in any event or SSE message.
import { describe, expect, it } from "vitest";
import { recorded, replayAll } from "./sources-replay-lib.js";

describe("sources on the recorded answers: sources off (CIT-17)", { timeout: 600_000 }, async () => {
  const run = await replayAll({ sources: "off" });

  it("replays every recording leniently, every request answered by a recorded turn, with no error", () => {
    expect(run.recordings).toBeGreaterThan(0);
    expect({ recordings: run.recordings, answers: run.answers.length }).toEqual(recorded());
    expect(run.answers.filter((answer) => answer.misses > 0 || answer.error).map((answer) => `${answer.id}: ${answer.error ?? `${answer.misses} misses`}`)).toEqual([]);
  });

  it("sends no citation event, has empty anchors and sources, and no locator or quote in any event or SSE message", () => {
    expect(run.answers.reduce((sum, answer) => sum + answer.citationEvents + answer.anchors + answer.sources + answer.quoteKeys, 0)).toBe(0);
    expect(run.answers.flatMap((answer) => answer.leaks)).toEqual([]);
  });
});
