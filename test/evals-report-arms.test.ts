// F51 (0.99.16 review): one results file holds the arms of an A/B (control with every unit off, the
// treatment with every unit on, leave-one-out arms, forced-closing runs). The report keeps each arm
// apart: Totals, Gates, the per-case tables, the citations and the facts lost; the phase-2 table
// compares each other arm with the control of its own forced-closing setting.
import { describe, expect, it } from "vitest";
import type { EvalCase } from "../evals/cases.js";
import { lostFacts } from "../evals/lib/gate.js";
import { markdown, summarize } from "../evals/lib/report.js";
import type { CaseRun, QuestionRun } from "../evals/lib/runner.js";
import type { CitationScore } from "../evals/lib/score.js";

const score = (more: Partial<CitationScore> = {}): CitationScore => ({ written: 1, destinations: { right: 0, wrong: 0, resolved: 1, ambiguous: 0, unresolved: 0, leftInText: 0, removedButNeeded: 0, converted: 0 }, validChip: true, harmful: false, wrongWorkbookRows: 0, coverage: { sentences: 1, withChip: 1 }, ...more });
const question = (scored: CitationScore, passed: boolean): QuestionRun => ({ turn: 1, answered: true, facts: passed ? [{ fact: "says 5", status: "pass" }] : [{ fact: "says 5", status: "fail" }], passed, requests: 1, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, thoughtTokens: 0, ms: 1, ceilingReached: false, citations: null, tools: [], wholeReads: 0, log: [], score: scored });
const ALL = ["u1", "u2", "u3", "u4", "u6", "u7"] as CaseRun["unitsOff"];
const run = (n: number, passed: boolean, arm: CaseRun["unitsOff"], scored = score(), more: Partial<CaseRun> = {}): CaseRun => ({ case: "a", model: "m", mode: "live", run: n, language: "en", kinds: ["lookup"], questions: [question(scored, passed)], passed, unitsOff: arm, ...more });
const tiny: EvalCase = { id: "a", language: "en", kinds: ["lookup"], turns: [] };

describe("F51: arms of one results file", () => {
  // Control (every unit off) 2 of 3, then treatment (every unit on) 3 of 3 appended to the same file.
  const control = [run(1, true, ALL), run(2, true, ALL), run(3, false, ALL)];
  const treatment = [run(4, true, []), run(5, true, []), run(6, true, [])];

  it("Totals and per-case rows report the treatment alone, not pooled with the control", () => {
    const report = markdown({ title: "T", notes: [], runs: [...control, ...treatment] }, [tiny]);
    const totals = report.split("\n").find((line) => line.startsWith("| m |"))!;
    // The phase-2 table separates the arms: control 2 passes, treatment 3 ...
    expect(report).toMatch(/Passes of the other cases, summed \| 2 \| 3 \|/);
    // ... and so do Totals: the treatment alone has 3 runs, 1 of 1 case passed in every run.
    expect(totals).toMatch(/^\| m \| 3 \| 1 of 1 \|/);
    expect(report).toContain("| m (units off: all) | 3 | 0 of 1 |");
    expect(report).toContain("## m (units off: all)");
    expect(report).toMatch(/\| a \| en \| lookup \| 2 of 3 ✗ \|/);
    expect(report).toMatch(/\| a \| en \| lookup \| 3 of 3 \|/);
    expect(report).not.toMatch(/of 6/);
  });

  it("phase-2 'treatment' is the all-on arm alone, and each other arm is compared apart", () => {
    const leaveOneOut = [run(7, true, ["u3"], score({ validChip: false })), run(8, true, ["u3"]), run(9, true, ["u3"])];
    const report = markdown({ title: "T", notes: [], runs: [...control, ...treatment, ...leaveOneOut] }, [tiny]);
    const chips = report.split("\n").filter((line) => line.includes("Answers with a valid chip"));
    expect(chips[0]).toMatch(/^\| m \| .*\| 3 of 3 \| 3 of 3 \|/);
    expect(chips[1]).toMatch(/^\| m \(units off: u3\) \| .*\| 3 of 3 \| 2 of 3 \|/);
    expect(chips).toHaveLength(2);
  });

  it("forced-closing runs are compared with the control of the same setting", () => {
    const closing = [run(10, true, ALL, score(), { closeAfter: 1 }), run(11, true, [], score({ validChip: false }), { closeAfter: 1 })];
    const report = markdown({ title: "T", notes: [], runs: [...control, ...treatment, ...closing] }, [tiny]);
    const chips = report.split("\n").filter((line) => line.includes("Answers with a valid chip"));
    expect(chips).toEqual([expect.stringMatching(/^\| m \| .*\| 3 of 3 \| 3 of 3 \|/), expect.stringMatching(/^\| m \(close after 1\) \| .*\| 1 of 1 \| 0 of 1 \|/)]);
  });

  it("summarize keeps arms apart; a file with one arm reads as before", () => {
    expect(summarize([...control, ...treatment]).map((one) => `${one.passes} of ${one.runs}`)).toEqual(["2 of 3", "3 of 3"]);
    const single = markdown({ title: "T", notes: [], runs: control }, [tiny]);
    expect(single).toContain("| m | 3 | 0 of 1 |");
    expect(single).not.toContain("(units off: all)");
  });

  it("facts lost are counted per arm, and the report shows each under its arm", () => {
    const baseline: CaseRun[] = [{ ...run(1, true, undefined), unitsOff: undefined }];
    const lost = lostFacts(baseline, [...control, ...treatment]);
    expect(lost).toEqual([{ model: "m", case: "a", question: 1, fact: "says 5", runs: 1, of: 3, arm: "units off: all" }]);
    const report = markdown({ title: "T", notes: [], runs: [...control, ...treatment] }, [tiny], lost);
    const row = report.split("\n").find((line) => line.startsWith("| Facts lost against the baseline"))!;
    // Lost in 1 of 3 runs: counted, not confirmed, so no longer marked as a gate missed (0.99.17).
    expect(row).toBe("| Facts lost against the baseline | none confirmed | 1 (0 confirmed) | 0 |");
    expect(report).toContain("- **m (units off: all)/a**, question 1: says 5, in 1 of 3 runs. Not confirmed: lost in some runs, not all.");
  });
});
