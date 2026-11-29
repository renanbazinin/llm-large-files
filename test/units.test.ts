// The switches of 0.99.16's prompt units (src/units.ts, decision 82): an internal option keyed by a
// registered symbol, every unit on by default, u2 never on without u1, passed by hand to every place
// that builds what the model is sent. With every unit off a question sends the bytes of 0.99.15,
// kept in fixtures/units-off-0.99.15.json (recorded at the foundation commit, where no unit read its
// switch).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as entry from "llm-large-files";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskOptions, type ChatMessage, type GenerateText, type LargeFiles, type PrepareOptions, type ToolOptions } from "llm-large-files";
import { calls, fakeModel, says } from "llm-large-files/testing";
import { ALL_UNITS_OFF, ALL_UNITS_ON, offUnits, resolveUnits, rewritesWorkbookRows, UNIT_NAMES, UNIT_NAMES_0_99_16, UNITS, UNITS_0_99_16, unitsOf, unitsOff, withUnits, type Units } from "../src/units.js";
import { workbook } from "./xlsx-fixtures.js";

describe("the units option", () => {
  it("is keyed by the registered symbol llm-large-files.units", () => {
    expect(UNITS).toBe(Symbol.for("llm-large-files.units"));
    expect(UNIT_NAMES).toEqual(["u1", "u2", "u3", "u4", "u6", "u7", "u8", "u9", "u10", "u11", "u12", "u13"]);
  });

  it("turns every unit on when it is not given, and keeps the units it does not name on", () => {
    expect(resolveUnits(undefined)).toEqual({ u1: true, u2: true, u3: true, u4: true, u6: true, u7: true, u8: true, u9: true, u10: true, u11: true, u12: true, u13: true });
    expect(unitsOf(undefined)).toBe(ALL_UNITS_ON);
    expect(unitsOf({})).toBe(ALL_UNITS_ON);
    expect(resolveUnits({ u6: false, u7: false })).toEqual({ u1: true, u2: true, u3: true, u4: true, u6: false, u7: false, u8: true, u9: true, u10: true, u11: true, u12: true, u13: true });
    expect(unitsOf({ [UNITS]: { u3: false } })).toEqual({ ...ALL_UNITS_ON, u3: false });
    expect(Object.isFrozen(resolveUnits({ u4: false }))).toBe(true);
  });

  it("refuses u2 on with u1 off, an unknown unit and a value that is not true or false, with a TypeError", () => {
    expect(() => resolveUnits({ u1: false })).toThrow(TypeError);
    expect(() => resolveUnits({ u1: false })).toThrow(/u2 \(workbook presentation\) on with u1 \(the citation request\) off/);
    expect(() => resolveUnits({ u1: false, u2: true })).toThrow(TypeError);
    expect(resolveUnits({ u1: false, u2: false })).toEqual({ ...ALL_UNITS_ON, u1: false, u2: false });
    expect(resolveUnits({ u2: false })).toEqual({ ...ALL_UNITS_ON, u2: false });
    expect(() => resolveUnits({ u5: false })).toThrow(/"u5", which is not a unit/);
    expect(() => resolveUnits({ u1: "no" })).toThrow(/u1 must be true or false/);
    for (const bad of [null, "all", ["u1"], 1]) expect(() => resolveUnits(bad)).toThrow(TypeError);
  });

  it("reads the evals' --units-off lists", () => {
    expect(unitsOff("all")).toBe(ALL_UNITS_OFF);
    expect(unitsOff("")).toEqual(ALL_UNITS_ON);
    expect(unitsOff("none")).toEqual(ALL_UNITS_ON);
    expect(unitsOff("u2, U6")).toEqual({ ...ALL_UNITS_ON, u2: false, u6: false });
    expect(unitsOff(["u1", "u2"])).toEqual({ ...ALL_UNITS_ON, u1: false, u2: false });
    expect(() => unitsOff("u1")).toThrow(/u2 never goes without u1/);
    expect(() => unitsOff("u5")).toThrow(/"u5", which is not a unit/);
    expect(offUnits(unitsOff("u6,u2"))).toEqual(["u2", "u6"]);
    expect(offUnits(ALL_UNITS_ON)).toEqual([]);
  });

  it("has the units of 0.99.17 (decision 118), every one on by default; the 0.99.16 build is u1-u7 on and u8-u13 off", () => {
    const added = ["u8", "u9", "u10", "u11", "u12", "u13"] as const;
    for (const name of added) {
      expect(ALL_UNITS_ON[name], name).toBe(true);
      expect(ALL_UNITS_OFF[name], name).toBe(false);
      expect(resolveUnits({ [name]: false })).toEqual({ ...ALL_UNITS_ON, [name]: false });
    }
    expect(UNITS_0_99_16).toEqual({ u1: true, u2: true, u3: true, u4: true, u6: true, u7: true, u8: false, u9: false, u10: false, u11: false, u12: false, u13: false });
    expect(Object.isFrozen(UNITS_0_99_16)).toBe(true);
    expect(UNIT_NAMES_0_99_16).toEqual(["u1", "u2", "u3", "u4", "u6", "u7"]);
    expect(unitsOff("u8,U13, u10")).toEqual({ ...ALL_UNITS_ON, u8: false, u10: false, u13: false });
    expect(unitsOff(added)).toEqual(UNITS_0_99_16);
    // In the order of the units, not of the characters: u8 before u10.
    expect(offUnits(unitsOff("u13,u10,u8"))).toEqual(["u8", "u10", "u13"]);
    expect(offUnits(ALL_UNITS_OFF)).toEqual([...UNIT_NAMES]);
    expect(() => unitsOff("u14")).toThrow(/"u14", which is not a unit/);
    expect(() => resolveUnits({ u5: false })).toThrow(/The units are u1, u2, u3, u4, u6, u7, u8, u9, u10, u11, u12, u13\./);
  });

  it("lets u12 be on with u1 off: its workbook branch follows u1 and does nothing then, the rest of u12 runs (no TypeError, unlike u2)", () => {
    const u1Off = resolveUnits({ u1: false, u2: false });
    expect(u1Off.u12).toBe(true);
    expect(rewritesWorkbookRows(u1Off)).toBe(false);
    expect(resolveUnits({ u1: false, u2: false, u12: true }).u12).toBe(true);
    expect(unitsOff("u1,u2").u12).toBe(true);
    expect(rewritesWorkbookRows(ALL_UNITS_ON)).toBe(true);
    expect(rewritesWorkbookRows({ ...ALL_UNITS_ON, u12: false })).toBe(false);
    expect(rewritesWorkbookRows(ALL_UNITS_OFF)).toBe(false);
    expect(rewritesWorkbookRows(UNITS_0_99_16)).toBe(false);
  });

  it("is in no public type and no entry point: options keep it under a symbol, which JSON and Object.keys leave out", () => {
    expect(Object.keys(entry).filter((name) => /unit/i.test(name))).toEqual([]);
    const options = withUnits({ owner: "u" }, ALL_UNITS_OFF);
    expect(Object.keys(options)).toEqual(["owner"]);
    expect(JSON.stringify(options)).toBe('{"owner":"u"}');
    expect(options[UNITS]).toBe(ALL_UNITS_OFF);
    // A spread copy keeps it, as askStream and the question registry copy the options.
    expect(unitsOf({ ...options })).toEqual(ALL_UNITS_OFF);
    // Typed only through the symbol: no key of AskOptions, PrepareOptions or ToolOptions names it.
    type Keys = keyof AskOptions | keyof PrepareOptions | keyof ToolOptions;
    const named: Extract<Keys, symbol> extends never ? true : false = true;
    expect(named).toBe(true);
  });
});

