// The eval harness of 0.99.16 (CIT-16, decisions 84-88): facts on the text the user sees, the
// number fact (since 0.99.17 a number anywhere in the answer, with whether the answer leads with it
// reported apart), `mustCite` on the answer's sources, `rows` and claims on what the model wrote,
// the citations' destinations and coverage, the phase-2 gates in counts, each call's arguments and
// errors, and the searched-CSV case, which awaited its first recording until 0.99.17.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore, type SourceLocator } from "llm-large-files";
import { fakeFetch, sse, utf8 } from "llm-large-files/testing";
import { evalCases, type EvalCase } from "../evals/cases.js";
import { buildFixtures, type EvalFacts, type EvalLibrary } from "../evals/fixtures.js";
import { checkFact, describeFact, headlineOf, locatorCovers, withoutCitations, type Fact, type FactContext, type FactSource } from "../evals/lib/facts.js";
import { phase2Gates } from "../evals/lib/gate.js";
import { markdown } from "../evals/lib/report.js";
import { callsOf, checkAnswer, recheckRun, runCase, type CaseRun, type QuestionRun } from "../evals/lib/runner.js";
import { countCitations, scoreCitations, type CitationScore } from "../evals/lib/score.js";

const folders: string[] = [];
afterEach(() => {
  for (const made of folders.splice(0)) rmSync(made, { recursive: true, force: true });
});

const context: FactContext = { evidence: [], names: { "budget-1": "תקציב.xlsx", "policy-1": "מדיניות.docx" }, formats: { "budget-1": "xlsx", "policy-1": "docx" }, linesWith: () => [] };
const status = (fact: Fact, text: string, given: Partial<FactContext> = {}) => checkFact(fact, text, { ...context, ...given }).status;

describe("the numbers of citations are no answer (D28)", () => {
  it("takes out L, line, [n] and ⟦n⟧ citations, and the rows a text names unless the fact is of kind row", () => {
    expect(withoutCitations("5 rows [6], ⟦7⟧, (file L8, L9), lines 10-11, Row 12, שורות 13 ו-14").match(/\d+/g)).toEqual(["5"]);
    expect(withoutCitations("Row 12, שורה 13 (L34)", true).match(/\d+/g)).toEqual(["12", "13"]);
    // A count before "rows" is not a row; "L12, 15" keeps the 15, which may be the answer.
    expect(withoutCitations("22 rows (L55), 18 days").match(/\d+/g)).toEqual(["22", "18"]);
  });

  it("fails a number fact met only by a citation's number: [6], ⟦6⟧, (Row 6), (שורה 6), (L6)", () => {
    for (const text of ["There are 5 East rows [6].", "There are 5 East rows ⟦6⟧.", "There are 5 East rows (Row 6).", "יש 5 שורות (שורה 6).", "There are 5 (L6)."]) expect(status({ number: 6 }, text), text).toBe("fail");
    expect(status({ number: 6 }, "There are 6 East rows [6].")).toBe("pass");
  });

  it("reads the row of a fact of kind row, and a claimed row of kind row", () => {
    expect(status({ number: 32, kind: "row" }, "בשורה 32 (תקציב.xlsx L34)")).toBe("pass");
    expect(status({ number: 32 }, "בשורה 32 (תקציב.xlsx L34)")).toBe("fail");
    expect(status({ mustNotClaim: { number: 34, kind: "row" } }, "בשורה 32 (שורה 34 בקובץ)")).toBe("fail");
    expect(status({ mustNotClaim: { number: 34 } }, "בשורה 32 (שורה 34 בקובץ)")).toBe("pass");
    expect(status({ mustNotClaim: { number: 34, kind: "row" } }, "בשורה 32 (תקציב.xlsx L34)")).toBe("pass");
  });
});

