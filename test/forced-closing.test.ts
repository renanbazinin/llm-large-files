// The forced-closing variant (0.99.16, decision 89, D33): offline, its shape only. With one tool turn
// (`limits.toolTurns: 2`, which counts the answer's request; the evals' `--close-after 1`), a question whose first reply calls a tool
// gets the closing request: FINAL_ANSWER_REQUEST when the files are searched, FINAL_ANSWER_WITH_FILES
// when a file was also sent whole, with `toolChoice: "none"` and the tool round in its history. The
// live run measures what the models write to it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskOptions, type ModelMessage, type ModelToolRound } from "llm-large-files";
import { calls, fakeFetch, fakeModel, says, serviceLog, sse, utf8 } from "llm-large-files/testing";
import type { EvalCase } from "../evals/cases.js";
import type { EvalLibrary } from "../evals/fixtures.js";
import { runCase } from "../evals/lib/runner.js";
import { FINAL_ANSWER_REQUEST, FINAL_ANSWER_WITH_FILES } from "../src/ask.js";
import { ALL_UNITS_OFF, ALL_UNITS_ON, withUnits, type Units } from "../src/units.js";

const FINAL_ANSWER_REQUEST_0_99_15 = "Stop using tools now. Answer my question using only what the tools returned above, with line citations. Say plainly what you could not find. Answer in the language of my question.";
const FINAL_ANSWER_WITH_FILES_0_99_15 = "Stop using tools now. Answer my question using only the files shown in full and what the tools returned above, with line citations. Say plainly what you could not find. Answer in the language of my question.";

const roundsOf = (messages: ModelMessage[]) => messages.filter((message): message is ModelToolRound => message.role === "tools");
const lastText = (messages: ModelMessage[]) => {
  const last = messages.at(-1)!;
  return last.role === "user" ? last.parts.map((part) => ("text" in part ? part.text : "")).join("") : undefined;
};

async function library() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000 } });
  const log = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(3_000)), id: "log-1" });
  const note = await files.ingest({ name: "note.md", bytes: utf8("# Note\n\nThe deploy was on Monday.\n"), id: "note-1" });
  return { files, log, note };
}

const folders: string[] = [];
afterEach(() => {
  for (const made of folders.splice(0)) rmSync(made, { recursive: true, force: true });
});

describe("the forced closing (D33): its shape", () => {
  for (const [label, units] of [["every unit off (0.99.15)", ALL_UNITS_OFF], ["every unit on", ALL_UNITS_ON]] as Array<[string, Units]>) {
    it(`sends the closing after one tool turn, with toolChoice "none" and the round in its history: ${label}`, async () => {
      const { files, log, note } = await library();
      const search = { name: "search_document", args: { document_id: log.id, query: "PAY-5031" } };
      const ask = async (documentIds: string[]) => {
        const model = fakeModel([calls([search]), (request) => (request.toolChoice === "none" ? says("37 errors (app.log L12).") : calls([search]))]);
        const result = await askWithFiles(withUnits<AskOptions>({ files, model, documentIds, messages: [{ role: "user", text: "How many PAY-5031 errors?" }], limits: { toolTurns: 2 } }, units));
        return { model, result };
      };

      const searched = await ask([log.id]);
      expect(searched.model.requests.map((request) => request.toolChoice)).toEqual(["auto", "none"]);
      const closing = searched.model.requests[1]!;
      expect(roundsOf(closing.messages)).toHaveLength(1);
      expect(roundsOf(closing.messages)[0]!.calls[0]).toMatchObject({ name: "search_document", args: search.args });
      expect(closing.tools?.map((tool) => tool.name)).toEqual(searched.model.requests[0]!.tools?.map((tool) => tool.name));
      expect(searched.result).toMatchObject({ answered: true, turns: 2 });

      const withFiles = await ask([log.id, note.id]);
      expect(withFiles.model.requests.map((request) => request.toolChoice)).toEqual(["auto", "none"]);
      if (units === ALL_UNITS_OFF) {
        // The bytes of 0.99.15 ("with line citations").
        expect(lastText(closing.messages)).toBe(FINAL_ANSWER_REQUEST_0_99_15);
        expect(lastText(withFiles.model.requests[1]!.messages)).toBe(FINAL_ANSWER_WITH_FILES_0_99_15);
      } else {
        // U1 words them (D12): "with citations".
        expect(lastText(closing.messages)).toBe(FINAL_ANSWER_REQUEST);
        expect(lastText(withFiles.model.requests[1]!.messages)).toBe(FINAL_ANSWER_WITH_FILES);
      }
    });
  }

  it("is the evals' --close-after: the limit is each question's tool turns, written into the run", async () => {
    const { files } = await library();
    const cassettes = mkdtempSync(path.join(tmpdir(), "llf-closing-"));
    folders.push(cassettes);
    const evalLibrary: EvalLibrary = { files, facts: {} as EvalLibrary["facts"], names: { "log-1": "app.log" }, formats: { "log-1": "log" }, linesWith: () => [], budgetRowLine: 0 };
    const evalCase: EvalCase = { id: "closing", language: "en", kinds: ["count", "searched"], limits: { toolTurns: 6, callsPerTurn: 2 }, turns: [{ question: "How many PAY-5031 errors?", documentIds: ["log-1"], facts: [{ number: 37 }] }] };
    const reply = (parts: unknown[]) => sse([{ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 700, candidatesTokenCount: 6, totalTokenCount: 706 } }]);
    const answers = fakeFetch([reply([{ functionCall: { name: "search_document", args: { document_id: "log-1", query: "PAY-5031" } } }]), reply([{ text: "37." }])]);
    const run = await runCase({ mode: "live", evalCase, model: "gemini-test", library: evalLibrary, cassettes, apiKey: "test-key", fetch: answers.fetch, closeAfter: 1 });
    expect(run.closeAfter).toBe(1);
    expect(run.questions[0]).toMatchObject({ requests: 2, passed: true });
    // Gemini's form of toolChoice "none": by default the closing declares no tools at all.
    type Body = { tools?: unknown[]; contents: Array<{ parts: Array<{ text?: string }> }> };
    expect((answers.sent[0]!.body as Body).tools).toHaveLength(1);
    const second = answers.sent[1]!.body as Body;
    expect(second.tools).toBeUndefined();
    expect(second.contents.at(-1)!.parts[0]!.text).toMatch(/^Stop using tools now\./);
  });
});
