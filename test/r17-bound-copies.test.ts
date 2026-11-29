// 0.99.17 review G11: boundHistory does not change what it is given, and its reference says what it
// returns as it is: the messages it leaves alone are the ones given, and a rebuilt round shares its
// calls' arguments (not "copies").
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { boundHistory, type ChatMessage, type ToolTurn } from "llm-large-files";

const LOG = "log-1";
const read = (id: string, from: number, to: number): ToolTurn["calls"][number] => ({ id, name: "read_document", args: { document_id: LOG, start_line: from, end_line: to }, result: { document: "app.log", lines: `${from}-${to}`, total_lines: 3000, text: "x".repeat(2_000), next_start_line: to + 1 } });
const turn = (...list: ToolTurn["calls"]): ToolTurn => ({ role: "tools", version: 1, calls: list });
const stored = (): ChatMessage[] => [
  { role: "user", text: "Q1" }, turn(read("a1", 1, 120)), { role: "assistant", text: "A1" },
  { role: "user", text: "Q2" }, turn(read("b1", 200, 300)), { role: "assistant", text: "A2" },
  { role: "user", text: "Q3" }, turn(read("c1", 400, 500)), { role: "assistant", text: "A3" },
  { role: "user", text: "Q4" },
];

describe("boundHistory and what it returns (G11)", () => {
  it("does not change what is given", () => {
    const given = stored();
    const before = structuredClone(given);
    const sent = boundHistory(given, { fullQuestions: 1 });
    expect((sent[1] as ToolTurn).calls[0]!.result.dropped).toBe(true);
    expect(given).toEqual(before);
  });
  it("returns the messages it leaves alone as they were given", () => {
    const given = stored();
    const sent = boundHistory(given, { fullQuestions: 1 });
    expect(sent[0]).toBe(given[0]);
    expect(boundHistory(given, {})[0]).toBe(given[0]);
  });
  it("the reference does not promise copies", () => {
    const reference = readFileSync(new URL("../docs/reference/ask.md", import.meta.url), "utf8");
    const section = reference.slice(reference.indexOf("declare function boundHistory"), reference.indexOf("### pruneToolTurns"));
    expect(section).not.toMatch(/returns copies/);
    expect(section).toMatch(/does not change what it\s+is given/);
  });
});
