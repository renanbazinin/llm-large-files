// `limits.answerWithinMs` (LOOP-7, E23, 0.99.17): a soft deadline. At the deadline less a reserve
// (a quarter of it, at least 5 s, at most half), no new tool turn, whole-file read, part or merge
// starts; a read answers from the notes it has, in today's `notes_only` shape, and names the parts
// it did not read ("not read: no time left", `Evidence.skippedParts`, never `failedParts`); a part
// still waiting for a turn gives up; then the answer's request runs, its retries bounded by the
// signal only. Time is a test clock here (the internal `CLOCK` option); evals never set it.
//
// Measured on 0.99.15 (probes/load/deadline.mjs): an app's AbortSignal.timeout(4000) on a 30-part
// read paid for 16 part requests, then ended with no text and no tool turn kept.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskEvent, type AskOptions, type AskResult, type GenerateText, type ModelAdapter } from "llm-large-files";
import { calls, fakeModel, httpError, says, serviceLog, utf8 } from "./fake-model.js";
import { CLOCK, deadlineOf, reserveOf, SYSTEM_CLOCK, type Clock } from "../src/deadline.js";

/** A clock whose time moves only when every timer before the next one has run: what each test waits on. */
function testClock() {
  let time = 0;
  let order = 0;
  let timers: Array<{ at: number; order: number; run: () => void }> = [];
  const clock: Clock = {
    now: () => time,
    after(ms, run) {
      const timer = { at: time + Math.max(0, ms), order: order++, run };
      timers.push(timer);
      return () => { timers = timers.filter((other) => other !== timer); };
    },
  };
  const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const stop = () => {
      cancel();
      reject(signal!.reason);
    };
    const cancel = clock.after(ms, () => {
      signal?.removeEventListener("abort", stop);
      resolve();
    });
    signal?.addEventListener("abort", stop, { once: true });
  });
  /** Runs `work` to its end: lets it settle, then moves the time to the next timer, and again. */
  async function drive<T>(work: Promise<T>): Promise<T> {
    let done = false;
    work.then(() => { done = true; }, () => { done = true; });
    while (!done) {
      for (let turn = 0; turn < 25 && !done; turn++) await new Promise((resolve) => setImmediate(resolve));
      if (done || timers.length === 0) continue;
      timers.sort((left, right) => left.at - right.at || left.order - right.order);
      const at = timers[0]!.at;
      time = Math.max(time, at);
      // Every timer due now, in the order they were set.
      const due = timers.filter((timer) => timer.at <= at);
      timers = timers.filter((timer) => timer.at > at);
      for (const timer of due) timer.run();
    }
    return work;
  }
  return { clock, sleep, drive, now: () => time };
}

async function bigLog(more: { maxConcurrentModelRequests?: number } = {}) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { contextTokens: 400_000, inlineTokens: 1_000, mapChunkTokens: 15_000 }, ...more });
  const meta = await files.ingest({ name: "big.log", bytes: utf8(serviceLog(6_000)) });
  return { files, meta };
}

type Run = { result: AskResult; events: AskEvent[]; parts: number; partsAt: number[]; endedAt: number };

/** One question that reads big.log whole, each part taking 1 s of the test clock. */
async function timeline(answerWithinMs: number | undefined, more: { model?: (inner: ModelAdapter) => ModelAdapter; maxConcurrentModelRequests?: number; retry?: AskOptions["retry"] } = {}): Promise<Run> {
  const { files, meta } = await bigLog(more.maxConcurrentModelRequests !== undefined ? { maxConcurrentModelRequests: more.maxConcurrentModelRequests } : {});
  const { clock, sleep, drive, now } = testClock();
  let parts = 0;
  const partsAt: number[] = [];
  const generateText: GenerateText = async ({ signal }) => {
    parts++;
    partsAt.push(now());
    await sleep(1_000, signal);
    return "- (L12) ERROR worker-3 timeout";
  };
  const inner = fakeModel([calls([{ id: "w", name: "analyze_whole_document", args: { document_id: meta.id, task: "Timeline of errors" } }]), says("Timeline: worker-3 timed out.")], { generateText });
  const model = more.model ? more.model(inner) : inner;
  const events: AskEvent[] = [];
  const options = {
    files,
    model,
    documentIds: [meta.id],
    messages: [{ role: "user" as const, text: "Timeline of errors" }],
    onEvent: (event: AskEvent) => events.push(event),
    retry: { sleep, ...more.retry },
    ...(answerWithinMs !== undefined ? { limits: { answerWithinMs } } : {}),
    [CLOCK]: clock,
  };
  const result = await drive(askWithFiles(options as AskOptions));
  return { result, events, parts, partsAt, endedAt: now() };
}