/** A log too large to send whole, a workbook sent whole, and a contract small enough to read whole. */
async function library(): Promise<{ files: LargeFiles; log: string; sheet: string; contract: string }> {
  const files = createLargeFiles({ store: new MemoryDocumentStore(), requireOwner: false, budget: { inlineTokens: 3_000, mapChunkTokens: 2_000 } });
  const logLines = Array.from({ length: 4_000 }, (_, index) => `2026-03-01T10:${String(index % 60).padStart(2, "0")}:00Z ${index % 97 === 0 ? "ERROR" : "INFO"} job ${index} finished in ${index % 13} s`);
  const log = await files.ingest({ id: "log-1", name: "app.log", bytes: new TextEncoder().encode(logLines.join("\n")) });
  const cell = (row: number, ...values: Array<string | number>) => `<row r="${row}">${values.map((value, at) => `<c r="${String.fromCharCode(65 + at)}${row}"${typeof value === "string" ? ' t="inlineStr"><is><t>' + value + "</t></is></c>" : `><v>${value}</v></c>`}`).join("")}</row>`;
  const sheet = await files.ingest({ id: "sheet-1", name: "budget.xlsx", bytes: await workbook(cell(1, "Department", "Amount") + cell(2, "Sales", 120) + cell(3, "Support", 80) + cell(4, "Research", 250)) });
  const clauses = Array.from({ length: 900 }, (_, index) => `${index + 1}. The tenant pays a late fee of ${index % 9 + 1}% for clause ${index + 1}.`);
  const contract = await files.ingest({ id: "contract-1", name: "contract.txt", bytes: new TextEncoder().encode(`# Lease\n\n${clauses.join("\n")}`) });
  return { files, log: log.id, sheet: sheet.id, contract: contract.id };
}

