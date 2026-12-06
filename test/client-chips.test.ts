// The helpers of `llm-large-files/client` for a page that draws chips (0.99.19): an answer cut
// into text and chips, by its anchors or at its tokens.
import { describe, expect, it } from "vitest";
import { answerPieces, citationsOf, insertCitationTokens, tokenPieces, type AnswerCitation, type AnswerPiece, type CitationAnchor, type CitedSource } from "llm-large-files/client";

const source = (key: string, more: Partial<CitedSource> = {}): CitedSource => ({
  key, documentId: key.split(":")[0]!, name: "app.log", version: "v1", textVersion: 1, from: 3, to: 3, form: "line",
  locators: [{ kind: "line", line: 3 }], basis: "text", shown: true, seen: "shown", ...more,
});
const anchor = (label: number, at: number, sources: string[], more: Partial<CitationAnchor> = {}): CitationAnchor => ({ at, requestId: "r1", sources, status: "resolved", label, kind: "removed", ...more });

/** The pieces as short text: a chip as <label:keys>, or <label?> when its citation is not known. */
const drawn = (pieces: AnswerPiece[]): string => pieces.map((piece) => ("text" in piece ? piece.text : `<${piece.label}${piece.citation ? `:${piece.citation.sources.map((one) => one.key).join("+")}` : "?"}>`)).join("");

describe("citationsOf", () => {
  it("joins each anchor of a result with the sources it opens, in the order cited", () => {
    const sources = [source("log:3-3"), source("log:9-9"), source("log:5-5")];
    const result = { anchors: [anchor(1, 10, ["log:9-9", "log:3-3"]), anchor(2, 20, ["log:5-5"])], sources };
    expect(citationsOf(result)).toEqual([{ anchor: result.anchors[0], sources: [sources[1], sources[0]] }, { anchor: result.anchors[1], sources: [sources[2]] }]);
  });

  it("leaves out a source the result does not hold, and gives none for a result with no chips", () => {
    expect(citationsOf({ anchors: [anchor(1, 4, ["log:3-3", "gone:1-1"])], sources: [source("log:3-3")] })[0]!.sources.map((one) => one.key)).toEqual(["log:3-3"]);
    expect(citationsOf({})).toEqual([]);
    expect(citationsOf({ anchors: undefined, sources: undefined })).toEqual([]);
  });
});

describe("answerPieces", () => {
  const citations: AnswerCitation[] = [
    { anchor: anchor(1, "The fine is 30".length, ["log:3-3"]), sources: [source("log:3-3")] },
    { anchor: anchor(2, "The fine is 30. It doubles".length, ["log:9-9"]), sources: [source("log:9-9")] },
    { anchor: anchor(3, "The fine is 30. It doubles".length, ["log:5-5"]), sources: [source("log:5-5")] },
  ];
  const text = "The fine is 30. It doubles.";

  it("cuts the shown text at each chip; chips at one place keep their order", () => {
    expect(drawn(answerPieces(text, citations))).toBe("The fine is 30<1:log:3-3>. It doubles<2:log:9-9><3:log:5-5>.");
    expect(answerPieces(text, citations).filter((piece) => "text" in piece).map((piece) => (piece as { text: string }).text).join("")).toBe(text);
  });

  it("puts a chip past the end of the text so far at its end, and one before the start at the start", () => {
    expect(drawn(answerPieces("The fine", citations))).toBe("The fine<1:log:3-3><2:log:9-9><3:log:5-5>");
    expect(drawn(answerPieces(text, [{ anchor: anchor(1, -4, ["log:3-3"]), sources: [] }]))).toBe(`<1:>${text}`);
  });

  it("takes the chips in any order, and gives the text alone when there are none", () => {
    expect(drawn(answerPieces(text, [...citations].reverse()))).toBe("The fine is 30<1:log:3-3>. It doubles<3:log:5-5><2:log:9-9>.");
    expect(answerPieces(text, [])).toEqual([{ text }]);
    expect(answerPieces("", [])).toEqual([]);
  });

  it("counts places as the anchors do, in UTF-16 units: Hebrew, and a character of two units", () => {
    const hebrew = "הקנס הוא 30 ש״ח 😀 לכל יום.";
    const at = "הקנס הוא 30 ש״ח 😀".length;
    expect(drawn(answerPieces(hebrew, [{ anchor: anchor(1, at, ["log:3-3"]), sources: [source("log:3-3")] }]))).toBe("הקנס הוא 30 ש״ח 😀<1:log:3-3> לכל יום.");
  });
});

describe("tokenPieces", () => {
  const citations: AnswerCitation[] = [
    { anchor: anchor(1, 0, ["log:3-3"]), sources: [source("log:3-3")] },
    { anchor: anchor(2, 0, ["log:9-9"]), sources: [source("log:9-9")] },
  ];

  it("cuts a text at its tokens, each a chip by its label", () => {
    expect(drawn(tokenPieces("הקנס 30 ש״ח⟦1⟧, ועוד⟦2⟧.", citations))).toBe("הקנס 30 ש״ח<1:log:3-3>, ועוד<2:log:9-9>.");
    expect(drawn(tokenPieces("⟦2⟧⟦1⟧", citations))).toBe("<2:log:9-9><1:log:3-3>");
  });

  it("a token whose chip is not known yet is a piece with its label and no citation", () => {
    expect(tokenPieces("a⟦3⟧ b", citations)).toEqual([{ text: "a" }, { label: 3 }, { text: " b" }]);
    expect(drawn(tokenPieces("a⟦1⟧", []))).toBe("a<1?>");
  });

  it("leaves text with no token as it is, and brackets that are no token", () => {
    expect(tokenPieces("no chips here", citations)).toEqual([{ text: "no chips here" }]);
    expect(tokenPieces("⟦x⟧ ⟦⟧ ⟦1", citations)).toEqual([{ text: "⟦x⟧ ⟦⟧ ⟦1" }]);
    expect(tokenPieces("", citations)).toEqual([]);
  });

  it("gives the same chips, at the same places, as answerPieces gives for the anchors", () => {
    const text = "The fine is 30. It doubles.";
    const placed: AnswerCitation[] = [
      { anchor: anchor(1, "The fine is 30".length, ["log:3-3"]), sources: [source("log:3-3")] },
      { anchor: anchor(2, "The fine is 30. It doubles".length, ["log:9-9"]), sources: [source("log:9-9")] },
    ];
    expect(tokenPieces(insertCitationTokens(text, placed.map((one) => one.anchor)), placed)).toEqual(answerPieces(text, placed));
  });
});
