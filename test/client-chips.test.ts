// The helpers of `llm-large-files/client` for a page that draws chips (0.99.19): an answer cut
// into text and chips, by its anchors or at its tokens, what a source's hover card says, and the
// list of sources under an answer.
import { describe, expect, it } from "vitest";
import { answerPieces, citationsOf, insertCitationTokens, sourceCard, sourcesList, tokenPieces, type AnswerCitation, type AnswerPiece, type CitationAnchor, type CitedSource } from "llm-large-files/client";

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

describe("sourceCard", () => {
  it("says the file and the place, in Hebrew or English", () => {
    const row = source("sales:8-8@Customers", { name: "sales.xlsx", from: 8, to: 8, form: "row", locators: [{ kind: "row", sheetIndex: 2, sheet: "לקוחות", row: 8 }], quote: "שם: דנה | עיר: חיפה" });
    expect(sourceCard(row, "he")).toEqual({ title: "sales.xlsx", place: "גיליון לקוחות · שורה 8", label: "sales.xlsx, גיליון לקוחות · שורה 8", state: "ok", shown: true, quote: "שם: דנה | עיר: חיפה" });
    expect(sourceCard(row).place).toBe("Sheet לקוחות · row 8");
    expect(sourceCard(source("log:3-3"), "en")).toEqual({ title: "app.log", place: "line 3", label: "app.log, line 3", state: "ok", shown: true });
    expect(sourceCard(source("p:1-9", { name: "policy.pdf", locators: [{ kind: "page", page: 3, toPage: 4 }] }), "he").place).toBe("עמודים 3–4");
  });

  it("joins the parts of a range across sheets, and has no place for the file alone", () => {
    const across = source("sales:2-40", { locators: [{ kind: "row", sheetIndex: 1, sheet: "Sales", row: 2, toRow: 9 }, { kind: "row", sheetIndex: 2, sheet: "Costs", row: 1, toRow: 4 }] });
    expect(sourceCard(across).place).toBe("Sheet Sales · rows 2–9; Sheet Costs · rows 1–4");
    const whole = source("log:0-0", { from: 0, to: 0, whole: true, locators: [{ kind: "document" }], basis: "none" });
    expect(sourceCard(whole)).toEqual({ title: "app.log", place: "", label: "app.log", state: "ok", shown: true });
  });

  it("says how sure the place is: removed, ambiguous, unresolved", () => {
    expect(sourceCard({ key: "log:3-3", documentId: "log", name: "app.log", from: 3, to: 3, removed: true } as unknown as CitedSource)).toEqual({ title: "app.log", place: "", label: "app.log", state: "removed", shown: false });
    const candidates = [{ documentId: "a", locator: { kind: "row" as const, sheetIndex: 1, row: 4 } }, { documentId: "b", locator: { kind: "row" as const, sheetIndex: 1, row: 4 } }];
    expect(sourceCard(source("?:4-4", { documentId: undefined, name: undefined, locators: [{ kind: "document" }], candidates } as Partial<CitedSource>))).toMatchObject({ title: "", place: "", label: "", state: "ambiguous" });
    expect(sourceCard(source("?:4-4", { documentId: undefined, name: undefined, locators: [{ kind: "document" }] } as Partial<CitedSource>)).state).toBe("unresolved");
    expect(sourceCard(source("log:9000-9000", { locators: [{ kind: "document" }], shown: false, seen: "past_end" }))).toMatchObject({ state: "unresolved", shown: false });
    // The model cited lines it was not shown: the place is decided, and the card can say so.
    expect(sourceCard(source("log:7-7", { shown: false, seen: "not_shown" }))).toMatchObject({ state: "ok", shown: false });
  });

  it("takes a source as a page gets it, without its quote", () => {
    const { quote: _quote, ...sent } = source("log:3-3", { quote: "ERROR disk full" });
    expect(sourceCard(sent)).toEqual({ title: "app.log", place: "line 3", label: "app.log, line 3", state: "ok", shown: true });
  });
});

describe("sourcesList", () => {
  const log3 = source("log:3-3");
  const log9 = source("log:9-9", { from: 9, to: 9, locators: [{ kind: "line", line: 9 }] });
  const row = source("sales:8-8@Customers", { name: "sales.xlsx", from: 8, to: 8, form: "row", locators: [{ kind: "row", sheetIndex: 2, sheet: "Customers", row: 8 }] });
  const citations: AnswerCitation[] = [
    { anchor: anchor(1, 5, ["log:9-9"]), sources: [log9] },
    { anchor: anchor(2, 9, ["sales:8-8@Customers", "log:3-3"]), sources: [row, log3] },
    { anchor: anchor(3, 20, ["log:9-9"]), sources: [log9] },
  ];

  it("lists each file once, in the order first cited, with its places and the chips that open each", () => {
    const list = sourcesList(citations);
    expect(list.map((file) => [file.documentId, file.title, file.removed, file.places.map((place) => [place.card.place, place.labels])])).toEqual([
      ["log", "app.log", false, [["line 9", [1, 3]], ["line 3", [2]]]],
      ["sales", "sales.xlsx", false, [["Sheet Customers · row 8", [2]]]],
    ]);
    expect(list[0]!.places[0]!.source).toBe(log9);
    expect(sourcesList(citations, "he")[1]!.places[0]!.card.place).toBe("גיליון Customers · שורה 8");
  });

  it("holds the citations of no decided file in one entry, and says a file was removed", () => {
    const unknown = source("?:4-4", { documentId: undefined, name: undefined, locators: [{ kind: "document" }] } as Partial<CitedSource>);
    const gone = { key: "old:2-2", documentId: "old", name: "old.txt", from: 2, to: 2, form: "line", removed: true } as unknown as CitedSource;
    const list = sourcesList([{ anchor: anchor(1, 0, ["?:4-4", "old:2-2"]), sources: [unknown, gone] }]);
    expect(list).toMatchObject([{ title: "", removed: false, places: [{ card: { state: "unresolved" }, labels: [1] }] }, { documentId: "old", title: "old.txt", removed: true, places: [{ card: { state: "removed" } }] }]);
    expect("documentId" in list[0]!).toBe(false);
    expect(sourcesList([])).toEqual([]);
  });
});
