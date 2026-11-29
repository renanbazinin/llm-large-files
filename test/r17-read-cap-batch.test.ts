// 0.99.17 review G15: u8's read caps (room/8 each) and u9's batch line: a turn of eight reads at
// their caps must not put the next request past 80% of the token limit, so it is not shortened.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskOptions, type ModelRequest, type ToolResult } from "llm-large-files";
import { UNITS, ALL_UNITS_ON, type Units } from "../src/units.js";
import { calls, fakeModel, says, utf8 } from "./fake-model.js";

const log = Array.from({ length: 4_000 }, (_, i) => `2026-11-29T10:${String(i % 60).padStart(2, "0")}:00Z INFO line ${i + 1} ${"payload-".repeat(40)}`).join("\n");

async function run(units: Units, readsInTurn2: number) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  const meta = await files.ingest({ id: "log", name: "app.log", bytes: utf8(log) });
  const requests: ModelRequest[] = [];
  const steps: string[] = [];
  const model = fakeModel([(request: ModelRequest) => {
    requests.push(request);
    const rounds = request.messages.filter((m) => m.role === "tools").length;
    if (request.toolChoice === "none" || rounds >= 2) return says("Done.");
    if (rounds === 0) return calls([{ id: "a", name: "read_document", args: { document_id: meta.id, start_line: 1, end_line: 600 } }]);
    return calls(Array.from({ length: readsInTurn2 }, (_, k) => ({ id: `b${k}`, name: "read_document", args: { document_id: meta.id, start_line: 601 + k * 300, end_line: 900 + k * 300 } })));
  }]);
  await askWithFiles({
    files, model, documentIds: [meta.id], messages: [{ role: "user", text: "What happened?" }],
    budget: { inlineTokens: 2_000, contextTokens: 200_000 }, limits: { toolTurns: 10 },
    onEvent: (e: { type: string; code?: string }) => { if (e.type === "notice" && e.code) steps.push(e.code); },
    [UNITS]: units,
  } as AskOptions);
  const last = requests.at(-1)!;
  const second = (last.messages.filter((m) => m.role === "tools")[1] as { answers: Array<{ result: ToolResult }> }).answers;
  const first = (last.messages.find((m) => m.role === "tools") as { answers: Array<{ result: ToolResult }> }).answers[0]!.result;
  return { firstSize: JSON.stringify(first).length, dropped: first.dropped === true, steps, secondSizes: second.map((a) => JSON.stringify(a.result).length) };
}

describe("u8 read caps and the u9 batch (G15)", () => {
  it("a turn of eight room/8 reads does not shorten older results", { timeout: 60_000 }, async () => {
    const off9 = await run({ ...ALL_UNITS_ON, u9: false }, 8);
    const six = await run(ALL_UNITS_ON, 6);
    const on = await run(ALL_UNITS_ON, 8);
    expect(off9.dropped).toBe(false);
    expect(six.dropped).toBe(false);
    expect(on.steps).not.toContain("results_shortened");
    expect(on.dropped).toBe(false);
    // The reads still grow past the tool set's own cap (u8).
    expect(Math.max(...on.secondSizes)).toBeGreaterThan(8_000);
  });
});
