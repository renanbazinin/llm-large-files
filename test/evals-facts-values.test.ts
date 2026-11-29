// F53 (0.99.16 review): withoutCitations takes out the numbers of citations and of the rows a text
// names, but not an answer's value that follows one: after "Row N - ", "שורה N, ", "line N, ", on
// the next line, or a bracketed year. A plural ("rows", "שורות", "lines") still takes its list.
import { describe, expect, it } from "vitest";
import { checkFact, numbersIn, rowsNamed, withoutCitations, type FactContext } from "../evals/lib/facts.js";

const ctx: FactContext = { evidence: [], names: {}, formats: {}, linesWith: () => [] };
const status = (fact: Parameters<typeof checkFact>[0], text: string) => checkFact(fact, text, ctx).status;

describe("F53: withoutCitations keeps answer values after a row or line reference", () => {
  it("a value after 'Row N - '", () => expect(status({ number: 250 }, "Row 32 - 250 (thousands)")).toBe("pass"));
  it("a value after 'שורה N, '", () => expect(status({ number: 250 }, 'שורה 32, 250 אלפי ש"ח')).toBe("pass"));
  it("a value on the next line after 'Row N'", () => expect(status({ number: 4500 }, "Found in Row 6\n- 4,500 ₪")).toBe("pass"));
  it("a value after 'line N, ' (decision 6: a value after a citation is not lost)", () => expect(status({ number: 15 }, "See line 12, 15 errors")).toBe("pass"));
  it("a bracketed year", () => expect(status({ number: 2026 }, "Budget [2026]")).toBe("pass"));
  it("withoutCitations output", () => {
    expect(withoutCitations("Found in Row 6\n- 4,500 ₪")).toContain("4,500");
  });

  it("a plural list does not cross a line, nor take a number with thousands", () => {
    const values = (text: string) => numbersIn(withoutCitations(text));
    expect(values("rows 5 and 7\n- 4,500")).toEqual([4500]);
    expect(values("שורות 5, 7 ו-9, 4,500 ₪")).toEqual([4500]);
    expect(values("lines 10-11\n- 4,500")).toEqual([4500]);
    expect(values("(L12)\n- 4,500")).toEqual([4500]);
    expect(values("(L12, L15), 4,500")).toEqual([4500]);
    expect(values("line 12 - 1,500 errors")).toEqual([1500]);
  });

  it("still takes out the citation and row forms of D28", () => {
    expect(withoutCitations("5 rows [6], [6, 7], ⟦7⟧, (file L8, L9), lines 10-11, line 12-14, Row 12, row 5-7, שורות 13 ו-14, rows 53, 106 and 159").match(/\d+/g)).toEqual(["5"]);
    expect(status({ number: 6 }, "There are 5 East rows (Row 6).")).toBe("fail");
    expect(status({ number: 6 }, "There are 5 East rows [6].")).toBe("fail");
  });

  it("the rows fact still reads a list after a singular row", () => {
    expect(rowsNamed("שורה 55, 108, 161")).toEqual([55, 108, 161]);
  });
});