/** Every request a question sends, and every part a whole read sends, as JSON. */
async function bytesOf(units: Units | undefined): Promise<{ requests: string; parts: string[]; prepare: unknown[]; tools: unknown[] }> {
  const { files, log, sheet, contract } = await library();
  const prepare: unknown[] = [];
  const tools: unknown[] = [];
  // The options the library is given, to see the units reach it.
  const watched: LargeFiles = {
    ...files,
    prepare: (ids, base, options) => {
      prepare.push(options?.[UNITS as never]);
      return files.prepare(ids, base, options);
    },
    tools: (documents, options) => {
      tools.push(options?.[UNITS as never]);
      return files.tools(documents, options);
    },
  };
  const parts: string[] = [];
  const generateText: GenerateText = async ({ system, prompt }) => {
    parts.push(JSON.stringify({ system, prompt }));
    return system.includes("complete answer") ? "Late fees run from 1% to 9% (L3)." : "Clause 1 sets 1% (L3).";
  };
  const model = fakeModel([
    calls([
      { name: "search_document", args: { document_id: log, query: "ERROR", mode: "exact", max_results: 3 } },
      { name: "search_document", args: { document_id: log, query: "job finished", mode: "keywords", max_results: 2 } },
      { name: "read_document", args: { document_id: log, start_line: 90, end_line: 99 } },
      { name: "get_document_overview", args: { document_id: log } },
      { name: "aggregate_table", args: { document_id: sheet, metrics: ["sum:Amount"] } },
    ]),
    calls([{ name: "analyze_whole_document", args: { document_id: contract, task: "List the late fees." } }]),
    says("The errors are every 97th line (app.log L1); the total is 450 (budget.xlsx L2)."),
  ], { generateText });
  // A chat with a stored tool round from an earlier question: it goes back through laterResult.
  const stored: ChatMessage[] = [
    { role: "user", text: "What is on line 5?" },
    { role: "tools", version: 1, calls: [{ id: "c0", name: "read_document", args: { document_id: log, start_line: 5, end_line: 6 }, result: { document: "app.log", lines: "5-6", total_lines: 4000, text: "5| a\n6| b", next_start_line: 7, tool_turns_left: 3 } }] },
    { role: "assistant", text: "Line 5 says a (app.log L5)." },
    { role: "user", text: "Which errors, what total, and what late fees?" },
  ];
  await askWithFiles({ files: watched, model, documentIds: [log, sheet, contract], messages: stored, ...(units ? { [UNITS]: units } : {}) } as AskOptions);
  return { requests: JSON.stringify(model.requests), parts, prepare, tools };
}

/**
 * The bytes the same question sent at the foundation commit of 0.99.16, where no unit changed a
 * byte, so those of 0.99.15: every request and every part of the whole read.
 */
const OF_09915 = JSON.parse(readFileSync(new URL("./fixtures/units-off-0.99.15.json", import.meta.url), "utf8")) as { requests: unknown[]; parts: unknown[] };

