// LOOP-6 (E24, E25, decisions 113-114): a shown chat request whose stream is cut after its text began
// is sent again once a question, with the same body. Before it, an "answer_retried" notice says
// `discardText` and `keepChars` (the text before the cut request), then a `retry` event of reason
// "stream_cut". The text, the chips and the hider go back to where that request began; earlier
// remarks stay. The retry is one of the question's second tries, within its ceilings.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, partialResultOf, type AskEvent, type AskOptions, type ChatMessage, type ToolTurn } from "llm-large-files";
import { calls, fakeModel, says, serviceLog, utf8, type Scripted } from "./fake-model.js";
import { pageView } from "./stream-page.js";
import { CLOCK, type Clock } from "../src/deadline.js";

type Notice = Extract<AskEvent, { type: "notice" }>;
const notices = (events: AskEvent[], code?: string) => events.filter((event): event is Notice => event.type === "notice" && (code === undefined || event.code === code));
const purposes = (events: AskEvent[]) => events.filter((event) => event.type === "request.start").map((event) => (event as { purpose: string }).purpose);

/** The error an adapter throws when the reply's stream stopped on its way (status 0: retryable). */
const cutError = () => Object.assign(new Error("The model's reply was cut off on its way"), { status: 0, kind: "unreachable" });
/** A reply that streams `half` and is then cut. */
const cutter = (half: string): Scripted => (_request, _call, hooks) => {
  hooks.onText?.(half);
  return cutError();
};
const HALF = "There are 51 errors (app.log L97), mostly in worker-3 and";

async function library(extra?: string) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000 } });
  const body = serviceLog(5_000) + (extra ? `\n${extra}` : "");
  const log = await files.ingest({ name: "app.log", bytes: utf8(body) });
  return { files, log };
}
const search = (id: string, documentId: string, query = "ERROR") => ({ id, name: "search_document", args: { document_id: documentId, query, mode: "exact", max_results: 3 } });

async function ask(script: (logId: string) => Scripted[], more: Partial<AskOptions> = {}, extra?: string) {
  const { files, log } = await library(extra);
  const events: AskEvent[] = [];
  const shown: string[] = [];
  const model = fakeModel(script(log.id));
  const options: AskOptions = { files, model, documentIds: [log.id], messages: [{ role: "user", text: "Summarize the errors" }], citationMarkers: "remove", onText: (delta) => shown.push(delta), retry: { sleep: async () => {} }, onEvent: (event) => events.push(event), ...more };
  return { run: askWithFiles(options), events, shown, model, log };
}

