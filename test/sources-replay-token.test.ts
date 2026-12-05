// 0.99.14 gates, citationMarkers "token", on every recorded answer (replayed leniently): a token
// ⟦n⟧ at each chip, and no quote in events or SSE.
import { describe, expect, it } from "vitest";
import { recorded, replayAll } from "./sources-replay-lib.js";

describe("sources on the recorded answers: token", { timeout: 600_000 }, async () => {
  const run = await replayAll({ citationMarkers: "token" });

  it("replays every recording leniently, every request answered by a recorded turn, with no error", () => {
    expect(run.recordings).toBeGreaterThan(0);
    expect({ recordings: run.recordings, answers: run.answers.length }).toEqual(recorded());
    expect(run.answers.filter((answer) => answer.misses > 0 || answer.error).map((answer) => `${answer.id}: ${answer.error ?? `${answer.misses} misses`}`)).toEqual([]);
  });

  it("shows ⟦n⟧ at each chip, one token for each anchor, and no quote reaches an event or SSE", () => {
    expect(run.answers.filter((answer) => (answer.text.match(/\u27e6\d+\u27e7/gu) ?? []).length !== answer.anchors).map((answer) => answer.id)).toEqual([]);
    expect(run.answers.some((answer) => answer.anchors > 0)).toBe(true);
    expect(run.answers.reduce((sum, answer) => sum + answer.quoteKeys, 0)).toBe(0);
    expect(run.answers.flatMap((answer) => answer.leaks)).toEqual([]);
  });
});
