// The pure parts of src/remarks.ts (0.99.17, E16): what a remark is, and how it is shown. What a
// take-back does to the citation marks is in test/citation-marks.test.ts (the scanner's rewind).
import { describe, expect, it } from "vitest";
import { checkRemarks, isRemark, shownRemark } from "../src/remarks.js";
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
});