describe("the number fact: in the answer, and whether the answer leads with it reported apart (0.99.17)", () => {
  it("passes a number given after a list of rows, with leads false", () => {
    const rows = "The East rows are:\n\n- Row 53: 1,200\n- Row 106: 1,480\n- Row 159: 990\n\nTotal: 3,670";
    expect(headlineOf(rows)).toBe("The East rows are:\n- Row 53: 1,200\n- Row 106: 1,480");
    expect(checkFact({ number: 3670 }, rows, context)).toEqual({ fact: "number 3670", status: "pass", leads: false });
    // Until 0.99.17 the number had to be in the first 3 non-empty lines: this answer failed.
    const late = "## Answer\n\nThe totals follow.\n\nSee below.\n\nTotal: 15,508";
    expect(checkFact({ number: 15508 }, late, context)).toEqual({ fact: "number 15508", status: "pass", leads: false });
  });

  it("says leads true when the number is in the first 3 non-empty lines", () => {
    expect(checkFact({ number: 15508 }, "Total: 15,508\n\nOther numbers: 3, 4.", context)).toEqual({ fact: "number 15508", status: "pass", leads: true });
    expect(checkFact({ number: 15508, tolerance: 1 }, "## Answer\n\n\nAbout 15,508.4 in all.\n\nThe rows follow.", context)).toEqual({ fact: "number 15508 ±1", status: "pass", leads: true });
    // The numbers of citations and of rows are not read, in the first lines as in the rest.
    expect(checkFact({ number: 6 }, "See Row 6 [6].\n\nIt has 4.\n\nThe rows:\n\nIn all 6.", context)).toEqual({ fact: "number 6", status: "pass", leads: false });
    expect(checkFact({ number: 32, kind: "row" }, "It is in row 32.", context)).toEqual({ fact: "number 32", status: "pass", leads: true });
  });

  it("fails a number that is not in the answer, with no leads, and lists the first and the last numbers of a long answer", () => {
    expect(checkFact({ number: 7 }, "Total: 15,508", context)).toEqual({ fact: "number 7", status: "fail", detail: "numbers in the answer: 15508" });
    expect(checkFact({ number: 7 }, "No figure.", context)).toEqual({ fact: "number 7", status: "fail", detail: "numbers in the answer: none" });
    const long = `${Array.from({ length: 20 }, (_, index) => `- ${100 + index}`).join("\n")}\nTotal: 2,190`;
    expect(checkFact({ number: 2200 }, long, context).detail).toBe("numbers in the answer: 100, 101, 102, 103, 104, 105 … 115, 116, 117, 118, 119, 2190");
  });

  it("gives a fact tied to a label no leads, and keeps the words of a fact", () => {
    const late = "## Answer\n\nThe totals follow.\n\nSee below.\n\nTotal: 15,508";
    expect(checkFact({ number: 15508, near: { label: "Total" } }, late, context)).toEqual({ fact: "number 15508 next to Total", status: "pass" });
    // The words of a fact do not change: a recording compares facts by them.
    expect(describeFact({ number: 15508 })).toBe("number 15508");
    expect(describeFact({ number: 32, kind: "row" })).toBe("number 32");
  });
});

describe("a label that ends its line has its value on the next non-empty line (0.99.17)", () => {
  const total = (stop?: string[]): Fact => ({ number: 500, near: { label: "Total", ...(stop ? { stop } : {}) } });

  it("reads the value under a label followed only by spaces, a colon, emphasis or a list marker", () => {
    for (const text of ["Total:\n- 500", "**Total:**\n\n500 ILS", "- Total -\n\n\n  • 500", "### Total\n500", "Total: \n500"]) expect(status(total(), text), text).toBe("pass");
    expect(checkFact(total(), "Total:\n- 400", context)).toEqual({ fact: "number 500 next to Total", status: "fail", detail: "numbers next to Total: 400" });
  });

  it("reads only that line, up to a stop label, and not past a label with text after it", () => {
    // The line after the next is not the label's.
    expect(status(total(), "Total:\n- 400\n- 500")).toBe("fail");
    // A value on the label's own line is the label's: the next line is not read.
    expect(status(total(), "Total: 400\n500")).toBe("fail");
    expect(status(total(), "The total is given below.\n500")).toBe("fail");
    // The next line belongs to another label.
    expect(status(total(["Budget"]), "Total:\nBudget: 500")).toBe("fail");
    expect(status(total(["Budget"]), "Total:\n500 (Budget: 300)")).toBe("pass");
    expect(checkFact(total(), "Total:", context).detail).toBe("numbers next to Total: none");
  });
});

