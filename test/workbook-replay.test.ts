// The offline gates of CIT-11 (a workbook shown without "N|") over a full lenient replay of the 118
// recordings of 0.99.17: each request is answered by the recording with its hash, else by the next
// one not used, so the recorded model turns run on the requests this test makes (it asks every
// case the plain way).
// - The mixed-form scanner: no request holds a workbook line both with and without "N|".
// - G9 (specs/03-privacy-sse): every quote is cut from what the model was sent, and the 32 workbook
//   recordings keep at least as many sources with a quote as they had when they were recorded.
// One full replay; LLF_WORKBOOK_REPLAY=0 leaves it out.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { askWithFiles, type ChatMessage } from "llm-large-files";
import { createOutputLimits, gemini, geminiApi } from "llm-large-files/gemini";
import { readCassette, recordedRequestOf, requestHash, type CassetteEntry, type Chunk } from "../evals/lib/record.js";
import { evalLibrary } from "../evals/fixtures.js";
import { evalCases, SYSTEM } from "../evals/cases.js";
import { mixed, workbookForms } from "./workbook-scan.js";
import { AWAITS_RERECORD } from "./awaits-rerecord.js";

const CASSETTES = fileURLToPath(new URL("../evals/cassettes", import.meta.url));
const MODELS = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];
/** The 16 cases whose files include a workbook: the 15 of research/workbook.md §2.1, and 0.99.17's budget-chat-rows. */
const WORKBOOK_CASES = ["branches-merged", "budget-chat-rows", "budget-count", "budget-count-searched", "budget-lookup", "budget-sum-en", "budget-units", "budget-which-row", "expenses-total-row", "invoices-xlsx-late", "sales-averages-searched", "sales-east", "sales-east-searched", "sales-hebrew", "sales-sheet-name-en", "work-orders-wide-row-en"];

const bytesOf = (chunk: Chunk) => (typeof chunk === "string" ? new TextEncoder().encode(chunk) : Uint8Array.from(Buffer.from(chunk.base64, "base64")));

/** A Response from a recorded one, as evals/lib/record.ts builds it (a stream that fails is not replayed here). */
function responseOf(entry: CassetteEntry): Response {
  const recorded = entry.response;
  if ("error" in recorded) throw Object.assign(new Error(recorded.error.message), { name: recorded.error.name });
  const init = { status: recorded.status, ...(recorded.statusText ? { statusText: recorded.statusText } : {}), headers: recorded.headers };
  if ([101, 204, 205, 304].includes(recorded.status)) return new Response(null, init);
  if (recorded.chunks) {
    const pieces = recorded.chunks.map(bytesOf);
    return new Response(new ReadableStream<Uint8Array>({ start(controller) { for (const piece of pieces) controller.enqueue(piece); controller.close(); } }), init);
  }
  const body = recorded.json !== undefined ? JSON.stringify(recorded.json) : recorded.text ?? (recorded.base64 !== undefined ? Buffer.from(recorded.base64, "base64") : "");
  return new Response(body, init);
}

/** A fetch that answers from a recording leniently: the entry with the request's hash, else the next one not used. */
function lenientFetch(folder: string, bodies: string[]): typeof fetch {
  const entries = readCassette(folder);
  const used = new Set<number>();
  return (async (input: string | URL | Request, init?: RequestInit) => {
    if (typeof init?.body === "string") bodies.push(init.body);
    const request = await recordedRequestOf(input, init);
    const hash = requestHash(request);
    const open = entries.filter((entry) => !used.has(entry.n));
    const entry = open.find((one) => one.request.hash === hash) ?? open[0];
    if (!entry) throw new Error(`${folder}: no recording left`);
    used.add(entry.n);
    return responseOf(entry);
  }) as typeof fetch;
}

/** Text as the coverage check compares it, the mark of a piece taken off too. */
const normalized = (text: string) => text.replace(/^\s*\d{1,9}\| ?/gmu, "").replace(/^\s*Row \d+ \(continued\): /gmu, "").replace(/\s+/gu, " ").trim();

type Run = { id: string; requests: string[]; quotes: number; uncovered: string[]; errors: string[] };