describe("a question with every unit off", () => {
  it("sends the bytes of 0.99.15; with the units on (the default) it sends others: the workbook goes without \"N|\" (u2), the later parts' notes lose a line of another part (u4)", { timeout: 30_000 }, async () => {
    const on = await bytesOf(ALL_UNITS_ON);
    const withoutU4 = await bytesOf({ ...ALL_UNITS_ON, u4: false });
    const off = await bytesOf(ALL_UNITS_OFF);
    const given = await bytesOf(undefined);
    // u4: the later parts' "(L3)" is not in their part, and is taken out before the answer of the
    // read (test/whole-read-notes.test.ts has its own pairs).
    expect(on.parts).not.toEqual(withoutU4.parts);
    expect(given.parts).toEqual(on.parts);
    // The question did what it is meant to: tools, a whole read, a stored round.
    expect(on.parts.length).toBeGreaterThan(2);
    expect(on.requests).toContain("analyze_whole_document");
    expect(on.requests).toContain('"text":"5| a\\n6| b"');
    expect(JSON.parse(off.requests)).toEqual(OF_09915.requests);
    expect(off.requests).toBe(JSON.stringify(OF_09915.requests));
    expect(off.parts.map((part) => JSON.parse(part))).toEqual(OF_09915.parts);
    expect(on.requests).not.toBe(off.requests);
    // u2 (0.99.16): the workbook sent whole has its rows without "N|"; with every unit off, as in 0.99.15.
    expect(off.requests).toContain("1| ## Sheet 1: Data");
    expect(on.requests).not.toContain("1| ## Sheet 1: Data");
    expect(on.requests).toContain("\\n## Sheet 1: Data\\n");
    expect(given.requests).toBe(on.requests);
    // The units reach the library's prepare and tools as the symbol option: every unit on when not given.
    expect(off.prepare).toEqual([ALL_UNITS_OFF]);
    expect(off.tools).toEqual([ALL_UNITS_OFF]);
    expect(given.prepare).toEqual([ALL_UNITS_ON]);
  });

  it("u1 is the citation request (0.99.16): with u1 and u2 off, its strings are those of 0.99.15", async () => {
    const u1Off = await bytesOf({ ...ALL_UNITS_ON, u1: false, u2: false });
    const on = await bytesOf(ALL_UNITS_ON);
    expect(on.requests).toContain("Cite the rows in your answer by sheet and Row number, like (budget.xlsx, Data, Row 2, Row 3, Row 4).");
    expect(on.requests).toContain("Cite line numbers like (app.log L1203), and a spreadsheet row by the Row number shown, like (sales.xlsx, Sales, Row 8).");
    expect(on.requests).toContain("Each group lists where its first rows are, to cite.");
    expect(u1Off.requests).not.toContain("sales.xlsx");
    expect(u1Off.requests).toContain("Each group lists the lines of its first rows, to cite.");
  });

  it("u8-u13 (0.99.17) change no byte at the foundation: with them off a question sends what it sends with them on, with u1-u7 on or off", { timeout: 30_000 }, async () => {
    const on = await bytesOf(ALL_UNITS_ON);
    const build16 = await bytesOf(UNITS_0_99_16);
    expect(build16.requests).toBe(on.requests);
    expect(build16.parts).toEqual(on.parts);
    expect(build16.prepare).toEqual([UNITS_0_99_16]);
    const onlyNew = await bytesOf(resolveUnits({ u1: false, u2: false, u3: false, u4: false, u6: false, u7: false }));
    expect(onlyNew.requests).toBe(JSON.stringify(OF_09915.requests));
    expect(onlyNew.parts.map((part) => JSON.parse(part))).toEqual(OF_09915.parts);
  });

  it("refuses u2 on with u1 off before any request", async () => {
    const { files, log } = await library();
    const model = fakeModel([says("x")]);
    await expect(askWithFiles({ files, model, documentIds: [log], messages: [{ role: "user", text: "?" }], [UNITS]: { u1: false } } as AskOptions)).rejects.toThrow(TypeError);
    expect(model.requests).toHaveLength(0);
    await expect(files.prepare([log], { tokens: 0, bytes: 0 }, { [UNITS]: { u1: false } } as PrepareOptions)).rejects.toThrow(TypeError);
    const meta = (await files.getMeta(log))!;
    expect(() => files.tools([meta], { [UNITS]: { u14: true } } as ToolOptions)).toThrow(TypeError);
  });
});