describe("a claimed number is compared within the default tolerance (0.99.17)", () => {
  const claim: Fact = { mustNotClaim: { number: 1534.5 } };

  it("fails a number within 0.005 of the claimed one, and passes one further away", () => {
    expect(checkFact(claim, "The net is 1,534.50.", context)).toEqual({ fact: "does not claim the number 1534.5", status: "fail", detail: "the answer gives 1534.5" });
    expect(status(claim, "The net is 1,534.504.")).toBe("fail");
    expect(status(claim, "The net is 1,534.496.")).toBe("fail");
    expect(status(claim, "The net is 1,534.51.")).toBe("pass");
    expect(status(claim, "The net is 1,534.")).toBe("pass");
    // A number fact of the same value passes exactly where the claim fails.
    for (const text of ["1,534.504", "1,534.51"]) expect(status({ number: 1534.5 }, text) === "pass", text).toBe(status(claim, text) === "fail");
  });
});

describe("mustCite on the answer's sources (D28)", () => {
  const cite: Fact = { mustCite: { document: "policy-1", text: "18 ימי חופשה" } };
  const section = (numbering: string): SourceLocator => ({ kind: "section", headings: ["חופשה"], numbering });
  const source = (from: number, to = from, locators: SourceLocator[] = [section("3.1")], documentId = "policy-1"): FactSource => ({ documentId, from, to, form: "line", locators });
  const own: Partial<FactContext> = { linesWith: () => [17], locatorOf: (_id, line) => (line === 17 ? section("3.1") : section("9")) };

  it("passes a source of the document whose lines hold the fact's text or whose locator covers its line", () => {
    expect(status(cite, "18 ימי חופשה.", { ...own, sources: [source(15, 19)] })).toBe("pass");
    // Another line of the same clause: the chip opens the place the fact is in.
    expect(status(cite, "18 ימי חופשה.", { ...own, sources: [source(18)] })).toBe("pass");
    expect(status(cite, "18 ימי חופשה.", { ...own, sources: [source(30, 30, [section("9")])] })).toBe("fail");
    expect(status(cite, "18 ימי חופשה.", { ...own, sources: [source(17, 17, [section("3.1")], "log-1")] })).toBe("fail");
    expect(status(cite, "18 ימי חופשה.", { ...own, sources: [] })).toBe("fail");
    expect(checkFact(cite, "18.", { ...context, ...own, sources: [source(30, 30, [section("9")])] }).detail).toBe("sources of מדיניות.docx: L30 (section); the fact is at L17");
  });

  it("reads the text's citations when the answer has no sources (kept with its citations)", () => {
    expect(status(cite, "18 ימי חופשה [[מדיניות.docx:L17]].", { linesWith: () => [17] })).toBe("pass");
  });

  it("covers a place by kind: rows of a sheet, pages, slides, lines, the same section", () => {
    expect(locatorCovers({ kind: "row", sheetIndex: 1, row: 30, toRow: 34 }, { kind: "row", sheetIndex: 1, row: 32 })).toBe(true);
    expect(locatorCovers({ kind: "row", sheetIndex: 2, row: 32 }, { kind: "row", sheetIndex: 1, row: 32 })).toBe(false);
    expect(locatorCovers({ kind: "page", page: 2, toPage: 3 }, { kind: "page", page: 3 })).toBe(true);
    expect(locatorCovers({ kind: "slide", slide: 2 }, { kind: "slide", slide: 2, notes: true })).toBe(false);
    expect(locatorCovers({ kind: "line", line: 40, toLine: 45 }, { kind: "line", line: 41 })).toBe(true);
    expect(locatorCovers({ kind: "sheet", sheetIndex: 1 }, { kind: "row", sheetIndex: 1, row: 3 })).toBe(false);
    expect(locatorCovers({ kind: "document" }, { kind: "document" })).toBe(false);
  });
});

