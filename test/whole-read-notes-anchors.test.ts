// CIT-13 gate (0.99.16): in citationMarkers "token", the recorded answers that read a file whole,
// take notes and cite keep their resolved anchors. Each recording of one question that holds a
// whole read is replayed, and must resolve at least the anchors its recording resolved
// (`case.json`). The recordings and their counts are read from the cassette folder, so a recording
// made again edits nothing here: until 0.99.17 the test named 7 recordings and typed the count of
// each. The five-question chats also read a file whole, in two or three questions of five: they
// are left out, as they were. The replay is lenient (`lenientFetch`), as it was when the requests
// were not the recorded ones; on these recordings each request has a recording of its hash.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { askWithFiles, type ChatMessage } from "llm-large-files";
import { createOutputLimits, gemini, geminiApi } from "llm-large-files/gemini";
import { lenientFetch } from "../src/testing/record.js";
import { evalLibrary } from "../evals/fixtures.js";
import { evalCases, SYSTEM } from "../evals/cases.js";

const CASSETTES = fileURLToPath(new URL("../evals/cassettes", import.meta.url));

/** The recordings of one question that read a file whole, each with the anchors it resolved when it was recorded. */
function wholeReads(): Record<string, number> {
  const found: Record<string, number> = {};
  for (const model of readdirSync(CASSETTES).sort()) {
    for (const caseId of readdirSync(path.join(CASSETTES, model)).sort()) {
      const file = path.join(CASSETTES, model, caseId, "case.json");
      if (!existsSync(file)) continue;
      const { questions } = JSON.parse(readFileSync(file, "utf8")) as { questions: Array<{ wholeReads?: number; anchors?: Array<{ status: string }> }> };
      if (questions.length !== 1 || !questions[0]!.wholeReads) continue;
      found[`${model}/${caseId}`] = (questions[0]!.anchors ?? []).filter((anchor) => anchor.status === "resolved").length;
    }
  }
  return found;
}
const READS = wholeReads();

async function anchorsOf(id: string) {
  const library = await evalLibrary();
  const [model, caseId] = id.split("/") as [string, string];
  const evalCase = evalCases(library.facts).find((one) => one.id === caseId)!;
  const folder = path.join(CASSETTES, model, caseId);
  expect(existsSync(path.join(folder, "case.json"))).toBe(true);
  const replay = lenientFetch(folder);
  const adapter = gemini(geminiApi({ apiKey: "replay", model }), { fetch: replay, outputLimits: createOutputLimits() });
  const messages: ChatMessage[] = [];
  let resolved = 0;
  for (const turn of evalCase.turns) {
    messages.push({ role: "user", text: turn.question });
    const result = await askWithFiles({
      files: library.files, model: adapter, documentIds: turn.documentIds, messages: [...messages], system: SYSTEM,
      ...(evalCase.budget ? { budget: evalCase.budget } : {}),
      ...(evalCase.limits ? { limits: evalCase.limits } : {}),
      ...(evalCase.onMissingDocuments ? { onMissingDocuments: evalCase.onMissingDocuments } : {}),
      streamText: true,
      citationMarkers: "token",
      retry: { sleep: async () => undefined },
    });
    resolved += (result.anchors ?? []).filter((anchor) => anchor.status === "resolved").length;
    messages.push(...result.toolTurns);
    if (result.answered) messages.push({ role: "assistant", text: result.modelText });
  }
  return { resolved, unused: replay.unused().length };
}

describe("resolved anchors of the recorded whole-read answers, against those their recordings resolved", { timeout: 300_000 }, () => {
  it("the recordings hold whole reads whose answers cite", () => {
    expect(Object.keys(READS).length).toBeGreaterThan(0);
    expect(Object.values(READS).reduce((sum, anchors) => sum + anchors, 0)).toBeGreaterThan(0);
  });

  for (const [id, before] of Object.entries(READS)) {
    it(id, async () => {
      const now = await anchorsOf(id);
      // Every recorded reply was used.
      expect(now.unused).toBe(0);
      expect(now.resolved).toBeGreaterThanOrEqual(before);
    });
  }
});
