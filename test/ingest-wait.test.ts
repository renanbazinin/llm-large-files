// INGEST-1 (0.99.18): an ingest that has to wait for its turn (`maxConcurrentIngests`) says so, with
// an `ingest.queued` event that gives its place in the line, and with `ingestWaitMs` it waits no
// longer than that: it leaves the line and fails as "busy", which the upload handlers answer with
// 503 and Retry-After, so that the upload can go to a server that has a turn free.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createLargeFiles, errorInfoOf, IngestError, MemoryDocumentStore, type IngestEvent } from "llm-large-files";
import { readEvents } from "llm-large-files/client";
import { createDocumentHandlers } from "llm-large-files/node";
import { Limiter } from "../src/limiter.js";
import { utf8 } from "./fake-model.js";
import { heldExtractor, until } from "./upload-server.js";

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

/** A library whose text extractor holds each file until the test lets it go. */
function held(options: { maxConcurrentIngests?: number; ingestWaitMs?: number } = {}) {
  const { state, extract } = heldExtractor();
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), extractors: { text: extract }, maxConcurrentIngests: 1, ...options });
  return { state, files };
}

const queued = (events: IngestEvent[]) => events.filter((event): event is Extract<IngestEvent, { type: "ingest.queued" }> => event.type === "ingest.queued");

describe("ingest.queued, since 0.99.18", () => {
  it("is sent once, after ingest.start, by an ingest that has to wait, with its place in the line", async () => {
    const { state, files } = held();
    const events: IngestEvent[][] = [[], [], []];
    const all = events.map((list, index) => files.ingest({ name: `f${index}.txt`, bytes: utf8(`file ${index}`), onEvent: (event) => list.push(event) }));
    await until(() => state.running === 1);
    // The first found a turn free: it says nothing of a line. The others wait, in order.
    expect(events[0]!.map((event) => event.type)).toEqual(["ingest.start"]);
    expect(events[1]!.map((event) => event.type)).toEqual(["ingest.start", "ingest.queued"]);
    expect(events[2]!.map((event) => event.type)).toEqual(["ingest.start", "ingest.queued"]);
    expect(queued(events[1]!)[0]).toMatchObject({ type: "ingest.queued", position: 1, seq: 2 });
    expect(queued(events[2]!)[0]).toMatchObject({ type: "ingest.queued", position: 2, seq: 2 });
    expect(files.stats().ingests).toEqual({ active: 1, waiting: 2 });

    state.releaseOne();
    await until(() => state.calls === 2);
    state.releaseOne();
    await until(() => state.calls === 3);
    state.releaseAll();
    await Promise.all(all);
    // Once each, whatever happens to the line after: the place is the one it joined at.
    for (const list of events.slice(1)) {
      expect(queued(list)).toHaveLength(1);
      expect(list.at(-1)!.type).toBe("ingest.finish");
      expect(list.map((event) => event.seq)).toEqual(list.map((_, index) => index + 1));
    }
    expect(queued(events[0]!)).toHaveLength(0);
  });

  it("is not sent to an ingest that is refused before it would wait", async () => {
    const { state, files } = held();
    const first = files.ingest({ name: "a.txt", bytes: utf8("a") });
    await until(() => state.running === 1);
    const events: string[] = [];
    await expect(files.ingest({ name: "empty.txt", bytes: new Uint8Array(0), onEvent: (event) => events.push(event.type) })).rejects.toThrow("empty.txt is empty.");
    expect(events).toEqual(["ingest.start", "ingest.error"]);
    state.releaseAll();
    await first;
  });
});