describe("rows and claims on what the model wrote (D28)", () => {
  // Flash-Lite's budget-units: the hider took the wrong "שורה 3" out of the text; modelText keeps it.
  const facts: Fact[] = [{ says: "אלפי ש" }, { rows: { document: "budget-1", valid: [1] } }];
  const answer = { text: "הכותרת היא \"תקציב מחלקות 2026\" (עמודה A), באלפי ש\"ח.", modelText: "הכותרת היא \"תקציב מחלקות 2026\" (כפי שמופיע בשורה 3, עמודה A) [(budget-1 L3)](budget-1), באלפי ש\"ח." };

  it("passes the gate on the text shown and reports the wrong row of modelText apart", () => {
    const checked = checkAnswer(facts, answer, context);
    expect(checked.passed).toBe(true);
    expect(checked.modelPassed).toBe(false);
    expect(checked.modelFacts![1]).toMatchObject({ fact: "names only row 1 of budget-1", status: "fail" });
    expect(checkAnswer(facts, { text: answer.text }, context).modelPassed).toBe(true);
    expect(checkAnswer([{ says: "x" }], { text: "x" }, context).modelPassed).toBeUndefined();
  });

  it("keeps a recheck's cited-line verdict when the run kept no sources, and checks it from the sources when it did", () => {
    const cite: Fact = { mustCite: { document: "policy-1", text: "18" } };
    expect(checkAnswer([cite], { text: "18" }, context, [{ fact: describeFact(cite), status: "pass" }]).facts[0]!.status).toBe("pass");
    expect(checkAnswer([cite], { text: "18", sources: [] }, context, [{ fact: describeFact(cite), status: "pass" }]).facts[0]!.status).toBe("fail");
  });
});

describe("where the citations went, and coverage (CIT-16)", () => {
  const facts: Fact[] = [{ number: 250 }, { rows: { document: "budget-1", valid: [32] } }];
  const rowSource = (key: string, row: number) => ({ key, documentId: "budget-1", from: row, to: row, form: "row" as const, locators: [{ kind: "row" as const, sheetIndex: 1, row }] });
  const rowContext: FactContext = { ...context, linesWith: (_id, phrase) => (/^Row (\d+):$/.test(phrase) ? [Number(/\d+/.exec(phrase)![0]) + 2] : []), locatorOf: (_id, line) => ({ kind: "row", sheetIndex: 1, row: line - 2 }) };

  it("counts every citation the model wrote: chips by status and destination, what was left in the text, and what the hider took that the answer needed", () => {
    const text = "Row 32 holds 250. Its budget is 300 []. The total is 900.";
    const score = scoreCitations({
      text,
      anchors: [
        { at: 16, status: "resolved", kind: "removed", sources: ["a"] },
        { at: 36, status: "resolved", kind: "converted", sources: ["b"] },
        { at: 37, status: "ambiguous", kind: "removed", sources: ["c"] },
        { at: 56, status: "unresolved", kind: "removed", sources: ["d"] },
        { at: 56, status: "resolved", kind: "removed", sources: ["e"] },
      ],
      sources: [rowSource("a", 32), rowSource("b", 34), rowSource("c", 3), rowSource("d", 900), { key: "e", documentId: "policy-1", from: 5, to: 5, form: "line", locators: [{ kind: "section", numbering: "1" }] }],
      lineTalk: { verdict: "harmful", left: { mentions: 2, numbers: 2, harmfulMentions: 1, harmless: { logLine: 0, excelRow: 1, csvRow: 0 }, harmful: { wrongWorkbookRow: 1, workbookTextLine: 0, documentLine: 0, csvShifted: 0, outOfRange: 0, unattributed: 0 }, hashes: [] } },
      facts,
      checked: [{ fact: "number 250", status: "fail" }, { fact: "names only row 32 of budget-1", status: "pass" }],
      modelChecked: [{ fact: "number 250", status: "pass" }, { fact: "names only row 32 of budget-1", status: "pass" }],
      context: rowContext,
    });
    expect(score.destinations).toEqual({ right: 1, wrong: 1, resolved: 1, ambiguous: 1, unresolved: 1, leftInText: 2, removedButNeeded: 1, converted: 1 });
    expect(score.written).toBe(7);
    expect(score).toMatchObject({ validChip: true, harmful: true, wrongWorkbookRows: 2 });
    // One sentence states a fact (250) and has a chip at its end.
    expect(score.coverage).toEqual({ sentences: 1, withChip: 1 });
  });

  it("counts an answer with no chip and nothing left as not citing, and sums answers for the gates", () => {
    const none = scoreCitations({ text: "250.", anchors: [], sources: [], facts, checked: [], context: rowContext });
    expect(none).toMatchObject({ written: 0, validChip: false, harmful: false, coverage: { sentences: 1, withChip: 0 } });
    const counts = countCitations([none, undefined, { ...none, written: 2, validChip: true }]);
    expect(counts).toMatchObject({ answers: 2, citing: 1, validChip: 1 });
  });
});

