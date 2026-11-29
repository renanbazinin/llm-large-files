// 0.99.17 review G5: the E4 cards error (decision 93) as errorInfoOf tells it: a request too large
// for the model that the user can fix by asking about fewer files, not "Something went wrong", 500.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, errorInfoOf, estimateTokens, MemoryDocumentStore, type AskOptions, type ModelRequest } from "llm-large-files";
import { eventErrorOf } from "../src/events.js";
import { UNITS, UNITS_0_99_16, type Units } from "../src/units.js";
import { fakeModel, httpError, serviceLog, says, utf8 } from "./fake-model.js";

const WINDOW = 128_000;
const sizeOf = (request: ModelRequest) => estimateTokens(JSON.stringify({ system: request.system, messages: request.messages, tools: request.tools }));

async function ask(count: number, units?: Units) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  const ids: string[] = [];
  for (let i = 0; i < count; i++) ids.push((await files.ingest({ id: `log-${i}`, name: `service-${i}.log`, bytes: utf8(serviceLog(3_000 + i)) })).id);
  const model = fakeModel([(request: ModelRequest) => (sizeOf(request) > WINDOW ? httpError(400, `The input token count (${sizeOf(request)}) exceeds the maximum number of tokens allowed (${WINDOW}).`) : says("The answer."))], { contextTokens: WINDOW });
  try {
    await askWithFiles({ files, model, documentIds: ids, messages: [{ role: "user", text: "How many ERROR lines are in all logs?" }], ...(units ? { [UNITS]: units } : {}) } as AskOptions);
    return { error: undefined, model };
  } catch (error) {
    return { error, model };
  }
}

describe("the cards error as errorInfoOf tells it (G5)", () => {
  it("0.99.16 units: the window's refusal is context_overflow", { timeout: 120_000 }, async () => {
    const { error } = await ask(200, UNITS_0_99_16);
    expect(errorInfoOf(error)).toMatchObject({ code: "context_overflow", status: 413 });
  });
  it("0.99.17: a context_overflow the user can fix, told before any request", { timeout: 120_000 }, async () => {
    const { error, model } = await ask(200);
    expect(model.requests).toHaveLength(0);
    expect((error as Error).message).toMatch(/ask about fewer files at once/);
    const info = errorInfoOf(error);
    expect(info).toMatchObject({ category: "model", code: "context_overflow", status: 413, retryable: false });
    expect(info.message).toMatch(/fewer files/);
    // Its event is read the same way, without the file count or the numbers.
    const event = eventErrorOf(error);
    expect(event.kind).toBe("context_overflow");
    expect(errorInfoOf(event)).toMatchObject({ category: "model", code: "context_overflow", status: 413 });
  });
});