const readOf = (run: Run) => run.result.toolTurns[0]!.calls![0]!.result as Record<string, unknown>;
const evidenceOf = (run: Run) => run.result.evidence.find((entry) => entry.tool === "analyze_whole_document")!;
const budgetNotices = (run: Run) => run.events.flatMap((event) => (event.type === "notice" && event.code === "budget_reached" ? [event.message] : []));

describe("the reserve before the deadline", () => {
  it("is a quarter, at least 5 s and at most half of it", () => {
    expect(reserveOf(4_000)).toBe(2_000);
    expect(reserveOf(12_000)).toBe(5_000);
    expect(reserveOf(60_000)).toBe(15_000);
    expect(reserveOf(8_000)).toBe(4_000);
  });
});

describe("limits.answerWithinMs", () => {
  it("is checked as the other limits are", async () => {
    const { files, meta } = await bigLog();
    const ask = (answerWithinMs: unknown) => askWithFiles({ files, model: fakeModel([says("x")]), documentIds: [meta.id], messages: [{ role: "user", text: "?" }], limits: { answerWithinMs: answerWithinMs as number } });
    await expect(ask("4000")).rejects.toThrow("limits.answerWithinMs must be a number, and is \"4000\".");
    await expect(ask(Number.NaN)).rejects.toThrow("limits.answerWithinMs must be a number, and is NaN.");
  });

  it("changes nothing when it is not set", async () => {
    const run = await timeline(undefined);
    // 29 parts and the read's answer.
    expect(run.parts).toBe(30);
    expect(run.result.answered).toBe(true);
    expect(readOf(run)).not.toHaveProperty("notes_only");
    expect(readOf(run)).not.toHaveProperty("parts_not_read");
    expect(budgetNotices(run)).toEqual([]);
    expect(evidenceOf(run).skippedParts).toBeUndefined();
    // As far off as Infinity: no deadline either.
    const endless = await timeline(Number.POSITIVE_INFINITY);
    expect(endless.parts).toBe(30);
    expect(readOf(endless)).toEqual(readOf(run));
  });

  it("answers within 4 s from the parts read in the first 2 s, and names the others", async () => {
    const run = await timeline(4_000);
    // The cut-off is at 2 s (4 s less a reserve of 2 s): 2 rounds of 4 parts.
    expect(run.parts).toBe(8);
    expect(run.partsAt.every((at) => at < 2_000)).toBe(true);
    expect(run.result.answered).toBe(true);
    expect(run.result.text).toBe("Timeline: worker-3 timed out.");
    const read = readOf(run);
    // Today's shape of a read that answers from its notes, so later questions know it.
    expect(read).toMatchObject({ parts_read: 29, notes_only: true, parts_not_read: 21 });
    expect(read).not.toHaveProperty("parts_that_failed");
    expect(String(read.note)).toContain("21 of the 29 parts were not read: no time left");
    expect(String(read.note)).not.toContain("could not be read");
    const evidence = evidenceOf(run);
    expect(evidence.failedParts).toBeUndefined();
    expect(evidence.skippedParts!.length).toBeGreaterThan(0);
    expect(budgetNotices(run)).toEqual(["No more tools: the question is near its time limit, so the answer is written from what was found."]);
    // The answer's request is the next request: no more tools, no merge.
    const purposes = run.events.flatMap((event) => (event.type === "request.start" && event.role !== "reader" ? [event.purpose] : []));
    expect(purposes).toEqual(["turn", "closing"]);
    expect(run.endedAt).toBeLessThanOrEqual(4_000);
    // No document text in the notice.
    expect(JSON.stringify(run.events.filter((event) => event.type === "notice"))).not.toContain("worker-3");
  });

  it("answers within 12 s from 7 s of parts", async () => {
    const run = await timeline(12_000);
    // The cut-off is at 7 s: 7 rounds of 4 parts, and the last part is not read.
    expect(run.parts).toBe(28);
    expect(readOf(run)).toMatchObject({ notes_only: true, parts_not_read: 1 });
    expect(evidenceOf(run).skippedParts).toHaveLength(1);
    expect(run.result.answered).toBe(true);
    expect(run.endedAt).toBeLessThanOrEqual(12_000);
  });

  it("gives up a part still waiting for a turn at the cut-off", async () => {
    // One turn for the library: parts wait. The cut-off is at 1.5 s (3 s less 1.5 s).
    const run = await timeline(3_000, { maxConcurrentModelRequests: 1 });
    expect(run.parts).toBe(2);
    expect(readOf(run)).toMatchObject({ notes_only: true, parts_not_read: 27 });
    expect(run.result.answered).toBe(true);
  });

  it("keeps the answer's request trying past the deadline, bounded by the signal only", async () => {
    let refused = 0;
    const run = await timeline(4_000, {
      model: (inner) => ({
        ...inner,
        send: async (request, hooks) => {
          // The answer's request is refused twice with a 429 that names no wait.
          if (request.toolChoice === "none" && refused < 2) {
            refused++;
            throw httpError(429, "Resource exhausted");
          }
          return inner.send(request, hooks);
        },
      }),
    });
    expect(refused).toBe(2);
    expect(run.result.answered).toBe(true);
    // Its waits (2 s, then 4 s at the jitter's top) went past the deadline, and were made.
    expect(run.endedAt).toBeGreaterThan(4_000);
  });

  it("stops a read that lists items alike, and names the parts it did not read", async () => {
    const { files, meta } = await bigLog();
    const { clock, sleep, drive } = testClock();
    const generateText: GenerateText = async ({ signal }) => {
      await sleep(1_000, signal);
      return "NOTHING RELEVANT";
    };
    const model = fakeModel([calls([{ id: "w", name: "analyze_whole_document", args: { document_id: meta.id, task: "Errors", output: "items" } }]), says("No errors found in what was read.")], { generateText });
    const result = await drive(askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "Errors?" }], limits: { answerWithinMs: 4_000 }, [CLOCK]: clock } as AskOptions));
    const read = result.toolTurns[0]!.calls![0]!.result;
    expect(read).toMatchObject({ parts_read: 29, parts_not_read: 21 });
    expect(read).not.toHaveProperty("parts_failed");
    expect(String(read.note)).toContain("21 parts were not read: no time left");
    expect(result.evidence.find((entry) => entry.tool === "analyze_whole_document")!.skippedParts).toHaveLength(21);
    expect(result.answered).toBe(true);
  });

  it("refuses a whole-file read asked for past the cut-off", async () => {
    const { files, meta } = await bigLog();
    const { clock, drive, sleep } = testClock();
    // The tool turn itself takes 3 s, past the cut-off at 2 s: the read it asks for is not started.
    let first = true;
    const inner = fakeModel([calls([{ id: "w", name: "analyze_whole_document", args: { document_id: meta.id, task: "Errors" } }]), says("From what I have.")], { generateText: async () => "x" });
    const model: ModelAdapter = { ...inner, send: async (request, hooks) => { if (first) { first = false; await sleep(3_000); } return inner.send(request, hooks); } };
    const result = await drive(askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "Errors?" }], limits: { answerWithinMs: 4_000 }, [CLOCK]: clock } as AskOptions));
    expect(result.toolTurns[0]!.calls![0]!.result.error).toBe("Not run: no time is left for a whole-file read of big.log: the answer is due soon. Answer from what you have.");
    expect(result.answered).toBe(true);
  });
});