async function replayAll(): Promise<Run[]> {
  const library = await evalLibrary();
  const cases = evalCases(library.facts);
  const runs: Run[] = [];
  for (const model of MODELS) {
    for (const evalCase of cases) {
      const folder = path.join(CASSETTES, model, evalCase.id);
      if (!existsSync(path.join(folder, "case.json"))) continue;
      const bodies: string[] = [];
      const run: Run = { id: `${model}/${evalCase.id}`, requests: bodies, quotes: 0, uncovered: [], errors: [] };
      const adapter = gemini(geminiApi({ apiKey: "replay", model }), { fetch: lenientFetch(folder, bodies), outputLimits: createOutputLimits() });
      const messages: ChatMessage[] = [];
      for (const turn of evalCase.turns) {
        messages.push({ role: "user", text: turn.question });
        const before = bodies.length;
        try {
          const result = await askWithFiles({
            files: library.files, model: adapter, documentIds: turn.documentIds, messages: [...messages], system: SYSTEM,
            ...(evalCase.budget ? { budget: evalCase.budget } : {}),
            ...(evalCase.limits ? { limits: evalCase.limits } : {}),
            ...(evalCase.onMissingDocuments ? { onMissingDocuments: evalCase.onMissingDocuments } : {}),
            streamText: true,
            citationMarkers: "remove",
            retry: { sleep: async () => undefined },
          });
          const sent = bodies.slice(before).flatMap((body) => {
            const out: string[] = [];
            const walk = (value: unknown): void => {
              if (typeof value === "string") out.push(normalized(value));
              else if (Array.isArray(value)) value.forEach(walk);
              else if (value && typeof value === "object") Object.values(value).forEach(walk);
            };
            walk(JSON.parse(body));
            return out;
          });
          for (const source of result.sources ?? []) {
            if (typeof source.quote !== "string") continue;
            run.quotes++;
            if (!sent.some((one) => one.includes(normalized(source.quote!)))) run.uncovered.push(source.key);
          }
          messages.push(...result.toolTurns);
          if (result.answered) messages.push({ role: "assistant", text: result.modelText });
        } catch (error) {
          run.errors.push(String((error as Error)?.message ?? error));
          break;
        }
      }
      runs.push(run);
    }
  }
  return runs;
}

/**
 * The quotes of the 32 workbook recordings of 0.99.17, counted on this build when the cassettes
 * were recorded again: a floor. On the 0.99.15 recordings the floor was 114, their quotes while a
 * workbook's lines were numbered (115 at 5751ad1 with that switch off, less one for the list of
 * expenses-total-row that the hider reads whole). The recordings of 0.99.17 were made without
 * "N|", and this build cannot number a workbook's lines, so that comparison is not made on them.
 */
const WORKBOOK_QUOTES_RECORDED = 116;

describe.runIf(process.env.LLF_WORKBOOK_REPLAY !== "0")("workbooks without \"N|\" over a lenient replay of the 118 recordings", { timeout: 1_800_000 }, async () => {
  const runs = await replayAll();

  it("replays every recording", () => {
    expect(runs).toHaveLength(118);
    expect(runs.filter((run) => run.errors.length > 0).map((run) => `${run.id}: ${run.errors[0]}`)).toEqual([]);
  });

  it("sends no request with a workbook line both with and without \"N|\" (the mixed-form scanner)", () => {
    const found = runs.flatMap((run) => run.requests.flatMap((body, index) => (mixed(JSON.parse(body)) ? [`${run.id} request ${index + 1} ${JSON.stringify(workbookForms(JSON.parse(body)))}`] : [])));
    expect(found).toEqual([]);
    // Workbooks are shown without "N|" in every workbook recording: the other fields and marks do not bring it back.
    expect(runs.filter((run) => run.requests.some((body) => workbookForms(JSON.parse(body)).numbered > 0)).map((run) => run.id)).toEqual([]);
  });

  // Awaits recordings whose answers cite with marks: the recorded ones hold no mark, so no source has a quote to count.
  it.skipIf(AWAITS_RERECORD)("cuts every quote from what the model was sent (G9), and keeps the workbook recordings' quotes", () => {
    expect(runs.flatMap((run) => run.uncovered.map((key) => `${run.id} ${key}`))).toEqual([]);
    const workbook = runs.filter((run) => WORKBOOK_CASES.includes(run.id.split("/")[1]!)).reduce((sum, run) => sum + run.quotes, 0);
    expect(workbook).toBeGreaterThanOrEqual(WORKBOOK_QUOTES_RECORDED);
    console.log(`quotes in the 32 workbook recordings: ${workbook}; all quotes: ${runs.reduce((sum, run) => sum + run.quotes, 0)}`);
  });
});
