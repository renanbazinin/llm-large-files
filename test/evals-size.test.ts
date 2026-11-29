// The offline size replay (0.99.16, `npm run eval:size`, decision 87) and the hybrid bodies: the
// recorded model turns answered in order whatever the request hash, each request measured, per
// model a total within +3% of 0.99.15's, and recorded calls that now return an error listed.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore } from "llm-large-files";
import { fakeFetch, sse, utf8 } from "llm-large-files/testing";
import type { EvalCase } from "../evals/cases.js";
import type { EvalLibrary } from "../evals/fixtures.js";
import { lenientFetch } from "../evals/lib/record.js";
import { runCase } from "../evals/lib/runner.js";
import { compareArms, hybridArms, hybridReport, sizeMarkdown, sizeOf, sizeProblems, type ArmRun } from "../evals/lib/size.js";
import { ALL_UNITS_OFF, ALL_UNITS_ON } from "../src/units.js";

const folders: string[] = [];
afterEach(() => {
  for (const made of folders.splice(0)) rmSync(made, { recursive: true, force: true });
});

async function recorded() {
  const cassettes = mkdtempSync(path.join(tmpdir(), "llf-size-"));
  folders.push(cassettes);
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  await files.ingest({ name: "notes.md", bytes: utf8("# Notes\n\nThe code word is heron.\n"), id: "notes-1" });
  const library: EvalLibrary = { files, facts: {} as EvalLibrary["facts"], names: { "notes-1": "notes.md" }, formats: { "notes-1": "markdown" }, linesWith: () => [], budgetRowLine: 0 };
  const reply = (parts: unknown[]) => sse([{ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 700, candidatesTokenCount: 6, totalTokenCount: 706 } }]);
  const evalCase: EvalCase = { id: "tiny", language: "en", kinds: ["lookup"], budget: { inlineTokens: 10 }, turns: [{ question: "What is the code word?", documentIds: ["notes-1"], facts: [{ says: "heron" }] }] };
  const answers = fakeFetch([reply([{ functionCall: { name: "search_document", args: { document_id: "notes-1", query: "code word" } } }]), reply([{ text: "It is heron (notes.md L3)." }])]);
  await runCase({ mode: "record", evalCase, model: "gemini-test", library, cassettes, apiKey: "test-key", fetch: answers.fetch });
  return { cassettes, library, evalCase, folder: path.join(cassettes, "gemini-test", "tiny") };
}

describe("the lenient replay", () => {
  it("answers each request with the recording of its hash, else the next one not used, and counts the changed ones", async () => {
    const { cassettes, library, evalCase, folder } = await recorded();
    const bodies: string[] = [];
    // Another question: every request differs, and the recorded turns still come back in order.
    const changed: EvalCase = { ...evalCase, turns: [{ ...evalCase.turns[0]!, question: "Which word is the code word?" }] };
    const run = await runCase({ mode: "replay", lenient: true, evalCase: changed, model: "gemini-test", library, cassettes, onRequest: ({ hash }) => bodies.push(hash) });
    expect(run.replayProblems).toBeUndefined();
    expect(run.questions[0]!.answer).toBe("It is heron.");
    expect(run.questions[0]!.calls).toEqual([expect.objectContaining({ tool: "search_document", outcome: "ok" })]);
    expect(bodies).toHaveLength(2);
    // A strict replay of the same misses.
    expect((await runCase({ mode: "replay", evalCase: changed, model: "gemini-test", library, cassettes })).replayProblems![0]).toMatch(/^prompt changed/);

    const fetch = lenientFetch(folder);
    const request = (text: string) => fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-test:streamGenerateContent?alt=sse", { method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text }] }] }) });
    await request("a");
    await request("b");
    expect(fetch.changed()).toBe(2);
    expect(fetch.unused()).toEqual([]);
    await expect(request("c")).rejects.toThrow(/no request left/);
    expect(fetch.misses).toHaveLength(1);
  });
});

