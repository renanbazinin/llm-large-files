// The replay of every recorded answer in one citationMarkers/sources mode, for the 0.99.14 gates
// (test/sources-replay-*.test.ts, one file per mode: a whole-file read replays its recording only
// once in a process). Follow-ups send modelText back, as the chatbot guide does. The replay is
// lenient (`lenientFetch`): every case is asked the plain way, without the history policy or the
// guide's history two of them were recorded with, so a request that is not a recorded one gets the
// next recorded model turn, and a miss is a request with none left.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { askWithFiles, type AskEvent, type ChatMessage, type CitationMarkers } from "llm-large-files";
import { createOutputLimits, gemini, geminiApi } from "llm-large-files/gemini";
import { sseMessageOf } from "llm-large-files/node";
import { lenientFetch } from "../src/testing/record.js";
import { evalLibrary } from "../evals/fixtures.js";
import { evalCases, SYSTEM } from "../evals/cases.js";

const CASSETTES = fileURLToPath(new URL("../evals/cassettes", import.meta.url));
const MODELS = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];

/** Text as the coverage check compares it: no "N| " line prefixes, no "Row R: ", white space collapsed. */
const normalized = (text: string) => text.replace(/^\s*\d{1,9}\| ?/gmu, "").replace(/\s+/gu, " ").trim();

export type Answer = { id: string; misses: number; error?: string; cites: boolean; text: string; anchors: number; sources: number; quotes: string[]; uncovered: string[]; sseFinish?: Record<string, unknown>; quoteKeys: number; citationEvents: number; leaks: string[]; lineTalk?: string };

export async function replayAll(mode: { citationMarkers?: CitationMarkers; sources?: "on" | "off" }) {
  const library = await evalLibrary();
  const cases = evalCases(library.facts);
  const answers: Answer[] = [];
  let recordings = 0;
  for (const model of MODELS) {
    for (const evalCase of cases) {
      const folder = path.join(CASSETTES, model, evalCase.id);
      if (!existsSync(path.join(folder, "case.json"))) continue;
      recordings++;
      // Leniently: the recorded model turns in order, answered to the requests this build makes.
      const replay = lenientFetch(folder, { label: `${model}/${evalCase.id}` });
      // What the model was sent, for the coverage of quotes: every string of every request body.
      const sent: string[] = [];
      const fetching: typeof fetch = async (input, init) => {
        if (typeof init?.body === "string") {
          const walk = (value: unknown): void => {
            if (typeof value === "string") sent.push(normalized(value));
            else if (Array.isArray(value)) value.forEach(walk);
            else if (value && typeof value === "object") Object.values(value).forEach(walk);
          };
          walk(JSON.parse(init.body));
        }
        return replay(input, init);
      };
      const endpoint = geminiApi({ apiKey: "replay", model });
      // Each recording with its own memory of output limits, as the eval runner gives it (0.99.15).
      const outputLimits = createOutputLimits();
      const adapter = gemini(endpoint, { fetch: fetching, outputLimits });
      const messages: ChatMessage[] = [];
      for (const [index, turn] of evalCase.turns.entries()) {
        messages.push({ role: "user", text: turn.question });
        const before = replay.misses.length;
        const answer: Answer = { id: `${model}/${evalCase.id}#${index + 1}`, misses: 0, cites: false, text: "", anchors: 0, sources: 0, quotes: [], uncovered: [], quoteKeys: 0, citationEvents: 0, leaks: [] };
        try {
          const result = await askWithFiles({
            files: library.files, model: adapter, documentIds: turn.documentIds, messages: [...messages], system: SYSTEM,
            ...(evalCase.budget ? { budget: evalCase.budget } : {}),
            ...(evalCase.limits ? { limits: evalCase.limits } : {}),
            ...(evalCase.onMissingDocuments ? { onMissingDocuments: evalCase.onMissingDocuments } : {}),
            streamText: true,
            ...mode,
            retry: { sleep: async () => undefined },
            onEvent: (event: AskEvent) => {
              const own = JSON.stringify(event);
              const sse = JSON.stringify(sseMessageOf(event).data);
              answer.quoteKeys += (own.match(/"quote":/g) ?? []).length + (sse.match(/"quote":/g) ?? []).length;
              if (event.type === "citation") answer.citationEvents++;
              if (mode.sources === "off" && /"locators"|"quote"/.test(own + sse)) answer.leaks.push(event.type);
              if (event.type === "run.finish") answer.sseFinish = (sseMessageOf(event).data as { result: Record<string, unknown> }).result;
            },
          });
          answer.cites = (result.citations?.cited?.length ?? 0) > 0;
          answer.text = result.text;
          answer.anchors = result.anchors?.length ?? 0;
          answer.sources = result.sources?.length ?? 0;
          if (result.lineTalk) answer.lineTalk = result.lineTalk.verdict;
          for (const anchor of result.anchors ?? []) if (anchor.at > result.text.length) answer.leaks.push(`anchor ${anchor.at} past ${result.text.length}`);
          for (const source of result.sources ?? []) {
            if (typeof source.quote !== "string") continue;
            answer.quotes.push(source.quote);
            const quote = normalized(source.quote.replace(/…$/u, ""));
            if (!sent.some((one) => one.includes(quote))) answer.uncovered.push(source.key);
          }
          messages.push(...result.toolTurns);
          if (result.answered) messages.push({ role: "assistant", text: result.modelText });
        } catch (error) {
          answer.error = String((error as Error)?.message ?? error);
        }
        answer.misses = replay.misses.length - before;
        answers.push(answer);
        if (answer.error) break;
      }
    }
  }
  return { recordings, answers };
}

/**
 * What the cassette folder holds, counted from its files: the recordings (a `case.json` each) and
 * the answers in them. A replay is checked against these, not against numbers typed in a test, so
 * a recording made again, or a case added, needs no edit here.
 */
export function recorded(): { recordings: number; answers: number } {
  let recordings = 0;
  let answers = 0;
  for (const model of readdirSync(CASSETTES)) {
    for (const caseId of readdirSync(path.join(CASSETTES, model))) {
      const file = path.join(CASSETTES, model, caseId, "case.json");
      if (!existsSync(file)) continue;
      recordings++;
      answers += (JSON.parse(readFileSync(file, "utf8")) as { questions: unknown[] }).questions.length;
    }
  }
  return { recordings, answers };
}
