// G63: with u8-u13 off (`UNITS_0_99_16`) a question sends the bytes of the 0.99.16 build f906430,
// byte for byte, on the paths 0.99.17 changed: a chat with stored rounds on tight windows, a tool
// loop (reads that do not fit, past the end), documents left out of the question or missing, and
// turns that say which files came with them. The SHA-256 and length of each scenario's request
// bodies (about 1 MB in all, too much to keep whole) are in fixtures/units-off-0.99.16.json,
// recorded at f906430, where the units option did not know u8-u13 and the test passes none:
//   UNITS_OFF_0_99_16_RECORD=1 npx vitest run test/units-off-0.99.16.test.ts   (in a checkout of f906430)
// UNITS_OFF_0_99_16_BODIES=<dir> writes each scenario's bodies there too, to compare by hand.
// The fields 0.99.17 added to the turns (`usedDocumentIds`, `attachments`) are ignored there.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskOptions, type ChatMessage, type ToolTurn } from "llm-large-files";
import type { ModelRequest } from "../src/model.js";
import * as unitsModule from "../src/units.js";
import { calls, fakeModel, says, serviceLog, utf8 } from "./fake-model.js";

const FIXTURE = new URL("./fixtures/units-off-0.99.16.json", import.meta.url);
const RECORD = process.env.UNITS_OFF_0_99_16_RECORD === "1";
const BODIES = process.env.UNITS_OFF_0_99_16_BODIES;
const digest = (body: string) => ({ sha256: createHash("sha256").update(body).digest("hex"), length: body.length });

const LOG = "log-1";
const OLD = "old-1";
const GONE = "gone-1";
const words = ["errors", "cluster", "around", "worker", "orders", "latency", "spikes", "follow", "each", "request", "timeout", "retry", "queue", "backlog", "grows"];
const prose = (seed: number, characters: number) => {
  let out = "";
  for (let i = 0; out.length < characters; i++) out += `${words[(i * 7 + seed) % words.length]}${i % 11 === 10 ? ".\n" : " "}${i % 5 === 0 ? String(i * 13 + seed) + " " : ""}`;
  return out.slice(0, characters);
};
const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `${from + i}| 2026-11-20 08:${String(i % 60).padStart(2, "0")}:00 INFO worker-${(i + from) % 8} handled /api/v2/orders/${from * 31 + i} in ${(i * 17) % 900} ms`).join("\n");
const read = (id: string, from: number, to: number, document = LOG, name = "app.log"): ToolTurn["calls"][number] => ({ id, name: "read_document", args: { document_id: document, start_line: from, end_line: to }, result: { document: name, lines: `${from}-${to}`, total_lines: 8_000, text: lines(from, to), next_start_line: to + 1 } });
const whole = (id: string, seed: number): ToolTurn["calls"][number] => ({ id, name: "analyze_whole_document", args: { document_id: LOG, task: `timeline ${seed}` }, result: { document: "app.log", answer: prose(seed, 16_000), parts_read: 3 } });
const turn = (...list: ToolTurn["calls"]): ToolTurn => ({ role: "tools", version: 1, calls: list });

function storedChat(): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let q = 1; q <= 3; q++) out.push({ role: "user", text: `Question ${q}` }, turn(whole(`w${q}`, q), read(`r${q}a`, q * 1_000, q * 1_000 + 199)), { role: "assistant", text: `Answer ${q}` });
  out.push({ role: "user", text: "Question 4" });
  return out;
}

async function library() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  await files.ingest({ id: LOG, name: "app.log", bytes: utf8(serviceLog(8_000)) });
  await files.ingest({ id: "contract", name: "contract.txt", bytes: utf8(prose(3, 30_000)) });
  await files.ingest({ id: OLD, name: "old.log", bytes: utf8(serviceLog(2_000)) });
  return files;
}

/**
 * A model that reads: a window, the end of the file, past the end, a search; then a read too large
 * to fit; then answers. No negative line: E26 (decision 115) reads those from the end in every
 * build since 0.99.17, a decided fix outside the units.
 */
