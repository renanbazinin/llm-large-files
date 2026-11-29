// A limit on the model requests of a library (LOOP-8, E18-E21, 0.99.17): every chat request and
// every part read of every question of a library takes a turn (`maxConcurrentModelRequests`),
// the questions served in turn, a request waiting out a retry holds none, and a whole-file read
// reads `wholeReadConcurrency` parts at once.
//
// Measured on 0.99.15 (probes/load/fanout.mjs, a provider that takes 6 at once and answers 429
// past that): two questions with two whole reads each sent 147-153 requests, 106-111 refused, and
// 22-24 of the 60 parts were not read. With a limit of 6 per library: 64 sent, 0 refused, 0 lost.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type GenerateText, type LargeFilesOptions, type ModelAdapter } from "llm-large-files";
import { calls, fakeModel, httpError, says, serviceLog, utf8 } from "./fake-model.js";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A provider that takes `quota` requests at once and refuses the others with a 429 that names no wait. */
function provider(quota: number, latencyMs: number) {
  const seen = { sent: 0, refused: 0, inFlight: 0, peak: 0 };
  const run = async <T>(work: () => Promise<T> | T): Promise<T> => {
    seen.sent++;
    if (seen.inFlight >= quota) {
      seen.refused++;
      throw httpError(429, "Resource exhausted");
    }
    seen.inFlight++;
    seen.peak = Math.max(seen.peak, seen.inFlight);
    try {
      await wait(latencyMs);
      return await work();
    } finally {
      seen.inFlight--;
    }
  };
  return { seen, run };
}

async function twoLogs(more: Partial<LargeFilesOptions> = {}) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { contextTokens: 200_000, inlineTokens: 1_000, mapChunkTokens: 15_000 }, ...more });
  const a = await files.ingest({ name: "a.log", bytes: utf8(serviceLog(3_000)) });
  const b = await files.ingest({ name: "b.log", bytes: utf8(serviceLog(3_000)) });
  return { files, a, b };
}

/** A question that reads both logs whole in one turn, against `run`. */
function wholeReads(files: Awaited<ReturnType<typeof twoLogs>>["files"], a: { id: string }, b: { id: string }, run: <T>(work: () => Promise<T> | T) => Promise<T>, tag: string, extra: object = {}) {
  const generateText: GenerateText = () => run(async () => "NOTHING RELEVANT");
  const inner = fakeModel([
    calls([
      { id: `${tag}a`, name: "analyze_whole_document", args: { document_id: a.id, task: "List every error with its time." } },
      { id: `${tag}b`, name: "analyze_whole_document", args: { document_id: b.id, task: "List every error with its time." } },
    ]),
    says("Done."),
  ], { generateText, id: `m${tag}` });
  const model: ModelAdapter = { ...inner, send: (request, hooks) => run(() => inner.send(request, hooks)) };
  return askWithFiles({ files, model, documentIds: [a.id, b.id], messages: [{ role: "user", text: "Timeline of errors in both logs" }], limits: { wholeReadsPerQuestion: 2 }, ...extra });
}

const unread = (result: { toolTurns: Array<{ calls?: Array<{ result?: unknown }> }> }) => result.toolTurns.flatMap((turn) => turn.calls ?? [])
  .map((call) => JSON.stringify(call.result).match(/(\d+) of (\d+) parts could not be read/))
  .filter(Boolean)
  .reduce((sum, match) => sum + Number(match![1]), 0);

describe("maxConcurrentModelRequests", () => {
  it("is checked as the other limits of a library are", () => {
    const store = new MemoryDocumentStore();
    expect(() => createLargeFiles({ requireOwner: false, store, maxConcurrentModelRequests: "6" as never })).toThrow(TypeError);
    expect(() => createLargeFiles({ requireOwner: false, store, maxConcurrentModelRequests: Number.NaN })).toThrow("maxConcurrentModelRequests must be a number, and is NaN");
    expect(() => createLargeFiles({ requireOwner: false, store, maxConcurrentModelRequests: Number.POSITIVE_INFINITY })).not.toThrow();
  });

  it("is counted in stats(), zeros without a limit", () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    expect(files.stats().modelRequests).toEqual({ active: 0, waiting: 0, waitedMs: 0 });
    expect(createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), maxConcurrentModelRequests: 4 }).stats().modelRequests).toEqual({ active: 0, waiting: 0, waitedMs: 0 });
  });

  it("sends each request once to a provider that takes 6 at once: 64 sent, none refused, no part lost", async () => {
    const { files, a, b } = await twoLogs({ maxConcurrentModelRequests: 6 });
    const { seen, run } = provider(6, 5);
    const results = await Promise.all([wholeReads(files, a, b, run, "1"), wholeReads(files, a, b, run, "2")]);
    expect(seen).toMatchObject({ sent: 64, refused: 0 });
    expect(seen.peak).toBeLessThanOrEqual(6);
    for (const result of results) {
      expect(result.answered).toBe(true);
      expect(unread(result)).toBe(0);
    }
    expect(files.stats().modelRequests).toMatchObject({ active: 0, waiting: 0 });
    expect(files.stats().modelRequests!.waitedMs).toBeGreaterThan(0);
  });

  it("lets a question that is stopped while it waits leave the queue", async () => {
    const { files, a, b } = await twoLogs({ maxConcurrentModelRequests: 1 });
    const { run } = provider(6, 30);
    const first = wholeReads(files, a, b, run, "1");
    const stop = new AbortController();
    const second = wholeReads(files, a, b, run, "2", { signal: stop.signal });
    await vi_waitFor(() => files.stats().modelRequests!.waiting > 0);
    stop.abort(new Error("the user left"));
    await expect(second).rejects.toThrow("the user left");
    await first;
    expect(files.stats().modelRequests).toMatchObject({ active: 0, waiting: 0 });
  });

  it("holds no turn while a request waits out a retry", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), maxConcurrentModelRequests: 1 });
    const note = await files.ingest({ name: "note.txt", bytes: utf8("The meeting moved to Tuesday.\n") });
    let releaseWait!: () => void;
    const waiting = new Promise<void>((resolve) => { releaseWait = resolve; });
    let refused = false;
    const order: string[] = [];
    const busyOnce: ModelAdapter = {
      ...fakeModel([says("Tuesday.")]),
      send: async (request, hooks) => {
        if (!refused) {
          refused = true;
          order.push("refused");
          throw httpError(503, "busy");
        }
        order.push("busy question answered");
        return fakeModel([says("Tuesday.")]).send(request, hooks);
      },
    };
    const first = askWithFiles({ files, model: busyOnce, documentIds: [note.id], messages: [{ role: "user", text: "When?" }], retry: { sleep: () => waiting } });
    await vi_waitFor(() => refused);
    // The first question waits out its retry: the second gets the one turn meanwhile.
    const second = await askWithFiles({ files, model: { ...fakeModel([says("Tuesday too.")]), send: async (request, hooks) => { order.push("other question answered"); return fakeModel([says("Tuesday too.")]).send(request, hooks); } }, documentIds: [note.id], messages: [{ role: "user", text: "When?" }] });
    expect(second.text).toBe("Tuesday too.");
    releaseWait();
    expect((await first).text).toBe("Tuesday.");
    expect(order).toEqual(["refused", "other question answered", "busy question answered"]);
  });

  it("changes nothing when it is not set", async () => {
    const { files, a, b } = await twoLogs();
    const { seen, run } = provider(1_000, 1);
    const result = await wholeReads(files, a, b, run, "1");
    expect(result.answered).toBe(true);
    expect(seen.sent).toBe(32);
    expect(files.stats().modelRequests).toEqual({ active: 0, waiting: 0, waitedMs: 0 });
  });
});

