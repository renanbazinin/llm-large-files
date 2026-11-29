// 0.99.17 review G4: after a refusal, u9's makeRoom must not shorten the last round (the results the
// refused request carried, which the model has not seen) when the request fits without that.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type ModelMessage } from "llm-large-files";
import { UNITS, UNITS_0_99_16, type Units } from "../src/units.js";
import { calls, fakeModel, httpError, says, serviceLog, utf8 } from "./fake-model.js";

const shape = (messages: ModelMessage[]) => messages.flatMap((m) => (m.role === "tools" ? [m.answers.map((a) => (a.result.dropped === true ? "S" : `${(a.call.args as { start_line: number }).start_line}-${(a.call.args as { end_line: number }).end_line}`)).join(",")] : [])).join(" | ");

async function run(units: Units | undefined, script?: (log: string) => unknown[]) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  const log = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(5_000)) });
  const read = (id: string, s: number, e: number) => calls([{ id, name: "read_document", args: { document_id: log.id, start_line: s, end_line: e } }], { usage: { inputTokens: 1, outputTokens: 1 } });
  const model = fakeModel((script?.(log.id) ?? [read("a", 1, 200), read("b", 201, 400), read("c", 401, 600), httpError(413, "Request too large"), says("Done.")]) as Parameters<typeof fakeModel>[0]);
  const big = "Context paragraph. ".repeat(4_000);
  const result = await askWithFiles({
    files, model, documentIds: [log.id],
    messages: [{ role: "user", text: `${big}\nWhat happened?` }],
    budget: { contextTokens: 60_000, inlineTokens: 1_000, reservedTokens: 2_000, toolResultCharacters: 24_000, mapChunkTokens: 5_000 },
    ...(units ? { [UNITS]: units } : {}),
  } as Parameters<typeof askWithFiles>[0]);
  return { model, result };
}

describe("makeRoom after a refusal (G4)", () => {
  it("keeps the last round's results whole when the request fits without shortening them", { timeout: 60_000 }, async () => {
    const old = await run(UNITS_0_99_16);
    const now = await run({ ...UNITS_0_99_16, u9: true });
    const all = await run(undefined);
    expect(old.result.answered).toBe(true);
    expect(now.result.answered).toBe(true);
    expect(old.model.requests.map((r) => shape(r.messages))[4]!.split(" | ").at(-1)).toBe("401-600");
    for (const each of [now, all]) {
      const shapes = each.model.requests.map((r) => shape(r.messages));
      expect(shapes[4]!.split(" | ").at(-1)).toBe("401-600");
      // Something older was shortened: the refusal said the estimate was too low.
      expect(shapes[4]).toContain("S");
    }
  });

  it("shortens the last round too when nothing else is left to shorten", { timeout: 60_000 }, async () => {
    const { model, result } = await run({ ...UNITS_0_99_16, u9: true }, (id) => [
      calls([{ id: "a", name: "read_document", args: { document_id: id, start_line: 1, end_line: 200 } }], { usage: { inputTokens: 1, outputTokens: 1 } }),
      httpError(413, "Request too large"),
      says("Done."),
    ]);
    expect(result.answered).toBe(true);
    expect(shape(model.requests[2]!.messages)).toBe("S");
  });
});