describe("ingestWaitMs, since 0.99.18", () => {
  it("waits without end by default, as before", async () => {
    const { state, files } = held();
    const first = files.ingest({ name: "a.txt", bytes: utf8("a") });
    const second = files.ingest({ name: "b.txt", bytes: utf8("b") });
    await until(() => state.running === 1);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(files.stats().ingests).toEqual({ active: 1, waiting: 1 });
    state.releaseOne();
    await until(() => state.calls === 2);
    state.releaseAll();
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
  });

  it("fails an ingest that waited that long as busy, with a wait, and takes it out of the line", async () => {
    const { state, files } = held({ ingestWaitMs: 60 });
    const first = files.ingest({ name: "a.txt", bytes: utf8("a") });
    await until(() => state.running === 1);
    const events: IngestEvent[] = [];
    const began = Date.now();
    const thrown = await files.ingest({ name: "b.txt", bytes: utf8("b"), onEvent: (event) => events.push(event) }).catch((error: unknown) => error);
    expect(Date.now() - began).toBeGreaterThanOrEqual(50);
    expect(IngestError.is(thrown)).toBe(true);
    expect(thrown).toMatchObject({ code: "busy", status: 503, retryAfterMs: 5_000, message: "The server is reading other files right now. Try again in a moment." });
    expect(errorInfoOf(thrown)).toMatchObject({ status: 503, retryable: true, retryAfterMs: 5_000 });
    expect(events.map((event) => event.type)).toEqual(["ingest.start", "ingest.queued", "ingest.error"]);
    expect(events.at(-1)).toMatchObject({ error: { name: "IngestError", code: "busy", status: 503 } });
    // It left the line: no turn is kept for it, and the file was never read.
    expect(files.stats().ingests).toEqual({ active: 1, waiting: 0 });
    state.releaseAll();
    await first;
    expect(state.names).toEqual(["a.txt"]);
    // The turn it did not take is free for the next one.
    const next = files.ingest({ name: "c.txt", bytes: utf8("c") });
    await until(() => state.calls === 2);
    state.releaseAll();
    await expect(next).resolves.toMatchObject({ name: "c.txt" });
    expect(files.stats().ingests).toEqual({ active: 0, waiting: 0 });
  });

  it("does not limit an ingest whose turn comes in time, nor the work it then does", async () => {
    const { state, files } = held({ ingestWaitMs: 2_000 });
    const first = files.ingest({ name: "a.txt", bytes: utf8("a") });
    const second = files.ingest({ name: "b.txt", bytes: utf8("b") });
    await until(() => state.running === 1);
    state.releaseOne();
    await until(() => state.calls === 2);
    // Its turn came: it may now work for longer than it was allowed to wait.
    await new Promise((resolve) => setTimeout(resolve, 100));
    state.releaseAll();
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
  });

  it("with 0, does not wait: an ingest that finds every turn taken fails at once", async () => {
    const { state, files } = held({ ingestWaitMs: 0 });
    // A turn free: it starts, whatever the wait.
    const first = files.ingest({ name: "a.txt", bytes: utf8("a") });
    await until(() => state.running === 1);
    await expect(files.ingest({ name: "b.txt", bytes: utf8("b") })).rejects.toMatchObject({ code: "busy", retryAfterMs: 5_000 });
    expect(files.stats().ingests).toEqual({ active: 1, waiting: 0 });
    state.releaseAll();
    await first;
  });

  it("gives a caller that leaves while it waits its own reason, not busy", async () => {
    const { state, files } = held({ ingestWaitMs: 5_000 });
    const first = files.ingest({ name: "a.txt", bytes: utf8("a") });
    await until(() => state.running === 1);
    const cancel = new AbortController();
    const waiting = files.ingest({ name: "b.txt", bytes: utf8("b"), signal: cancel.signal });
    await until(() => files.stats().ingests.waiting === 1);
    const reason = new Error("The user left.");
    cancel.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    expect(files.stats().ingests).toEqual({ active: 1, waiting: 0 });
    state.releaseAll();
    await first;
  });

  it("is checked when the library is made", () => {
    const make = (ingestWaitMs: unknown) => () => createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), ingestWaitMs: ingestWaitMs as number });
    expect(make(Number.NaN)).toThrow(RangeError);
    expect(make("30000")).toThrow(new TypeError('ingestWaitMs must be a number, and is "30000".'));
    // Infinity is the default; a time below 0 is 0; one past what a timer can wait is no limit.
    for (const fine of [Number.POSITIVE_INFINITY, -1, 0, 2 ** 40]) expect(make(fine)).not.toThrow();
  });

  it("is answered 503 with Retry-After by the upload handler, and as ingest.error on the event stream", async () => {
    const { state, extract } = heldExtractor();
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), extractors: { text: extract }, maxConcurrentIngests: 1, ingestWaitMs: 50 });
    const documents = createDocumentHandlers(files);
    server = createServer((request, response) => void documents.upload(request, response));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/upload`;
    const upload = (name: string, headers: Record<string, string> = {}) => fetch(url, { method: "POST", headers: { "X-File-Name": name, ...headers }, body: "some text" });

    const first = upload("a.txt");
    await until(() => state.running === 1);
    const refused = await upload("b.txt");
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("5");
    expect(await refused.json()).toMatchObject({ error: "The server is reading other files right now. Try again in a moment.", code: "busy" });

    // On the event stream the 200 has gone out: the page reads that it waits, then the refusal.
    const stream = await upload("c.txt", { Accept: "text/event-stream" });
    expect(stream.status).toBe(200);
    const events: IngestEvent[] = [];
    await readEvents(stream, (data) => events.push(data as IngestEvent));
    expect(events.map((event) => event.type)).toEqual(["ingest.start", "ingest.queued", "ingest.error"]);
    expect(events[1]).toMatchObject({ type: "ingest.queued", position: 1 });
    expect(events[2]).toMatchObject({ error: { status: 503, code: "busy" } });

    state.releaseAll();
    expect((await first).status).toBe(201);
  });
});

describe("Limiter.placeInLine, since 0.99.18", () => {
  it("is 0 while a slot is free, then the place a task would take", async () => {
    const limiter = new Limiter(2);
    expect(limiter.placeInLine).toBe(0);
    const one = await limiter.acquire();
    expect(limiter.placeInLine).toBe(0);
    const two = await limiter.acquire();
    expect(limiter.placeInLine).toBe(1);
    const third = limiter.acquire();
    expect(limiter.placeInLine).toBe(2);
    // A waiter that gives up leaves no place behind.
    const cancel = new AbortController();
    const fourth = limiter.acquire(cancel.signal);
    expect(limiter.placeInLine).toBe(3);
    cancel.abort(new Error("left"));
    await expect(fourth).rejects.toThrow("left");
    expect(limiter.placeInLine).toBe(2);
    one();
    (await third)();
    expect(limiter.placeInLine).toBe(0);
    two();
    expect(limiter.load).toEqual({ active: 0, waiting: 0 });
  });
});
