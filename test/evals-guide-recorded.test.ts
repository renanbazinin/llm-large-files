// A recording made with the guide's history (`--guide-history on`, 0.99.17, E30) says so in its
// case.json, so a plain strict replay (CI's) replays it the guide's way and matches (G57 of the
// 0.99.17 review). A plain recording keeps replaying the plain way.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore } from "llm-large-files";
import { fakeFetch, sse, utf8 } from "llm-large-files/testing";
import type { EvalCase } from "../evals/cases.js";
import type { EvalLibrary } from "../evals/fixtures.js";
import { runCase } from "../evals/lib/runner.js";

const folders: string[] = [];
afterEach(() => {
  for (const made of folders.splice(0)) rmSync(made, { recursive: true, force: true });
});

const reply = (text: string) => sse([{ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 700, candidatesTokenCount: 6, totalTokenCount: 706 } }]);

async function setUp() {
  const cassettes = mkdtempSync(path.join(tmpdir(), "llf-guide-recorded-"));
  folders.push(cassettes);
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  await files.ingest({ name: "notes.md", bytes: utf8("# Notes\n\nThe code word is heron.\n"), id: "notes-1" });
  await files.ingest({ name: "memo.md", bytes: utf8("# Memo\n\nThe meeting is at noon.\n"), id: "memo-1" });
  const library: EvalLibrary = { files, facts: {} as EvalLibrary["facts"], names: { "notes-1": "notes.md", "memo-1": "memo.md" }, formats: { "notes-1": "markdown", "memo-1": "markdown" }, linesWith: () => [], budgetRowLine: 0 };
  // The second question adds memo-1: the guide's way marks it as an attachment, the plain way does not.
  const two: EvalCase = { id: "two", language: "en", kinds: ["lookup"], turns: [
    { question: "What is the code word?", documentIds: ["notes-1"], facts: [{ says: "heron" }] },
    { question: "When is the meeting?", documentIds: ["notes-1", "memo-1"], facts: [{ says: "noon" }] },
  ] };
  return { model: "gemini-test", library, cassettes, evalCase: two };
}

const record = (shared: Awaited<ReturnType<typeof setUp>>, guideHistory: boolean) =>
  runCase({ ...shared, mode: "record", apiKey: "test-key", ...(guideHistory ? { guideHistory: true } : {}), fetch: fakeFetch([reply("The code word is heron."), reply("The meeting is at noon.")]).fetch });

const caseJson = (shared: Awaited<ReturnType<typeof setUp>>) => JSON.parse(readFileSync(path.join(shared.cassettes, "gemini-test", "two", "case.json"), "utf8")) as { guideHistory?: boolean };

describe("a recording made with the guide's history (G57)", () => {
  it("says so in case.json, and a plain strict replay of it matches", async () => {
    const shared = await setUp();
    const recorded = await record(shared, true);
    expect(recorded.passed).toBe(true);
    expect(recorded.guideHistory).toBe(true);
    expect(caseJson(shared).guideHistory).toBe(true);
    const flagged = await runCase({ ...shared, mode: "replay", guideHistory: true });
    expect(flagged.replayProblems).toEqual([]);
    const plain = await runCase({ ...shared, mode: "replay" });
    expect(plain.replayProblems).toEqual([]);
    expect(plain.guideHistory).toBe(true);
  });

  it("a plain recording has no guideHistory in case.json and replays the plain way", async () => {
    const shared = await setUp();
    await record(shared, false);
    expect("guideHistory" in caseJson(shared)).toBe(false);
    const plain = await runCase({ ...shared, mode: "replay" });
    expect(plain.replayProblems).toEqual([]);
    expect(plain.guideHistory).toBeUndefined();
  });
});
