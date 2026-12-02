// CIT-13 gate (0.99.16): in citationMarkers "token", the recorded answers that read a file whole,
// take notes and cite keep their resolved anchors. On the recordings of 0.99.15 the gate was that
// each of the 6 kept at least as many as it had on the requests of 0.99.15, before the citations
// of the notes were converted (142 and 142, counted at 5751ad1 with every switch of 0.99.16 and
// 0.99.17 off, the last commit that had them). The cassettes were recorded again with 0.99.17, the
// notes converted as they were made, so that comparison cannot be made on them: the numbers below
// are what this build resolves on the new recordings, a floor for a later change. The replay is
// lenient (`lenientFetch`), as it was when the requests were not the recorded ones; on these
// recordings each request has a recording of its hash.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { askWithFiles, type ChatMessage } from "llm-large-files";
import { createOutputLimits, gemini, geminiApi } from "llm-large-files/gemini";
import { lenientFetch } from "../evals/lib/record.js";
import { evalLibrary } from "../evals/fixtures.js";
import { evalCases, SYSTEM } from "../evals/cases.js";
import { AWAITS_RERECORD } from "./awaits-rerecord.js";

const CASSETTES = fileURLToPath(new URL("../evals/cassettes", import.meta.url));
/**
 * The 6 answers, each with its resolved anchors on this build, counted when the cassettes were
 * recorded again (on the recordings of 0.99.15: 48, 19, 7, 39 and 18, and 11 for Flash's
 * contract-summary). Flash's contract-summary was recorded once more for 0.99.17: its first new
 * recording wrote no citation and had no anchor to keep. The five-question chats also read a file
 * whole, in one question of five: they are not listed.
 */
const READS: Record<string, number> = {
  "gemini-3.5-flash-lite/contract-summary": 37,
  "gemini-3.5-flash-lite/diary-timeline": 19,
  "gemini-3.5-flash-lite/diary-planted-nothing": 1,
  "gemini-3.8-flash/contract-summary": 49,
  "gemini-3.8-flash/cleaning-sanctions": 38,
  "gemini-3.8-flash/diary-planted-nothing": 28,
};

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

// Awaits recordings whose notes and answers cite with marks: the recorded ones cite in brackets, which leave no anchor to resolve.
describe.skipIf(AWAITS_RERECORD)("resolved anchors of the 6 recorded whole-read answers that cite, against those counted when they were recorded", { timeout: 300_000 }, () => {
  for (const [id, before] of Object.entries(READS)) {
    it(id, async () => {
      const now = await anchorsOf(id);
      // Every recorded reply was used.
      expect(now.unused).toBe(0);
      expect(now.resolved).toBeGreaterThanOrEqual(before);
      expect(before).toBeGreaterThan(0);
    });
  }
});
