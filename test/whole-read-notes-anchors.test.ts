// CIT-13 gate (0.99.16, u4): in citationMarkers "token", the 6 recorded answers that read a file
// whole and take notes keep at least as many resolved anchors with u4 on as with every unit off.
// With u4 on, the merges, the read's answer and the chat request after it are not the recorded
// bytes, so this replay is lenient: a request with no recording of its hash takes the unused
// recording of the same kind (same system text, same number of turns) nearest to it in size, and
// gets that recorded reply. The model's words are those of 0.99.15; only what the code does with
// them changes.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { askWithFiles, type ChatMessage } from "llm-large-files";
import { createOutputLimits, gemini, geminiApi } from "llm-large-files/gemini";
import { outlineOf, readCassette, recordedRequestOf, requestHash, type CassetteEntry, type Outline } from "../evals/lib/record.js";
import { evalLibrary } from "../evals/fixtures.js";
import { evalCases, SYSTEM } from "../evals/cases.js";
import { ALL_UNITS_OFF, UNITS, type Units } from "../src/units.js";

const CASSETTES = fileURLToPath(new URL("../evals/cassettes", import.meta.url));
const READS = [
  "gemini-3.5-flash-lite/contract-summary",
  "gemini-3.5-flash-lite/diary-timeline",
  "gemini-3.5-flash-lite/diary-planted-nothing",
  "gemini-3.8-flash/contract-summary",
  "gemini-3.8-flash/cleaning-sanctions",
  "gemini-3.8-flash/diary-planted-nothing",
];

/** The kind of a request, as its outline says it: its system text and how many turns it sends. */
const kindOf = (outline: Outline): string => {
  const body = (outline ?? {}) as { systemInstruction?: Outline; contents?: Outline[] };
  return JSON.stringify([body.systemInstruction ?? null, Array.isArray(body.contents) ? body.contents.length : 0]);
};

function responseOf(entry: CassetteEntry): Response {
  const recorded = entry.response;
  if ("error" in recorded) throw Object.assign(new Error(recorded.error.message), { name: recorded.error.name });
  const body = recorded.chunks
    ? recorded.chunks.map((chunk) => (typeof chunk === "string" ? chunk : Buffer.from(chunk.base64, "base64").toString("utf8"))).join("")
    : recorded.json !== undefined ? JSON.stringify(recorded.json) : recorded.text ?? "";
  return new Response(body, { status: recorded.status, headers: recorded.headers });
}

/** A fetch that answers from a cassette by hash, and else by the nearest unused request of its kind. */
function lenientReplay(folder: string) {
  const entries = readCassette(folder);
  const used = new Set<number>();
  let lenient = 0;
  const fetching = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = await recordedRequestOf(input, init);
    const hash = requestHash(request);
    const open = entries.filter((entry) => !used.has(entry.n));
    let found = open.find((entry) => entry.request.hash === hash);
    if (!found) {
      const kind = kindOf(outlineOf(request.body));
      const size = JSON.stringify(request.body).length;
      found = open.filter((entry) => entry.request.url === request.url && kindOf(entry.request.outline) === kind)
        .sort((left, right) => Math.abs(left.request.bytes - size) - Math.abs(right.request.bytes - size))[0];
      if (!found) throw new Error(`${folder}: no recording left for a request of its kind`);
      lenient++;
    }
    used.add(found.n);
    return responseOf(found);
  }) as typeof fetch;
  return { fetching, lenient: () => lenient, unused: () => entries.length - used.size };
}

async function anchorsOf(id: string, units: Units) {
  const library = await evalLibrary();
  const [model, caseId] = id.split("/") as [string, string];
  const evalCase = evalCases(library.facts).find((one) => one.id === caseId)!;
  const folder = path.join(CASSETTES, model, caseId);
  expect(existsSync(path.join(folder, "case.json"))).toBe(true);
  const replay = lenientReplay(folder);
  const adapter = gemini(geminiApi({ apiKey: "replay", model }), { fetch: replay.fetching, outputLimits: createOutputLimits() });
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
      [UNITS]: units,
    } as Parameters<typeof askWithFiles>[0]);
    resolved += (result.anchors ?? []).filter((anchor) => anchor.status === "resolved").length;
    messages.push(...result.toolTurns);
    if (result.answered) messages.push({ role: "assistant", text: result.modelText });
  }
  return { resolved, lenient: replay.lenient(), unused: replay.unused() };
}

describe("resolved anchors of the 6 recorded whole-read answers, u4 on against every unit off", { timeout: 300_000 }, () => {
  for (const id of READS) {
    it(id, async () => {
      const off = await anchorsOf(id, ALL_UNITS_OFF);
      const on = await anchorsOf(id, { ...ALL_UNITS_OFF, u1: false, u4: true });
      // Every unit off is the recorded bytes: no request needed the lenient match.
      expect(off.lenient).toBe(0);
      expect(on.unused).toBe(off.unused);
      expect(on.resolved).toBeGreaterThanOrEqual(off.resolved);
      expect(off.resolved).toBeGreaterThan(0);
    });
  }
});
