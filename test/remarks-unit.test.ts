// The pure parts of src/remarks.ts (0.99.17, E16 and E24-E25): what a remark is, how it is shown,
// whether a cut request fits the question's ceilings, and the fresh hider a take-back makes.
import { describe, expect, it } from "vitest";
import { CitationHider } from "llm-large-files";
import { checkRemarks, isRemark, refedHider, resendFits, shownRemark } from "../src/remarks.js";
import type { ModelReply } from "../src/model.js";

const reply = (more: Partial<ModelReply>): ModelReply => ({ text: "", calls: [], ...more });
const call = { id: "c1", name: "search_document", args: {} };

describe("remarks: the pure parts", () => {
  it("checks the option", () => {
    expect(() => checkRemarks(undefined)).not.toThrow();
    expect(() => checkRemarks("show")).not.toThrow();
    expect(() => checkRemarks("hide")).not.toThrow();
    expect(() => checkRemarks("HIDE")).toThrow('remarks must be "show" or "hide", and is "HIDE".');
    expect(() => checkRemarks(true)).toThrow("and is boolean.");
    expect(() => checkRemarks(null)).toThrow("and is null.");
  });

  it("knows a remark by the reply: tool calls, or a call that could not be read; not a refusal", () => {
    expect(isRemark(reply({ text: "Let me look.", calls: [call] }))).toBe(true);
    expect(isRemark(reply({ text: "Let me look.", finish: "malformed_call" }))).toBe(true);
    expect(isRemark(reply({ text: "The answer." }))).toBe(false);
    expect(isRemark(reply({ text: "The answer.", finish: "cut" }))).toBe(false);
    expect(isRemark(reply({ text: "x", calls: [call], blockReason: "SAFETY" }))).toBe(false);
  });

  it("shows a remark without the line break put before it", () => {
    expect(shownRemark("\n\nNow the warnings.", true)).toBe("Now the warnings.");
    expect(shownRemark("\n\nNow the warnings.", false)).toBe("\n\nNow the warnings.");
    expect(shownRemark("Looking.", true)).toBe("Looking.");
  });

  it("fits a cut request within limits.requests: a tool turn keeps one for the answer", () => {
    const base = { paid: 10, again: 10, spent: 0, ceiling: Number.POSITIVE_INFINITY, closing: 10 };
    // The cut attempt and the retry: two requests; a turn keeps a third.
    expect(resendFits({ ...base, answering: true, requests: 3, maxRequests: 5 })).toBe(true);
    expect(resendFits({ ...base, answering: true, requests: 4, maxRequests: 5 })).toBe(false);
    expect(resendFits({ ...base, answering: false, requests: 2, maxRequests: 5 })).toBe(true);
    expect(resendFits({ ...base, answering: false, requests: 3, maxRequests: 5 })).toBe(false);
    expect(resendFits({ ...base, answering: false, requests: 300 })).toBe(true);
  });

  it("fits a cut request within the ceiling of input tokens", () => {
    const base = { requests: 1, paid: 10, again: 12, closing: 20, spent: 100 };
    expect(resendFits({ ...base, answering: true, ceiling: 122 })).toBe(true);
    expect(resendFits({ ...base, answering: true, ceiling: 121 })).toBe(false);
    expect(resendFits({ ...base, answering: false, ceiling: 142 })).toBe(true);
    expect(resendFits({ ...base, answering: false, ceiling: 141 })).toBe(false);
  });

  it("makes a fresh hider in the old one's state: what comes next is shown alike, chips at the same places", () => {
    const names = { "log-1": "app.log", "notes-1": "notes.md" };
    const fed = ["see L4-L5 of the runbook", { lines: ["12| policy-1 says L9"] }];
    const make = () => new CitationHider(names, [], { wholeAnswer: false });
    const requests = ["Looking at the errors (app.log L97), and", "\n\nthe warnings (app.log L13) too (L4-L5)."];
    // The old hider: fed as the question went, each request streamed in pieces, then flushed.
    const old = make();
    for (const value of fed) old.addToolResult(value);
    let shown = 0;
    for (const text of requests) {
      for (let at = 0; at < text.length; at += 7) shown += old.push(text.slice(at, at + 7)).length;
      shown += old.flush().length;
      old.drainEntries();
    }
    const fresh = refedHider(make, fed, requests);
    expect(fresh.shown).toBe(shown);
    const next = "\n\nThere are 51 errors (app.log L194). (L4-L5) stays";
    const outOld = old.push(next) + old.flush();
    const outFresh = fresh.hider.push(next) + fresh.hider.flush();
    expect(outFresh).toBe(outOld);
    expect(fresh.hider.drainEntries()).toEqual(old.drainEntries());
    expect(outFresh).toContain("(L4-L5)");
  });
});
