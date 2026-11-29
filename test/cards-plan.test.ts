// u9 (E4, decision 93): the cards of searched files, the tool guide and the declarations are counted
// when the request is planned. Cards that do not fit are shortened in steps (first lines 25 -> 10 ->
// 5, outline 40 -> 10 -> 0); when even the shortest do not fit, a clear error before any request.
// The card hook (decision 79) is called once per card, and its fields are shortened after it, never
// grown. With u9 off, the cards of the 0.99.16 build (60 logs on 128K: a request the window refuses).
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, estimateTokens, MemoryDocumentStore, type AskOptions, type CardContext, type ModelRequest } from "llm-large-files";
import { renderCard, cardParts } from "../src/plan.js";
import { UNITS, UNITS_0_99_16, type Units } from "../src/units.js";
import { fakeModel, httpError, serviceLog, says, utf8 } from "./fake-model.js";

const WINDOW = 128_000;

async function logs(count: number) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  const ids: string[] = [];
  for (let i = 0; i < count; i++) ids.push((await files.ingest({ id: `log-${i}`, name: `service-${i}.log`, bytes: utf8(serviceLog(3_000 + i)) })).id);
  return { files, ids };
}

const sizeOf = (request: ModelRequest) => estimateTokens(JSON.stringify({ system: request.system, messages: request.messages, tools: request.tools }));
/** First lines shown by each card of the request's system text and first turn. */
const headLines = (request: ModelRequest) => {
  const text = JSON.stringify(request.messages);
  return [...text.matchAll(/First lines:((?:\\n {2}\d+\|[^\\]*)+)/g)].map((found) => found[1]!.split("\\n").filter(Boolean).length);
};

async function ask(count: number, units?: Units, more: Partial<AskOptions> = {}) {
  const { files, ids } = await logs(count);
  // A provider that refuses a request larger than its window.
  const model = fakeModel([(request: ModelRequest) => (sizeOf(request) > WINDOW ? httpError(400, `The input token count (${sizeOf(request)}) exceeds the maximum number of tokens allowed (${WINDOW}).`) : says("The answer."))], { contextTokens: WINDOW });
  try {
    const result = await askWithFiles({ files, model, documentIds: ids, messages: [{ role: "user", text: "How many ERROR lines are in all logs?" }], ...more, ...(units ? { [UNITS]: units } : {}) } as AskOptions);
    return { result, model };
  } catch (error) {
    return { error: error as Error, model };
  }
}

describe("cards counted and shortened in the plan (u9, E4)", () => {
  it("answers 60 searched logs on 128K with shorter cards; u9 off is refused", { timeout: 60_000 }, async () => {
    const off = await ask(60, UNITS_0_99_16);
    expect(off.error).toBeDefined();
    const on = await ask(60);
    expect(on.error).toBeUndefined();
    expect(on.result!.answered).toBe(true);
    const first = on.model.requests[0]!;
    expect(sizeOf(first)).toBeLessThanOrEqual(WINDOW);
    const heads = headLines(first);
    expect(heads).toHaveLength(60);
    expect(Math.max(...heads)).toBeLessThanOrEqual(10);
  });

  it("throws a clear error before any request when even the shortest cards do not fit", { timeout: 60_000 }, async () => {
    const { error, model } = await ask(200);
    expect(error?.message).toMatch(/^200 files' cards need about [\d,]+ tokens even at their shortest, and the request has room for [\d,]+/);
    expect(model.requests).toHaveLength(0);
  });

  it("calls the card hook once per card, and shortens what it returned", { timeout: 60_000 }, async () => {
    const seen: string[] = [];
    const onCard = (context: CardContext) => {
      seen.push(String(context.documentId));
      return { result: { ...context.result, first_lines: String(context.result.first_lines).replaceAll("ERROR", "E****") } };
    };
    const { result, model } = await ask(60, undefined, { onCard });
    expect(result!.answered).toBe(true);
    expect(seen).toHaveLength(60);
    expect(new Set(seen).size).toBe(60);
    const first = model.requests[0]!;
    expect(JSON.stringify(first.messages)).not.toContain("| ERROR");
    expect(Math.max(...headLines(first))).toBeLessThanOrEqual(10);
  });

  it("renders the cards of 0.99.16 at the default caps", async () => {
    const { files, ids } = await logs(1);
    const meta = (await files.getMeta(ids[0]!))!;
    const lines = serviceLog(3_000).split("\n").slice(0, 25);
    const parts = cardParts(meta, lines);
    expect(renderCard(meta, parts, false, "offered", undefined, { head: 25, outline: 40 })).toBe(renderCard(meta, parts));
    expect(renderCard(meta, parts, false, "offered", undefined, { head: 5, outline: 0 }).length).toBeLessThan(renderCard(meta, parts).length);
  });
});
