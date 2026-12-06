// The offline size replay (0.99.16, `npm run eval:size`, decision 87): the recorded model turns
// answered in order whatever the request hash, each request measured, per model the bytes of the
// requests within +3% of the recorded ones, and recorded calls that now return an error listed.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore } from "llm-large-files";
import { fakeFetch, sse, utf8 } from "llm-large-files/testing";
import type { EvalCase } from "../evals/cases.js";
import type { EvalLibrary } from "../evals/fixtures.js";
import { lenientFetch } from "../src/testing/record.js";
import { runCase } from "../evals/lib/runner.js";
import { compareArms, sizeMarkdown, sizeOf, sizeProblems, type ArmRun } from "../evals/lib/size.js";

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
  const answers = fakeFetch([reply([{ functionCall: { name: "search_document", args: { document_id: "notes-1", query: "code word" } } }]), reply([{ text: "It is heron [[notes.md:L3]]." }])]);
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
  const sized = (bytes: number, hash = `h${bytes}`) => ({ hash, bytes });
  const arm = (model: string, id: string, bytes: number[], more: Partial<ArmRun> = {}): ArmRun => ({ model, case: id, requests: bytes.map((value) => sized(value)), calls: [], errors: [], ...more });

  it("compares per model, lists the cases over the limit and the recorded calls that now fail, and fails a model over +3%", () => {
    const control = [arm("lite", "a", [1000, 1000]), arm("lite", "b", [500]), arm("flash", "a", [1000]), arm("flash", "b", [1000], { calls: [{ tool: "read_document", args: { start_line: 34 }, outcome: "ok" }] })];
    const treatment = [
      arm("lite", "a", [990, 1000]), arm("lite", "b", [540]),
      arm("flash", "a", [1100]), arm("flash", "b", [1000], { calls: [{ tool: "read_document", args: { start_line: 34 }, outcome: "error", error: "Line 34 is past the end." }] }),
    ];
    const report = compareArms(control, treatment);
    expect(report.models.map(({ model, control: before, treatment: after, met }) => ({ model, before, after, met }))).toEqual([
      { model: "flash", before: 2000, after: 2100, met: false },
      { model: "lite", before: 2500, after: 2530, met: true },
    ]);
    expect(report.models[1]!.over.map((one) => one.case)).toEqual(["b"]);
    expect(report.cases.find((one) => one.model === "lite" && one.case === "a")).toMatchObject({ changedRequests: 1 });
    expect(report.cases.find((one) => one.model === "flash" && one.case === "b")!.newErrors).toEqual([{ call: 1, tool: "read_document", args: { start_line: 34 }, error: "Line 34 is past the end." }]);
    expect(sizeProblems(report)).toEqual(["flash: request bytes +5.00% against the recording, over +3%."]);
    const text = sizeMarkdown(report);
    expect(text).toContain("| flash | 2 | 2,000 | 2,100 | +5.00% | no ✗ |");
    expect(text).toContain("- lite/b: +8.00% (500 → 540). Explain it.");
    expect(text).toContain("- flash/b, call 1: read_document {\"start_line\":34}: Line 34 is past the end.");
  });

  it("measures a body by its bytes and the library's token estimate of its JSON", () => {
    const one = sizeOf({ contents: [{ parts: [{ text: "שלום עולם" }] }] });
    expect(one.bytes).toBe(Buffer.byteLength(JSON.stringify({ contents: [{ parts: [{ text: "שלום עולם" }] }] })));
    expect(one.tokens).toBeGreaterThan(0);
    expect(one.hash).toMatch(/^[0-9a-f]{16}$/);
  });
});