// Review round 1 of 0.99.17 (G39, G42, G43): merges after the cut-off, parts that gave up waiting
// told as failed requests, and a far cut-off with the system clock.
describe("limits.answerWithinMs: merges, queued parts and far cut-offs", () => {
  it("starts no merge from the cut-off, in a round that began before it (G39)", async () => {
    const { files, meta } = await bigLog();
    const { clock, sleep, drive, now } = testClock();
    const partsAt: number[] = [];
    const mergesAt: number[] = [];
    // Notes this large make a merge round of 15 batches: more than the 4 merges made at once.
    const bigNotes = Array.from({ length: 400 }, (_, i) => `- (L12) ERROR worker-3 timeout number ${i}`).join("\n");
    const generateText: GenerateText = async ({ prompt, signal }) => {
      const merge = String(prompt).includes("<notes>");
      (merge ? mergesAt : partsAt).push(now());
      await sleep(1_000, signal);
      return merge ? "- (L12) ERROR worker-3 timeout (merged)" : bigNotes;
    };
    const model = fakeModel([calls([{ id: "w", name: "analyze_whole_document", args: { document_id: meta.id, task: "Timeline of errors" } }]), says("Timeline.")], { generateText });
    const cutoff = 13_500 - reserveOf(13_500);
    const result = await drive(askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "Timeline of errors" }], retry: { sleep }, limits: { answerWithinMs: 13_500 }, [CLOCK]: clock } as AskOptions));
    expect(partsAt.every((at) => at < cutoff)).toBe(true);
    expect(mergesAt.length).toBeGreaterThan(0);
    expect(mergesAt.filter((at) => at >= cutoff)).toEqual([]);
    expect(result.toolTurns[0]!.calls![0]!.result).toMatchObject({ notes_only: true });
    expect(result.answered).toBe(true);
  });

  it("does not tell a part that gave up waiting for a turn as a reader request that failed (G42)", async () => {
    const run = await timeline(3_000, { maxConcurrentModelRequests: 1 });
    expect(run.parts).toBe(2);
    const starts = run.events.filter((event) => event.type === "request.start" && event.role === "reader");
    const errors = run.events.filter((event) => event.type === "request.end" && event.outcome === "error");
    expect(starts).toHaveLength(run.parts);
    expect(errors).toEqual([]);
    // Each request.start has its request.end.
    const ended = new Set(run.events.flatMap((event) => (event.type === "request.end" ? [event.requestId] : [])));
    expect(starts.every((event) => event.type === "request.start" && ended.has(event.requestId))).toBe(true);
  });

  it("starts a chat request's events when it has its turn, not while it waits for one (G42)", async () => {
    const { files, meta } = await bigLog({ maxConcurrentModelRequests: 1 });
    const note = await files.ingest({ name: "note.txt", bytes: utf8("The meeting moved to Tuesday.\n") });
    const { clock, sleep, drive } = testClock();
    // The first question holds the one turn for 3 s; the second waits for it.
    const slow = (text: string, ms: number): ModelAdapter => {
      const inner = fakeModel([says(text)]);
      return { ...inner, send: async (request, hooks) => { await sleep(ms); order.push(`${text} sent`); return inner.send(request, hooks); } };
    };
    const order: string[] = [];
    const tell = (who: string) => (event: AskEvent) => { if (event.type === "request.start" || event.type === "request.end") order.push(`${who} ${event.type}`); };
    const first = askWithFiles({ files, model: slow("Errors.", 3_000), documentIds: [meta.id], messages: [{ role: "user", text: "Errors?" }], onEvent: tell("first"), [CLOCK]: clock } as AskOptions);
    const second = askWithFiles({ files, model: slow("Tuesday.", 1_000), documentIds: [note.id], messages: [{ role: "user", text: "When?" }], onEvent: tell("second"), [CLOCK]: clock } as AskOptions);
    await drive(Promise.all([first, second]));
    // The second request is told of once the first gave its turn back, not while it waited.
    expect(order.indexOf("second request.start")).toBeGreaterThan(order.indexOf("Errors. sent"));
    expect(order.indexOf("second request.start")).toBeLessThan(order.indexOf("Tuesday. sent"));
    expect(order.filter((entry) => entry.endsWith("request.end"))).toHaveLength(2);
  });

  it("does not abort the deadline's signal while a far cut-off is still ahead (G43)", async () => {
    const deadline = deadlineOf({}, Number.MAX_SAFE_INTEGER, SYSTEM_CLOCK)!;
    const signal = deadline.signal;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(deadline.passed()).toBe(false);
    expect(signal.aborted).toBe(false);
  });

  it("re-arms a cut-off past the longest timer until it comes (G43)", async () => {
    let time = 0;
    const set: number[] = [];
    let pending: (() => void) | undefined;
    const clock: Clock = { now: () => time, after(ms, run) { set.push(ms); pending = run; return () => { pending = undefined; }; } };
    const longest = 2 ** 31 - 1;
    const deadline = deadlineOf({}, longest * 3, clock)!;
    const signal = deadline.signal;
    expect(set).toEqual([longest]);
    time += longest;
    pending!();
    expect(signal.aborted).toBe(false);
    while (!signal.aborted) {
      time += set[set.length - 1]!;
      pending!();
    }
    expect(time).toBe(deadline.cutoff);
    expect(set.every((ms) => ms <= longest)).toBe(true);
  });

  it("reads every part with maxConcurrentModelRequests and answerWithinMs: Number.MAX_SAFE_INTEGER (G43)", async () => {
    const { files, meta } = await bigLog({ maxConcurrentModelRequests: 1 });
    let parts = 0;
    const generateText: GenerateText = async () => {
      parts++;
      await new Promise((resolve) => setTimeout(resolve, 1));
      return "- (L12) ERROR worker-3 timeout";
    };
    const model = fakeModel([calls([{ id: "w", name: "analyze_whole_document", args: { document_id: meta.id, task: "Timeline of errors" } }]), says("Timeline: worker-3 timed out.")], { generateText });
    const result = await askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "Timeline of errors" }], limits: { answerWithinMs: Number.MAX_SAFE_INTEGER } });
    const read = result.toolTurns[0]!.calls![0]!.result as Record<string, unknown>;
    expect(read).not.toHaveProperty("parts_not_read");
    expect(read).not.toHaveProperty("notes_only");
    // 29 parts and the answer of the read.
    expect(parts).toBe(30);
  });
});
