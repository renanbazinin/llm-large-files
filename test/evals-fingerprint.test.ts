// The fingerprint of the build (evals/lib/fingerprint.ts): what its digest leaves out, and how a
// difference is told.
import { describe, expect, it } from "vitest";
import { fingerprintDiff, fingerprintText, questionDigest, stable, type Fingerprint } from "../evals/lib/fingerprint.js";

describe("the fingerprint", () => {
  it("leaves out what differs from run to run, and numbers the request IDs", () => {
    const event = (runId: string, requestId: string, time: number) => ({ type: "request.end", runId, requestId, time, ms: time, usage: { inputTokens: 7 }, source: { sha256: "a".repeat(64), version: "0123456789abcdef" } });
    expect(stable(event("run-1", "q-1", 5))).toEqual({ type: "request.end", requestId: "request-1", usage: { inputTokens: 7 }, source: {} });
    expect(questionDigest([event("run-1", "q-1", 5)], { text: "x" })).toBe(questionDigest([event("run-2", "q-9", 8)], { text: "x" }));
    expect(questionDigest([event("run-1", "q-1", 5)], { text: "x" })).not.toBe(questionDigest([event("run-1", "q-1", 5)], { text: "y" }));
  });

  it("keeps a version that is no file token", () => {
    expect(stable({ role: "tools", version: 1 })).toEqual({ role: "tools", version: 1 });
  });

  it("names the cassette and the first request that moved", () => {
    const kept: Fingerprint = { about: "", cases: { "m/a": { requests: ["aa:10", "bb:20"], questions: ["q1"] }, "m/b": { requests: ["cc:5"], questions: ["q2"] } } };
    expect(fingerprintDiff(kept, kept)).toEqual([]);
    const now: Fingerprint = { about: "", cases: { "m/a": { requests: ["aa:10", "dd:25", "ee:1"], questions: ["q1"] }, "m/b": { requests: ["cc:5"], questions: ["q9"] } } };
    expect(fingerprintDiff(kept, now)).toEqual([
      "m/a: request 2 of 2 changed (20 bytes kept, 25 bytes now; 3 requests now).",
      "m/b: the events or result of question 1 changed.",
    ]);
  });

  it("writes one line per cassette, in order", () => {
    const text = fingerprintText({ about: "x", cases: { "m/b": { requests: [], questions: [] }, "m/a": { requests: ["aa:1"], questions: ["q"] } } });
    expect(text.split("\n").filter((line) => line.startsWith("  \""))).toEqual(['  "m/a": {"requests":["aa:1"],"questions":["q"]},', '  "m/b": {"requests":[],"questions":[]}']);
    expect(JSON.parse(text).cases["m/a"].requests).toEqual(["aa:1"]);
  });
});