describe("the phase-2 gates in counts (D30)", () => {
  const score = (more: Partial<CitationScore> = {}): CitationScore => ({ written: 1, destinations: { right: 0, wrong: 0, resolved: 1, ambiguous: 0, unresolved: 0, leftInText: 0, removedButNeeded: 0, converted: 0 }, validChip: true, harmful: false, wrongWorkbookRows: 0, coverage: { sentences: 1, withChip: 1 }, ...more });
  const question = (scored: CitationScore): QuestionRun => ({ turn: 1, answered: true, facts: [], passed: true, requests: 1, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, thoughtTokens: 0, ms: 1, ceilingReached: false, citations: null, tools: [], wholeReads: 0, log: [], score: scored });
  const run = (id: string, scored: CitationScore, passed = true, arm: CaseRun["unitsOff"] = []): CaseRun => ({ case: id, model: "m", mode: "live", run: 1, language: "en", kinds: ["lookup"], questions: [question(scored)], passed, unitsOff: arm });
  const ALL = ["u1", "u2", "u3", "u4", "u6", "u7"] as CaseRun["unitsOff"];
  const gate = (gates: ReturnType<typeof phase2Gates>, name: RegExp) => gates.find((one) => name.test(one.name))!;

  it("allows 2 fewer answers with a valid chip, and harmful line talk up to half the control's rounded up", () => {
    const control = [...Array.from({ length: 10 }, (_, index) => run(`c${index}`, score(), true, ALL)), ...["h1", "h2", "h3"].map((id) => run(id, score({ harmful: true }), true, ALL))];
    const two = [...Array.from({ length: 8 }, (_, index) => run(`c${index}`, score())), run("c8", score({ validChip: false })), run("c9", score({ validChip: false })), run("h1", score({ harmful: true })), run("h2", score({ harmful: true })), run("h3", score())];
    expect(gate(phase2Gates(control, two), /valid chip/)).toMatchObject({ control: "13 of 13", treatment: "11 of 13", met: true });
    expect(gate(phase2Gates(control, two), /harmful/)).toMatchObject({ control: "3", treatment: "2", bar: "at most 2 (half the control's, rounded up)", met: true });
    const three = two.map((one) => (one.case === "c7" ? run("c7", score({ validChip: false })) : one));
    expect(gate(phase2Gates(control, three), /valid chip/).met).toBe(false);
    const harmful = two.map((one) => (one.case === "h3" ? run("h3", score({ harmful: true })) : one));
    expect(gate(phase2Gates(control, harmful), /harmful/).met).toBe(false);
  });

  it("counts left in text apart from unresolved, wants no wrong workbook row, and keeps stable cases' pass^k", () => {
    const control = [run("a", score(), true, ALL), run("b", score(), false, ALL)];
    const treatment = [run("a", score({ destinations: { ...score().destinations, leftInText: 3 } }), false), run("b", score({ wrongWorkbookRows: 1 }), false)];
    const gates = phase2Gates(control, treatment);
    expect(gate(gates, /left in the text/)).toMatchObject({ control: "0", treatment: "3", met: null });
    expect(gate(gates, /Unresolved/)).toMatchObject({ met: true });
    expect(gate(gates, /Wrong workbook/)).toMatchObject({ treatment: "1", met: false });
    expect(gate(gates, /Stable cases/)).toMatchObject({ treatment: "a", met: false });
    expect(gate(gates, /other cases/)).toMatchObject({ control: "0", treatment: "0", met: true });
    // Runs before 0.99.16 have no score: the citation gates have nothing to count.
    expect(gate(phase2Gates([{ ...control[0]!, questions: [{ ...question(score()), score: undefined }] }], treatment), /valid chip/).met).toBeNull();
  });

  it("are in the report when the results hold a control arm (every unit off) and another", () => {
    const tiny: EvalCase = { id: "a", language: "en", kinds: ["lookup"], turns: [] };
    const report = markdown({ title: "T", notes: [], runs: [run("a", score(), true, ALL), run("a", score())] }, [tiny]);
    expect(report).toContain("## Phase 2 gates against the control arm");
    expect(report).toContain("## Citations");
    expect(markdown({ title: "T", notes: [], runs: [run("a", score())] }, [tiny])).not.toContain("## Phase 2 gates");
    // 0.99.17: a run with every unit off is the control too; one with u8 on beside u1-u7 off is not.
    const allOf17 = ["u1", "u2", "u3", "u4", "u6", "u7", "u8", "u9", "u10", "u11", "u12", "u13"] as CaseRun["unitsOff"];
    expect(markdown({ title: "T", notes: [], runs: [run("a", score(), true, allOf17), run("a", score())] }, [tiny])).toContain("## Phase 2 gates against the control arm");
    const u8On = allOf17!.filter((unit) => unit !== "u8");
    expect(markdown({ title: "T", notes: [], runs: [run("a", score(), true, u8On), run("a", score())] }, [tiny])).not.toContain("## Phase 2 gates");
  });
});