describe("a cut answer stream is sent again once", () => {
  it("in a tool turn (118 of 124 recorded answers): the same body twice, then the answer", async () => {
    const { run, events, model } = await ask((logId) => [calls([search("c1", logId)], { usage: { inputTokens: 50_000, outputTokens: 20 } }), cutter(HALF), says("There are 51 errors (app.log L194).", { usage: { inputTokens: 51_000, outputTokens: 30 } })]);
    const result = await run;
    expect(result.text).toBe("There are 51 errors.");
    expect(result.modelText).toBe("There are 51 errors (app.log L194).");
    expect(result.answered).toBe(true);
    // The cut request and its retry are the same body.
    expect(model.requests).toHaveLength(3);
    expect(JSON.stringify(model.requests[2])).toBe(JSON.stringify(model.requests[1]));
    expect(purposes(events)).toEqual(["turn", "turn"]);
    // One notice, then the retry event, then the new text.
    const retried = notices(events, "answer_retried");
    expect(retried).toEqual([expect.objectContaining({ discardText: true, keepChars: 0, requestId: "req_2", display: "none" })]);
    const at = (predicate: (event: AskEvent) => boolean) => events.findIndex(predicate);
    const noticeAt = at((event) => event.type === "notice" && event.code === "answer_retried");
    const retryAt = at((event) => event.type === "retry");
    expect(events[retryAt]).toMatchObject({ type: "retry", requestId: "req_2", reason: "stream_cut", attempt: 1 });
    expect(noticeAt).toBeLessThan(retryAt);
    const firstNewText = events.findIndex((event, index) => index > retryAt && event.type === "text");
    expect(firstNewText).toBeGreaterThan(retryAt);
    // The chips of the cut text are gone, and the sources only they opened.
    expect(result.anchors?.map((anchor) => anchor.requestId)).toEqual(["req_2"]);
    expect(result.sources?.map((source) => source.key)).toEqual([`${result.anchors![0]!.sources[0]}`]);
    expect(result.sources?.some((source) => source.from === 97)).toBe(false);
    expect(result.anchors!.every((anchor) => anchor.at <= result.text.length)).toBe(true);
    // The cut attempt was paid: it counts as a request, by its estimate.
    expect(result.usage.requests).toBe(3);
    expect(result.usage.unmeasuredRequests).toBe(1);
    // A page that follows discardText and keepChars shows what the result holds.
    const page = pageView(events);
    expect(page.text).toBe(result.text);
    expect(page.chips).toEqual(result.anchors!.map((anchor) => anchor.at));
  });

  it("in the closing request", async () => {
    const { run, events, model } = await ask((logId) => [calls([search("c1", logId)]), calls([search("c2", logId, "WARN")]), cutter(HALF), says("51 errors (app.log L194).")], { limits: { toolTurns: 3 } });
    const result = await run;
    expect(purposes(events)).toEqual(["turn", "turn", "closing"]);
    expect(model.requests).toHaveLength(4);
    expect(JSON.stringify(model.requests[3])).toBe(JSON.stringify(model.requests[2]));
    expect(result.text).toBe("51 errors.");
    expect(notices(events, "answer_retried")).toHaveLength(1);
    expect(pageView(events).text).toBe(result.text);
  });

  it("keeps an earlier remark: keepChars is the text before the cut request", async () => {
    const { run, events } = await ask((logId) => [calls([search("c1", logId)], { text: "Looking at the errors (app.log L97)." }), cutter(HALF), says("There are 51 errors (app.log L194).")]);
    const result = await run;
    const remark = "Looking at the errors.";
    expect(result.text).toBe(`${remark}\n\nThere are 51 errors.`);
    expect(result.remarks).toEqual([{ requestId: "req_1", text: remark }]);
    expect(notices(events, "answer_retried")).toEqual([expect.objectContaining({ keepChars: remark.length, requestId: "req_2" })]);
    // The remark's chip is kept, the cut attempt's dropped, the answer's placed after the remark.
    expect(result.anchors?.map((anchor) => anchor.requestId)).toEqual(["req_1", "req_2"]);
    expect(result.anchors![0]!.at).toBeLessThanOrEqual(remark.length);
    expect(result.anchors![1]!.at).toBe(`${remark}\n\nThere are 51 errors`.length);
    expect(result.anchors!.every((anchor) => anchor.at <= result.text.length)).toBe(true);
    expect(pageView(events)).toEqual({ text: result.text, chips: result.anchors!.map((anchor) => anchor.at) });
  });

  it("with token markers: the cut attempt's tokens go, and the answer's chip is numbered after the remark's", async () => {
    const { run, events } = await ask((logId) => [calls([search("c1", logId)], { text: "Looking at the errors (app.log L97)." }), cutter(HALF), says("There are 51 errors (app.log L194).")], { citationMarkers: "token" });
    const result = await run;
    expect(result.anchors?.map((anchor) => anchor.label)).toEqual([1, 2]);
    expect(pageView(events).text).toBe(result.text);
    expect(result.anchors!.every((anchor) => anchor.at <= result.text.length)).toBe(true);
  });

  it("re-feeds the hider every round read: a citation form written in a result read in this question stays", async () => {
    // Line 5,001 of the log says "see L4-L5"; the answer quotes that form, which is a word of the file.
    const { run } = await ask((logId) => [
      calls([{ id: "r1", name: "read_document", args: { document_id: logId, start_line: 4_995, end_line: 5_001 } }]),
      cutter("The last line says (L4-L5"),
      says("The last line says (L4-L5)."),
    ], {}, "2026-11-12T08:20:50.250Z NOTE [worker-1] see L4-L5 of the runbook");
    const result = await run;
    expect(result.text).toBe("The last line says (L4-L5).");
  });

  it("under remarks \"hide\" the cut answer still comes back once, and the remark stays out", async () => {
    const { run, events } = await ask((logId) => [calls([search("c1", logId)], { text: "Looking." }), cutter(HALF), says("There are 51 errors (app.log L194).")], { remarks: "hide" });
    const result = await run;
    expect(result.text).toBe("There are 51 errors.");
    expect(notices(events).filter((event) => event.discardText).map((event) => [event.code, event.keepChars])).toEqual([["remark", 0], ["answer_retried", 0]]);
    expect(pageView(events).text).toBe(result.text);
  });
});

