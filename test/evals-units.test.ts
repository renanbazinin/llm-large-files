// The evals' prompt units (0.99.16, decision 82): `--units-off` (EVAL_UNITS_OFF) turns units off for
// a run and is written into its results; a replay uses the units each cassette was recorded with,
// which for every cassette recorded before 0.99.16 is every unit off (the bytes of 0.99.15); record
// and live turn none off unless told.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore } from "llm-large-files";
import { fakeFetch, sse, utf8 } from "llm-large-files/testing";
import type { EvalCase } from "../evals/cases.js";
import type { EvalLibrary } from "../evals/fixtures.js";
import { markdown } from "../evals/lib/report.js";
import { cassetteUnits, recordedUnits, runCase, type CaseRun } from "../evals/lib/runner.js";
import { ALL_UNITS_OFF, ALL_UNITS_ON, UNIT_NAMES, UNITS_0_99_16, unitsOff } from "../src/units.js";

const folders: string[] = [];
afterEach(() => {
  for (const made of folders.splice(0)) rmSync(made, { recursive: true, force: true });
});

async function tinyRun() {
  const cassettes = mkdtempSync(path.join(tmpdir(), "llf-units-"));
  folders.push(cassettes);
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  await files.ingest({ name: "notes.md", bytes: utf8("# Notes\n\nThe code word is heron.\n"), id: "notes-1" });
  const library: EvalLibrary = { files, facts: {} as EvalLibrary["facts"], names: { "notes-1": "notes.md" }, formats: { "notes-1": "markdown" }, linesWith: () => [], budgetRowLine: 0 };
  const tiny: EvalCase = { id: "tiny", language: "en", kinds: ["lookup"], turns: [{ question: "What is the code word?", documentIds: ["notes-1"], facts: [{ says: "heron" }] }] };
  const answer = () => fakeFetch([sse([{ candidates: [{ content: { role: "model", parts: [{ text: "The code word is heron." }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 700, candidatesTokenCount: 6, totalTokenCount: 706 } }])]);
  const caseFile = () => JSON.parse(readFileSync(path.join(cassettes, "gemini-test", "tiny", "case.json"), "utf8")) as { unitsOff?: string[]; unitsOn?: string[] };
  return { shared: { model: "gemini-test", library, cassettes, evalCase: tiny }, answer, caseFile };
}

describe("the evals' prompt units", () => {
  it("replay a cassette recorded before 0.99.16 with every unit off, and one recorded since with its own", () => {
    expect(recordedUnits(undefined)).toBe(ALL_UNITS_OFF);
    expect(recordedUnits({})).toBe(ALL_UNITS_OFF);
    // A cassette of 0.99.16 names only `unitsOff`, of its own units: those of 0.99.17 count as off.
    expect(recordedUnits({ unitsOff: [] })).toEqual(UNITS_0_99_16);
    expect(recordedUnits({ unitsOff: ["u2", "u6"] })).toEqual({ ...UNITS_0_99_16, u2: false, u6: false });
    // Since 0.99.17 a recording also names the units it had on (`unitsOn`): a unit it does not name is off.
    expect(recordedUnits({ unitsOff: [], unitsOn: [...UNIT_NAMES] })).toEqual(ALL_UNITS_ON);
    expect(recordedUnits({ unitsOff: ["u9"], unitsOn: UNIT_NAMES.filter((name) => name !== "u9") })).toEqual({ ...ALL_UNITS_ON, u9: false });
    expect(recordedUnits({ unitsOff: [], unitsOn: ["u1", "u3"] })).toEqual({ ...ALL_UNITS_OFF, u1: true, u3: true });
    // Every cassette in evals/cassettes is of 0.99.15: none says its units.
    const cassettes = fileURLToPath(new URL("../evals/cassettes", import.meta.url));
    for (const model of readdirSync(cassettes, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
      for (const one of readdirSync(path.join(cassettes, model.name))) expect(cassetteUnits(path.join(cassettes, model.name, one)), `${model.name}/${one}`).toBe(ALL_UNITS_OFF);
    }
  });

  it("record with every unit on unless told, write the units into case.json and the run, and replay with them", async () => {
    const { shared, answer, caseFile } = await tinyRun();
    const recorded = await runCase({ ...shared, mode: "record", apiKey: "test-key", fetch: answer().fetch });
    expect(recorded.unitsOff).toEqual([]);
    expect(caseFile().unitsOff).toEqual([]);
    expect(caseFile().unitsOn).toEqual([...UNIT_NAMES]);
    const replayed = await runCase({ ...shared, mode: "replay" });
    expect(replayed.replayProblems).toEqual([]);
    expect(replayed.unitsOff).toEqual([]);

    const off = await runCase({ ...shared, mode: "record", apiKey: "test-key", fetch: answer().fetch, units: unitsOff("u6,u2") });
    expect(off.unitsOff).toEqual(["u2", "u6"]);
    expect(caseFile().unitsOff).toEqual(["u2", "u6"]);
    expect(caseFile().unitsOn).toEqual(UNIT_NAMES.filter((name) => name !== "u2" && name !== "u6"));
    expect((await runCase({ ...shared, mode: "replay" })).unitsOff).toEqual(["u2", "u6"]);
    // --units-off given to a replay wins over the cassette's.
    expect((await runCase({ ...shared, mode: "replay", units: ALL_UNITS_OFF })).unitsOff).toEqual(["u1", "u2", "u3", "u4", "u6", "u7", "u8", "u9", "u10", "u11", "u12", "u13"]);
    expect((await runCase({ ...shared, mode: "replay", units: unitsOff("u8,u13") })).unitsOff).toEqual(["u8", "u13"]);
    // A live run turns none off unless told.
    expect((await runCase({ ...shared, mode: "live", apiKey: "test-key", fetch: answer().fetch })).unitsOff).toEqual([]);
  });

  it("say in the report which units were off, when any was", () => {
    const run = (unitsOff?: CaseRun["unitsOff"]): CaseRun => ({ case: "tiny", model: "m", mode: "live", run: 1, language: "en", kinds: ["lookup"], questions: [], passed: true, ...(unitsOff ? { unitsOff } : {}) });
    const tiny: EvalCase = { id: "tiny", language: "en", kinds: ["lookup"], turns: [] };
    expect(markdown({ title: "T", notes: [], runs: [run(), run([])] }, [tiny])).not.toContain("Prompt units off");
    expect(markdown({ title: "T", notes: [], runs: [run([]), run(["u2", "u6"]), run(["u2", "u6"])] }, [tiny])).toContain("Prompt units off: none (1 run); u2, u6 (2 runs).");
  });
});