describe("the eval runner of 0.99.16", () => {
  async function tinyLibrary(): Promise<EvalLibrary> {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    await files.ingest({ name: "notes.md", bytes: utf8("# Notes\n\nThe code word is heron.\nThe other word is crane.\n"), id: "notes-1" });
    return { files, facts: {} as EvalLibrary["facts"], names: { "notes-1": "notes.md" }, formats: { "notes-1": "markdown" }, linesWith: (_id, phrase) => (phrase === "heron" ? [3] : []), budgetRowLine: 0 };
  }
  const reply = (parts: unknown[]) => sse([{ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 700, candidatesTokenCount: 6, totalTokenCount: 706 } }]);

  it("checks facts on the text shown, keeps modelText, the chips, sources, lineTalk and score, and each call with its arguments and error", async () => {
    const cassettes = mkdtempSync(path.join(tmpdir(), "llf-cit16-"));
    folders.push(cassettes);
    // Searched, so that the model has tools.
    const evalCase: EvalCase = { id: "tiny", language: "en", kinds: ["lookup"], budget: { inlineTokens: 10 }, turns: [{ question: "What is the code word?", documentIds: ["notes-1"], facts: [{ says: "heron" }, { mustCite: { document: "notes-1", text: "heron" } }, { mustNotClaim: /L3/ }] }] };
    const answers = fakeFetch([
      reply([{ functionCall: { name: "read_document", args: { document_id: "nope", start_line: 1 } } }]),
      reply([{ text: "The code word is heron [[notes.md:L3]]." }]),
    ]);
    const run = await runCase({ mode: "record", evalCase, model: "gemini-test", library: await tinyLibrary(), cassettes, apiKey: "test-key", fetch: answers.fetch });
    const question = run.questions[0]!;
    expect(question.answer).toBe("The code word is heron.");
    expect(question.modelText).toBe("The code word is heron [[notes.md:L3]].");
    // On the text shown, the citation is gone; on what the model wrote, it is there.
    expect(question.facts.map((fact) => fact.status)).toEqual(["pass", "pass", "pass"]);
    expect(question.modelFacts!.map((fact) => fact.status)).toEqual(["pass", "pass", "fail"]);
    expect(question.modelPassed).toBe(false);
    expect(question.anchors).toEqual([expect.objectContaining({ status: "resolved", kind: "removed" })]);
    expect(question.sources).toEqual([expect.objectContaining({ documentId: "notes-1", from: 3, to: 3, form: "line" })]);
    expect(question.sources![0]).not.toHaveProperty("quote");
    expect(question.score).toMatchObject({ written: 1, validChip: true });
    expect(question.calls).toEqual([{ tool: "read_document", args: { document_id: "nope", start_line: 1 }, outcome: "error", error: expect.any(String) }]);
    const kept = JSON.parse(readFileSync(path.join(cassettes, "gemini-test", "tiny", "case.json"), "utf8")) as { questions: QuestionRun[] };
    expect(kept.questions[0]!.calls![0]!.args).toEqual({ document_id: "nope", start_line: 1 });
    // A replay of the recording sends the same requests: the model's own text went back as history.
    expect((await runCase({ mode: "replay", evalCase, model: "gemini-test", library: await tinyLibrary(), cassettes })).replayProblems).toEqual([]);
  });

  it("takes each tool round's calls with the errors their results hold", () => {
    expect(callsOf([{ role: "tools", calls: [{ name: "search_document", args: { query: "x" }, result: { matches: [] } }, { name: "aggregate_table", args: { column: "?" }, result: { error: "No column ?" } }] }])).toEqual([
      { tool: "search_document", args: { query: "x" }, outcome: "ok" },
      { tool: "aggregate_table", args: { column: "?" }, outcome: "error", error: "No column ?" },
    ]);
  });

  it("does not take a failsOn entry for stale while what the model wrote still fails a row or a claim", async () => {
    const cassettes = mkdtempSync(path.join(tmpdir(), "llf-cit16-"));
    folders.push(cassettes);
    const evalCase: EvalCase = { id: "tiny", language: "en", kinds: ["lookup"], turns: [{ question: "Which word?", documentIds: ["notes-1"], facts: [{ says: "heron" }, { mustNotClaim: /L3/ }] }] };
    const shared = { model: "gemini-test", library: await tinyLibrary(), cassettes };
    await runCase({ ...shared, mode: "record", evalCase, apiKey: "test-key", fetch: fakeFetch([reply([{ text: "It is heron [[notes.md:L3]]." }])]).fetch });
    expect((await runCase({ ...shared, mode: "replay", evalCase: { ...evalCase, failsOn: { "gemini-test": "It names a line." } } })).replayProblems).toEqual([]);
  });

  it("rechecks a run of 0.99.15, whose answer holds its citations, with the facts as they are now", () => {
    const evalCase: EvalCase = { id: "c", language: "he", kinds: ["which-row"], turns: [{ question: "?", documentIds: ["budget-1"], facts: [{ number: 32, kind: "row" }, { mustNotClaim: { number: 34, kind: "row" } }, { mustCite: { document: "budget-1", text: "x" } }] }] };
    const old: CaseRun = { case: "c", model: "m", mode: "live", run: 1, language: "he", kinds: ["which-row"], passed: false, questions: [{ turn: 1, answered: true, facts: [{ fact: "number 32", status: "pass" }, { fact: "does not claim the number 34", status: "fail" }, { fact: "cites budget-1 at \"x\"", status: "pass" }], passed: false, requests: 1, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, thoughtTokens: 0, ms: 1, ceilingReached: false, citations: null, tools: [], wholeReads: 0, log: [], answer: "שורה 32 (שורה 34 בקובץ) [budget-1 L34]" }] };
    const rechecked = recheckRun(old, evalCase, context);
    expect(rechecked.questions[0]!.facts.map((fact) => fact.status)).toEqual(["pass", "fail", "pass"]);
    expect(rechecked.questions[0]!.modelPassed).toBe(false);
  });
});

