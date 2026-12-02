// 0.99.14 gate CIT-17, sources "off", on the 158 recorded answers of 0.99.17 (replayed leniently): no
// citation event, empty anchors and sources,
// no locator or quote in any event or SSE message; the text is that of "remove".
import { describe, expect, it } from "vitest";
import { replayAll, sha256, SHOWN } from "./sources-replay-lib.js";
import { AWAITS_RERECORD } from "./awaits-rerecord.js";

describe("sources on the recorded answers: sources off (CIT-17)", { timeout: 600_000 }, async () => {
  const run = await replayAll({ sources: "off" });

  it("replays the 118 recordings leniently, every request answered by a recorded turn, with no error", () => {
    expect(run.recordings).toBe(118);
    expect(run.answers.filter((answer) => answer.misses > 0 || answer.error).map((answer) => `${answer.id}: ${answer.error ?? `${answer.misses} misses`}`)).toEqual([]);
  });

  // Awaits recordings whose answers cite with marks: on the recorded ones no answer has a chip, so this would pass on nothing.
  it.skipIf(AWAITS_RERECORD)("sends no citation event, has empty anchors and sources, and no locator or quote in any event or SSE message", () => {
    expect(run.answers.reduce((sum, answer) => sum + answer.citationEvents + answer.anchors + answer.sources + answer.quoteKeys, 0)).toBe(0);
    expect(run.answers.flatMap((answer) => answer.leaks)).toEqual([]);
  });

  // Awaits recordings whose answers cite with marks: the recorded ones cite in brackets, which stay in the text shown.
  it.skipIf(AWAITS_RERECORD)("shows the text of remove", () => {
    expect(run.answers.filter((answer) => sha256(answer.text) !== SHOWN[answer.id]).map((answer) => answer.id)).toEqual([]);
  });
});