describe("the size report", () => {
  const sized = (tokens: number, hash = `h${tokens}`) => ({ hash, bytes: tokens * 4, tokens });
  const arm = (model: string, id: string, tokens: number[], more: Partial<ArmRun> = {}): ArmRun => ({ model, case: id, requests: tokens.map((value) => sized(value)), calls: [], errors: [], recorded: tokens.map((value) => `h${value}`), ...more });

  it("compares per model, lists the cases over the limit and the recorded calls that now fail, and fails a model over +3%", () => {
    const control = [arm("lite", "a", [1000, 1000]), arm("lite", "b", [500]), arm("flash", "a", [1000]), arm("flash", "b", [1000], { calls: [{ tool: "read_document", args: { start_line: 34 }, outcome: "ok" }] })];
    const treatment = [
      arm("lite", "a", [990, 1000], { recorded: [] }), arm("lite", "b", [540], { recorded: [] }),
      arm("flash", "a", [1100], { recorded: [] }), arm("flash", "b", [1000], { recorded: [], calls: [{ tool: "read_document", args: { start_line: 34 }, outcome: "error", error: "Line 34 is past the end." }] }),
    ];
    const report = compareArms(control, treatment, { control: ["u1", "u2", "u3", "u4", "u6", "u7"], treatment: [] });
    expect(report.models.map(({ model, control: before, treatment: after, met }) => ({ model, before, after, met }))).toEqual([
      { model: "flash", before: 2000, after: 2100, met: false },
      { model: "lite", before: 2500, after: 2530, met: true },
    ]);
    expect(report.models[1]!.over.map((one) => one.case)).toEqual(["b"]);
    expect(report.cases.find((one) => one.model === "lite" && one.case === "a")).toMatchObject({ changedRequests: 1, controlDrift: 0 });
    expect(report.cases.find((one) => one.model === "flash" && one.case === "b")!.newErrors).toEqual([{ call: 1, tool: "read_document", args: { start_line: 34 }, error: "Line 34 is past the end." }]);
    expect(sizeProblems(report)).toEqual(["flash: estimated input +5.00% against 0.99.15, over +3%."]);
    const text = sizeMarkdown(report);
    expect(text).toContain("| flash | 2 | 2,000 | 2,100 | +5.00% | no ✗ |");
    expect(text).toContain("- lite/b: +8.00% (500 → 540). Explain it.");
    expect(text).toContain("- flash/b, call 1: read_document {\"start_line\":34}: Line 34 is past the end.");
  });

  it("fails a control that is not the recording: every unit off must send 0.99.15's bytes", () => {
    const report = compareArms([arm("lite", "a", [10], { recorded: ["other"] })], [arm("lite", "a", [10])], { control: [], treatment: [] });
    expect(sizeProblems(report)).toEqual(["lite/a: 1 requests of the control (every unit off) are not the recorded ones: the control is not 0.99.15's bytes."]);
  });

  it("measures a body by its bytes and the library's token estimate of its JSON", () => {
    const one = sizeOf({ contents: [{ parts: [{ text: "שלום עולם" }] }] });
    expect(one.bytes).toBe(Buffer.byteLength(JSON.stringify({ contents: [{ parts: [{ text: "שלום עולם" }] }] })));
    expect(one.tokens).toBeGreaterThan(0);
    expect(one.hash).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("the hybrid bodies", () => {
  it("has each arm one unit away from the control or from every unit on, u2 with u1", () => {
    const arms = hybridArms();
    const units = ["u1", "u2", "u3", "u4", "u6", "u7", "u8", "u9", "u10", "u11", "u12", "u13"];
    expect(arms.map((arm) => arm.name)).toEqual(["control", ...units.map((unit) => `+${unit}`), ...units.map((unit) => `-${unit}`), "all"]);
    // u12 alone on: its workbook branch follows u1, which stays off in this arm.
    expect(arms.find((arm) => arm.name === "+u12")!.units).toEqual({ ...ALL_UNITS_OFF, u12: true });
    expect(arms.find((arm) => arm.name === "control")!.units).toEqual(ALL_UNITS_OFF);
    expect(arms.find((arm) => arm.name === "+u2")!.units).toEqual({ ...ALL_UNITS_OFF, u1: true, u2: true });
    expect(arms.find((arm) => arm.name === "-u1")!.units).toEqual({ ...ALL_UNITS_ON, u1: false, u2: false });
    expect(arms.find((arm) => arm.name === "-u3")!.units).toEqual({ ...ALL_UNITS_ON, u3: false });
  });

  it("hashes each arm's requests and names the cassettes each arm changes", () => {
    const run = (tokens: number, hash: string): ArmRun => ({ model: "m", case: "c", requests: [{ hash, bytes: tokens, tokens }], calls: [], errors: [], recorded: [] });
    const arms = [{ name: "control", units: ALL_UNITS_OFF }, { name: "+u1", units: { ...ALL_UNITS_OFF, u1: true } }, { name: "+u3", units: { ...ALL_UNITS_OFF, u3: true } }];
    const report = hybridReport(arms, new Map([["control", [run(10, "a")]], ["+u1", [run(11, "b")]], ["+u3", [run(10, "a")]]]));
    expect(report.scope).toEqual({ "+u1": ["m/c"], "+u3": [] });
    expect(report.arms["+u1"]).toEqual(["u2", "u3", "u4", "u6", "u7", "u8", "u9", "u10", "u11", "u12", "u13"]);
    expect(report.cases[0]!.arms["+u1"]).toEqual({ tokens: 11, requests: [{ hash: "b", bytes: 11, tokens: 11 }] });
  });
});