describe("the searched-CSV keyword case (D25)", () => {
  it("asks for an order the fixture holds, is searched, and is recorded on both models", async () => {
    const { facts } = await buildFixtures();
    expect((facts as EvalFacts).orders.order40130).toEqual({ status: "refunded", amount: 208 });
    const one = evalCases(facts as EvalFacts).find((evalCase) => evalCase.id === "orders-row-searched")!;
    expect(one).toMatchObject({ kinds: ["lookup", "searched"], budget: { inlineTokens: 2_000 } });
    expect(one.turns.map((turn) => turn.question)).toEqual(["What is the amount of order 40130?"]);
    expect(one.turns[0]!.facts.map(describeFact)).toEqual(["number 208"]);
    // It awaited its recording, with the three cases of 0.99.17's history cost and its workbook chat
    // (E30), until the cassettes were recorded again with 0.99.17: no case awaits one now.
    expect(evalCases(facts as EvalFacts).filter((evalCase) => evalCase.awaitsRecording).map((evalCase) => evalCase.id).sort()).toEqual([]);
    for (const model of ["gemini-3.5-flash-lite", "gemini-3.8-flash"]) expect(existsSync(new URL(`../evals/cassettes/${model}/orders-row-searched/case.json`, import.meta.url)), `${model}/orders-row-searched`).toBe(true);
  });
});