const reader = () => {
  let asked = 0;
  return (request: ModelRequest) => {
  if (request.toolChoice === "none") return says("The answer.");
  const index = asked++;
  if (index === 0) return calls([
    { id: "c1", name: "read_document", args: { document_id: LOG, start_line: 1, end_line: 400 } },
    { id: "c2", name: "read_document", args: { document_id: LOG, start_line: 7_990 } },
    { id: "c3", name: "read_document", args: { document_id: LOG, start_line: 9_000, end_line: 9_100 } },
    { id: "c4", name: "search_document", args: { document_id: LOG, query: "ERROR", mode: "exact" } },
  ]);
  if (index === 1) return calls([{ id: "c5", name: "read_document", args: { document_id: LOG, start_line: 1, end_line: 8_000 } }]);
  return says("The answer.");
  };
};

type Scenario = { messages: ChatMessage[]; documentIds: string[]; window: number; tools?: boolean; more?: Partial<AskOptions> };

const WINDOWS = [40_000, 48_000, 56_000, 64_000, 80_000, 96_000, 128_000];
const SCENARIOS: Record<string, Scenario> = {
  ...Object.fromEntries(WINDOWS.map((window) => [`chat-${window}`, { messages: storedChat(), documentIds: [LOG, "contract"], window }])),
  ...Object.fromEntries([40_000, 128_000].map((window) => [`tools-${window}`, { messages: [{ role: "user", text: "Read the log." }], documentIds: [LOG], window, tools: true }])),
  // A document left out of the question: its stored round and the answer that used it.
  unlisted: {
    messages: [{ role: "user", text: "What does old.log say?" }, turn(read("o1", 1, 120, OLD, "old.log")), { role: "assistant", text: `old.log says ${prose(5, 2_000)}`, usedDocumentIds: [OLD] }, { role: "user", text: "And app.log?" }],
    documentIds: [LOG],
    window: 64_000,
    tools: true,
  },
  // A document missing at planning, dropped.
  missing: {
    messages: [{ role: "user", text: "Earlier question" }, { role: "assistant", text: `Earlier answer. ${prose(7, 4_000)}`, usedDocumentIds: [GONE] }, { role: "user", text: "Read it all." }],
    documentIds: [GONE, LOG],
    window: 64_000,
    tools: true,
    more: { onMissingDocuments: "drop" },
  },
  // Turns that say which files came with them.
  attachments: {
    messages: [{ role: "user", text: "Look at the log.", attachments: [LOG] }, { role: "assistant", text: "Read it." }, { role: "user", text: "Now the contract.", attachments: ["contract", GONE] }],
    documentIds: [LOG, "contract"],
    window: 64_000,
    tools: true,
  },
};

async function bodies(scenario: Scenario): Promise<string> {
  const files = await library();
  const model = fakeModel(scenario.tools ? [reader()] : [says("The answer.")], { contextTokens: scenario.window, outputTokens: 0 });
  const units = RECORD ? {} : { [unitsModule.UNITS]: unitsModule.UNITS_0_99_16 };
  await askWithFiles({ files, model, documentIds: scenario.documentIds, messages: scenario.messages, ...scenario.more, ...units } as AskOptions);
  return JSON.stringify(model.requests);
}

describe("u8-u13 off (UNITS_0_99_16)", () => {
  it("sends the bytes of the 0.99.16 build f906430 on chats, tool loops, removed files and attachments", { timeout: 120_000 }, async () => {
    const got: Record<string, string> = {};
    for (const [name, scenario] of Object.entries(SCENARIOS)) got[name] = await bodies(scenario);
    if (BODIES) for (const [name, body] of Object.entries(got)) writeFileSync(`${BODIES}/${name}.json`, body);
    const digests = Object.fromEntries(Object.entries(got).map(([name, body]) => [name, digest(body)]));
    if (RECORD) {
      writeFileSync(FIXTURE, `${JSON.stringify(digests, null, 1)}\n`);
      return;
    }
    // The scenarios cover what they are meant to: tool results, the removed and missing documents, the attachments.
    expect((JSON.parse(got["tools-40000"]!) as unknown[]).length).toBeGreaterThan(2);
    expect(got["tools-40000"]).toContain("past the end of the file");
    expect(got.unlisted).toContain("old.log");
    expect(got.missing).toContain("Earlier answer.");
    // With u13 off no turn says which files came with it.
    expect(got.attachments).not.toContain("Attached with this message");
    const golden = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, { sha256: string; length: number }>;
    expect(Object.keys(digests)).toEqual(Object.keys(golden));
    for (const name of Object.keys(SCENARIOS)) expect(digests[name], name).toEqual(golden[name]);
  });
});