describe("a cut stream that is not sent again", () => {
  it("a second cut fails as today, with the retried attempt's text in the partial result", async () => {
    const { run, events } = await ask((logId) => [calls([search("c1", logId)]), cutter(HALF), cutter("There are 51")]);
    const error = await run.then(() => undefined, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(Error);
    expect(notices(events, "answer_retried")).toHaveLength(1);
    expect(partialResultOf(error)?.text).toBe("There are 51");
  });

  it("not once a question has used both of its second tries (MOST_NUDGES)", async () => {
    const { run, events, model } = await ask((logId) => [
      says("Let me search.", { finish: "malformed_call" }),
      calls([search("c1", logId)]),
      says(""),
      says("One more look.", { finish: "malformed_call" }),
      cutter(HALF),
      says("never reached"),
    ]);
    await expect(run).rejects.toThrow(/cut off/);
    expect(purposes(events)).toEqual(["turn", "nudge", "turn", "closing", "answer_again"]);
    expect(model.requests).toHaveLength(5);
    expect(notices(events, "answer_retried")).toEqual([]);
  });

  it("not when it would pass limits.requests (the cut attempt counts)", async () => {
    // Two turns made, and the answer's: with the cut attempt counted, a retry would be the fourth.
    const { run, events, model } = await ask((logId) => [calls([search("c1", logId)]), cutter(HALF), says("never reached")], { limits: { requests: 3 } });
    await expect(run).rejects.toThrow(/cut off/);
    expect(model.requests).toHaveLength(2);
    expect(notices(events, "answer_retried")).toEqual([]);
    const fits = await ask((logId) => [calls([search("c1", logId)]), cutter(HALF), says("51 errors.")], { limits: { requests: 5 } });
    expect((await fits.run).text).toBe("51 errors.");
  });

  it("not when it would pass limits.inputTokens (the cut attempt counts, and the answer's request is kept)", async () => {
    const script = (logId: string): Scripted[] => [calls([search("c1", logId)]), cutter(HALF), says("51 errors.")];
    // The sizes of the two turns, as the library estimates them (no usage reported: the estimates count).
    const sized = await ask(script);
    await sized.run;
    const [first, second] = sized.events.filter((event): event is Extract<AskEvent, { type: "request.start" }> => event.type === "request.start").map((event) => event.estimatedInputTokens!);
    // Room for the second turn and the answer's request (spent() lets it go), not for a third copy.
    const { run, model } = await ask(script, { limits: { inputTokens: first! + Math.floor(2.5 * second!) } });
    await expect(run).rejects.toThrow(/cut off/);
    expect(model.requests).toHaveLength(2);
  });

  it("not with retries: 0", async () => {
    const { run, model } = await ask((logId) => [calls([search("c1", logId)]), cutter(HALF), says("never reached")], { retry: { retries: 0, sleep: async () => {} } });
    await expect(run).rejects.toThrow(/cut off/);
    expect(model.requests).toHaveLength(2);
  });

  it("not after an error that is not retried (a 400)", async () => {
    const refused: Scripted = (_request, _call, hooks) => {
      hooks.onText?.(HALF);
      return Object.assign(new Error("bad request"), { status: 400 });
    };
    const { run, events, model } = await ask((logId) => [calls([search("c1", logId)]), refused, says("never reached")]);
    await expect(run).rejects.toThrow(/bad request/);
    expect(model.requests).toHaveLength(2);
    expect(notices(events, "answer_retried")).toEqual([]);
  });

  it("not when nothing listens to the events (onText alone): the take-back could reach no one (G30)", async () => {
    // The quick-start pattern: onText (and onActivity) only. A retry would print the cut text and the
    // retried text joined while result.text holds only the second: the question fails as in 0.99.16.
    const { files, log } = await library();
    const model = fakeModel([calls([search("c1", log.id)]), cutter("There are 51 errors, mostly in worker-3 and"), says("There are 51 errors.")]);
    const printed: string[] = [];
    const activity: string[] = [];
    const run = askWithFiles({ files, model, documentIds: [log.id], messages: [{ role: "user", text: "Summarize the errors" }], onText: (delta) => printed.push(delta), onActivity: (line) => activity.push(line), retry: { sleep: async () => {} } });
    const error = await run.then(() => undefined, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/cut off/);
    expect(model.requests).toHaveLength(2);
    expect(partialResultOf(error)?.text).toBe(printed.join(""));
    expect(activity.some((line) => /again/i.test(line))).toBe(false);
  });

  it("not when nothing listens to the events, under remarks \"hide\" either (G30)", async () => {
    const { files, log } = await library();
    const model = fakeModel([calls([search("c1", log.id)]), cutter(HALF), says("There are 51 errors.")]);
    const run = askWithFiles({ files, model, documentIds: [log.id], messages: [{ role: "user", text: "Summarize the errors" }], remarks: "hide", onText: () => {}, retry: { sleep: async () => {} } });
    await expect(run).rejects.toThrow(/cut off/);
    expect(model.requests).toHaveLength(2);
  });

  it("a cut before any text is retried as before, with no notice and not as a second try", async () => {
    const { run, events } = await ask((logId) => [calls([search("c1", logId)]), cutError(), cutter(HALF), says("51 errors.")]);
    const result = await run;
    expect(result.text).toBe("51 errors.");
    // The plain retry does not use the cut retry: the cut after text is still sent again once.
    expect(events.filter((event) => event.type === "retry").map((event) => (event as { reason?: string }).reason)).toEqual([undefined, "stream_cut"]);
  });
});

describe("a cut stream in a long chat (E24 with E2's own-work ceiling, merged 0.99.17)", () => {
  // An earlier question with 24 reads of 300 lines kept full: about 400,000 estimated tokens sent
  // again by every request. The default ceiling (no limits.inputTokens) counts this question's own
  // work only, so the cut retry is checked the same way, and is made.
  const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `${from + i}| 2026-11-20 08:${String(i % 60).padStart(2, "0")}:00 INFO worker-${(i + from) % 8} handled /api/v2/orders/${from * 31 + i} in ${(i * 17) % 900} ms`).join("\n");
  const history = (logId: string): ChatMessage[] => {
    const turn: ToolTurn = { role: "tools", version: 1, calls: Array.from({ length: 24 }, (_, k) => ({ id: `h${k}`, name: "read_document", args: { document_id: logId, start_line: 1 + k * 300, end_line: 300 + k * 300 }, result: { document: "app.log", lines: `${1 + k * 300}-${300 + k * 300}`, total_lines: 8_000, text: lines(1 + k * 300, 300 + k * 300) } })) };
    return [{ role: "user", text: "Earlier question" }, turn, { role: "assistant", text: "Earlier answer" }];
  };

  it("is sent again: its history part is not counted against the default ceiling", { timeout: 30_000 }, async () => {
    const { files, log } = await library();
    const events: AskEvent[] = [];
    const model = fakeModel([calls([search("c1", log.id)]), cutter(HALF), says("51 errors.")]);
    const result = await askWithFiles({ files, model, documentIds: [log.id], messages: [...history(log.id), { role: "user", text: "Summarize the errors" }], citationMarkers: "remove", wholeDocumentAnalysis: false, onText: () => {}, retry: { sleep: async () => {} }, onEvent: (event) => events.push(event) });
    const sizes = events.filter((event): event is Extract<AskEvent, { type: "request.start" }> => event.type === "request.start").map((event) => event.estimatedInputTokens!);
    // The first turn, the cut and its retry would pass 1M with the history counted.
    expect(sizes[0]! * 3).toBeGreaterThan(1_000_000);
    expect(result.text).toBe("51 errors.");
    expect(model.requests).toHaveLength(3);
    expect(notices(events, "answer_retried")).toHaveLength(1);
  });
});

describe("a cut answer past the soft deadline (E24 with E23, merged 0.99.17)", () => {
  it("is sent again: the answer's request runs past the deadline, and so does its one cut retry", async () => {
    // Time jumps past the cut-off once the first turn is sent: no more tools, the answer's request runs.
    let time = 0;
    const clock: Clock = { now: () => time, after: () => () => {} };
    const late = (id: string): Scripted => () => {
      time = 60_000;
      return calls([search("c1", id)]);
    };
    const { run, events, model } = await ask((id) => [late(id), cutter(HALF), says("51 errors.")], { limits: { answerWithinMs: 20_000 }, [CLOCK]: clock } as Partial<AskOptions>);
    const result = await run;
    expect(result.text).toBe("51 errors.");
    expect(notices(events, "budget_reached")).toHaveLength(1);
    expect(notices(events, "answer_retried")).toHaveLength(1);
    expect(model.requests).toHaveLength(3);
    expect(model.requests[1]!.toolChoice).toBe("none");
    expect(JSON.stringify(model.requests[2])).toBe(JSON.stringify(model.requests[1]));
  });
});