describe("wholeReadConcurrency", () => {
  /** The most part reads one question had at once. */
  async function peakOf(options: { wholeReadConcurrency?: number }) {
    const { files, a } = await twoLogs();
    let inFlight = 0;
    let peak = 0;
    const generateText: GenerateText = async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await wait(2);
      inFlight--;
      return "NOTHING RELEVANT";
    };
    await askWithFiles({ files, model: fakeModel([calls([{ id: "w", name: "analyze_whole_document", args: { document_id: a.id, task: "Errors." } }]), says("Done.")], { generateText }), documentIds: [a.id], messages: [{ role: "user", text: "Errors?" }], ...options });
    return peak;
  }

  it("reads 4 parts at once by default, and the number given", async () => {
    expect(await peakOf({})).toBe(4);
    expect(await peakOf({ wholeReadConcurrency: 2 })).toBe(2);
    expect(await peakOf({ wholeReadConcurrency: 1 })).toBe(1);
  });

  it("is a number of 1 or more", async () => {
    const { files, a } = await twoLogs();
    const ask = (value: unknown) => askWithFiles({ files, model: fakeModel([says("Done.")]), documentIds: [a.id], messages: [{ role: "user", text: "Errors?" }], wholeReadConcurrency: value as number });
    await expect(ask("2")).rejects.toThrow("wholeReadConcurrency must be a number, and is \"2\".");
    await expect(ask(Number.NaN)).rejects.toThrow("wholeReadConcurrency must be a number of 1 or more, and is NaN.");
    await expect(ask(0)).rejects.toThrow("wholeReadConcurrency must be a number of 1 or more, and is 0.");
    expect(() => files.tools([a], { wholeReadConcurrency: -1 })).toThrow("wholeReadConcurrency must be a number of 1 or more, and is -1.");
  });
});

/** Waits until `check` is true, a few milliseconds at a time (vi.waitFor without its timers). */
async function vi_waitFor(check: () => boolean, ms = 5_000) {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out");
    await wait(2);
  }
}

// Review round 1 of 0.99.17 (G40): a part reader that never looks at its signal.
describe("maxConcurrentModelRequests and a part reader that ignores its signal", () => {
  it("gives the turns of a stopped question back, and the next question is answered (G40)", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { contextTokens: 200_000, inlineTokens: 1_000, mapChunkTokens: 15_000 }, maxConcurrentModelRequests: 2 });
    const log = await files.ingest({ name: "a.log", bytes: utf8(serviceLog(3_000)) });
    // Never settles and never looks at its signal (the type makes the signal optional).
    const generateText: GenerateText = () => new Promise<string>(() => {});
    const model: ModelAdapter = fakeModel([
      calls([{ id: "1", name: "analyze_whole_document", args: { document_id: log.id, task: "List every error." } }]),
      says("Done."),
    ], { generateText, id: "m1" });
    const stop = new AbortController();
    const first = askWithFiles({ files, model, documentIds: [log.id], messages: [{ role: "user", text: "Errors?" }], signal: stop.signal });
    first.catch(() => {});
    await vi_waitFor(() => files.stats().modelRequests!.active === 2);
    stop.abort(new Error("the user left"));
    await expect(first).rejects.toThrow("the user left");
    await wait(20);
    expect(files.stats().modelRequests).toMatchObject({ active: 0, waiting: 0 });
    const note = await files.ingest({ name: "note.txt", bytes: utf8("The meeting moved to Tuesday.\n") });
    const second = askWithFiles({ files, model: fakeModel([says("Tuesday.")]), documentIds: [note.id], messages: [{ role: "user", text: "When?" }] });
    const outcome = await Promise.race([second.then((result) => result.text), wait(1_000).then(() => "STUCK")]);
    expect(outcome).toBe("Tuesday.");
  });
});
