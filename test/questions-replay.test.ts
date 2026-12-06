// LOOP-11 (0.99.18): a request that joins a running question gets what it missed. The registry
// keeps each running question's events up to `replayBytes`: a joiner gets those after its
// `afterSeq`, or every one from `run.start`, and one `run.snapshot` in their place when they are no
// longer kept. Whatever it gets, the page it draws must be the page of the request that was there
// from the start. Text events say where their delta goes (`at`).
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, createQuestionRegistry, MemoryDocumentStore, type AskEvent, type ChatMessage, type ModelReply, type ModelRequest, type QuestionAskOptions, type QuestionRegistry, type SendHooks } from "llm-large-files";
import { applyAskEvent, createRunView, type RunView } from "llm-large-files/client";
import { afterSeqOf, sseMessageOf } from "llm-large-files/node";
import { calls, fakeModel, says, serviceLog, utf8 } from "./fake-model.js";

const OWNER = "user-1";
const question = (text: string): ChatMessage[] => [{ role: "user", text }];

/** A reply that waits until `open()`. `started` resolves once its request is in. */
function held(reply: Partial<ModelReply>) {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  let enter!: () => void;
  const started = new Promise<void>((resolve) => (enter = resolve));
  const scripted = async (_request: ModelRequest, _call: number, hooks: SendHooks): Promise<Partial<ModelReply>> => {
    enter();
    await new Promise<void>((resolve, reject) => {
      hooks.signal?.addEventListener("abort", () => reject(hooks.signal!.reason), { once: true });
      void opened.then(resolve);
    });
    return reply;
  };
  return { scripted, open, started };
}

/**
 * A question that writes a remark with a citation, searches, and then waits before its answer:
 * `first` is the request that started it, with every event; `join` adds a request to it while it
 * waits, and `finish` lets it end.
 */
async function running(registryOptions: Parameters<typeof createQuestionRegistry>[0] = {}, more: Partial<QuestionAskOptions> = {}) {
  const files = createLargeFiles({ store: new MemoryDocumentStore(), requireOwner: true, budget: { inlineTokens: 1_000 } });
  const meta = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(2_000)), owner: OWNER });
  const search = { id: "c1", name: "search_document", args: { document_id: meta.id, query: "ERROR", mode: "exact", max_results: 3 } };
  const answer = held(says("Found 20 errors [[app.log:L97]]."));
  const model = fakeModel([calls([search], { text: "There are errors [[app.log:L97]]. Checking." }), answer.scripted]);
  const registry: QuestionRegistry = createQuestionRegistry(registryOptions);
  const options: QuestionAskOptions = { files, model, owner: OWNER, documentIds: [meta.id], messages: question("How many errors?"), questionId: "q-1", citationMarkers: "remove", streamText: true, ...more };
  const first: AskEvent[] = [];
  const done = registry.ask({ ...options, onEvent: (event) => void first.push(event) });
  await answer.started;
  const join = (joiner: Partial<QuestionAskOptions> = {}) => {
    const events: AskEvent[] = [];
    const result = registry.ask({ ...options, ...joiner, onEvent: (event) => void events.push(event) });
    return { events, result };
  };
  const finish = async () => {
    answer.open();
    return done;
  };
  return { registry, first, join, finish, model, options };
}

const view = (events: AskEvent[]): RunView => events.reduce(applyAskEvent, createRunView());
/** A view as two requests of one run must have it alike: without the copies each got of the result. */
const page = ({ result: _result, ...rest }: RunView) => rest;
const seqs = (events: AskEvent[]) => events.map((event) => event.seq);

describe("a request that joins a running question", () => {
  it("gets every event from run.start when it names none it has, then the ones that come", async () => {
    const run = await running();
    const before = run.first.length;
    const joiner = run.join();
    // At once, and in order: what the first request got so far.
    expect(joiner.events).toEqual(run.first);
    expect(joiner.events[0]!.type).toBe("run.start");
    expect(before).toBeGreaterThan(8);
    const result = await run.finish();
    expect((await joiner.result).text).toBe(result.text);
    expect(seqs(joiner.events)).toEqual(run.first.map((_event, index) => index + 1));
    expect(page(view(joiner.events))).toEqual(page(view(run.first)));
    expect(view(joiner.events)).toMatchObject({ status: "finished", textComplete: true, text: result.text });
    // One model question was asked, not two.
    expect(run.model.requests).toHaveLength(2);
  });

  it("gets only the events after afterSeq, and none it already has", async () => {
    const run = await running();
    const had = 5;
    const joiner = run.join({ afterSeq: had });
    expect(seqs(joiner.events)).toEqual(seqs(run.first).slice(had));
    const upToDate = run.join({ afterSeq: run.first.length, afterRunId: run.first[0]!.runId });
    expect(upToDate.events).toEqual([]);
    await run.finish();
    // A page that had the first five and reads again: the same page as one that had them all.
    expect(page(view([...run.first.slice(0, had), ...joiner.events]))).toEqual(page(view(run.first)));
    expect(seqs(upToDate.events)).toEqual(seqs(run.first).slice(-upToDate.events.length));
    expect(upToDate.events.at(-1)!.type).toBe("run.finish");
  });

  it("gets every event when the events it has are another run's", async () => {
    const run = await running();
    const joiner = run.join({ afterSeq: 5, afterRunId: "run_of_an_earlier_try" });
    expect(joiner.events).toEqual(run.first);
    await run.finish();
  });

  it("gets one run.snapshot when the registry no longer keeps what it missed, and draws the same page", async () => {
    // Room for the last few events only.
    const run = await running({ replayBytes: 600 });
    const so = view(run.first);
    const joiner = run.join();
    expect(joiner.events).toHaveLength(1);
    const snapshot = joiner.events[0] as Extract<AskEvent, { type: "run.snapshot" }>;
    expect(snapshot).toMatchObject({ type: "run.snapshot", seq: run.first.length, runId: run.first[0]!.runId, questionId: "q-1" });
    expect(snapshot.view).toEqual(so);
    expect(snapshot.view).toMatchObject({ status: "running", text: "There are errors. Checking.", textComplete: true });
    expect(snapshot.view.calls).toHaveLength(1);
    // A copy: changing it changes neither the registry's nor another joiner's.
    snapshot.view.calls.length = 0;
    expect((run.join().events[0] as typeof snapshot).view.calls).toHaveLength(1);

    // A page that had the first three events, and one that had none.
    const some = run.join({ afterSeq: 3 });
    expect(some.events.map((event) => event.type)).toEqual(["run.snapshot"]);
    // One that misses only what is still kept gets events, not a snapshot.
    const recent = run.join({ afterSeq: run.first.length - 1 });
    expect(recent.events).toEqual(run.first.slice(-1));

    const result = await run.finish();
    const drawn = view(joiner.events);
    expect(drawn).toMatchObject({ status: "finished", text: result.text, textComplete: true });
    expect(page(view([...run.first.slice(0, 3), ...some.events]))).toEqual(page(view(run.first)));
    // The events after a snapshot go on from its seq.
    expect(seqs(some.events).slice(1)).toEqual(seqs(run.first).slice(snapshot.seq));
  });

  it("keeps no events with replayBytes 0, and tells what it keeps", async () => {
    const none = await running({ replayBytes: 0 });
    expect(none.registry.stats().replayBytes).toBe(0);
    expect(none.join().events.map((event) => event.type)).toEqual(["run.snapshot"]);
    await none.finish();

    const some = await running();
    const bytes = some.first.reduce((sum, event) => sum + Buffer.byteLength(JSON.stringify(event)), 0);
    expect(some.registry.stats()).toMatchObject({ running: 1, replayBytes: bytes });
    await some.finish();
    expect(some.registry.stats()).toMatchObject({ running: 0, replayBytes: 0 });
  });

  it("replays a text that was taken back as it happened", async () => {
    for (const replayBytes of [262_144, 600]) {
      const run = await running({ replayBytes }, { remarks: "hide" });
      const joiner = run.join();
      // The remark was shown and taken back before it joined: its page has none of it, nor its chip.
      expect(view(joiner.events)).toMatchObject({ text: "", citations: [], textComplete: true });
      if (replayBytes > 600) expect(joiner.events.some((event) => event.type === "notice" && event.discardText === true)).toBe(true);
      const result = await run.finish();
      expect(view(joiner.events).text).toBe(result.text);
      expect(result.text).toBe("Found 20 errors.");
    }
  });

  it("is detached, with what its listener threw, when the listener throws on a replayed event", async () => {
    const run = await running();
    const failing = run.registry.ask({ ...run.options, onEvent: () => { throw new Error("The page is gone."); } });
    await expect(failing).rejects.toThrow("The page is gone.");
    const result = await run.finish();
    expect(result.answered).toBe(true);
  });

  it("refuses an afterSeq that is no whole number, before any event", async () => {
    const run = await running();
    for (const bad of [-1, 1.5, Number.NaN, "3"]) {
      await expect(run.registry.ask({ ...run.options, afterSeq: bad as number })).rejects.toThrow(/^afterSeq must be a whole number of 0 or more/);
      expect(() => run.registry.askStream({ ...run.options, afterSeq: bad as number })).toThrow(TypeError);
    }
    await expect(run.registry.ask({ ...run.options, afterRunId: 7 as unknown as string })).rejects.toThrow(/^afterRunId must be a string/);
    await run.finish();
  });

  it("reads the events it missed through askStream too, and what it sends a browser holds no result", async () => {
    const run = await running({ replayBytes: 600 });
    const stream = run.registry.askStream({ ...run.options, afterSeq: 2 });
    const got: AskEvent[] = [];
    const reading = (async () => {
      for await (const event of stream) got.push(event);
    })();
    await run.finish();
    await reading;
    expect(got[0]!.type).toBe("run.snapshot");
    expect(got.at(-1)!.type).toBe("run.finish");
    const sent = JSON.stringify(sseMessageOf(got[0]!));
    expect(sseMessageOf(got[0]!)).toMatchObject({ event: "run.snapshot", id: got[0]!.seq });
    for (const key of ["modelText", "toolTurns", "\"result\""]) expect(sent).not.toContain(key);
  });
});

describe("text events say where their delta goes", () => {
  it("at is the length of the text shown before the delta, through a take-back", async () => {
    const files = createLargeFiles({ store: new MemoryDocumentStore(), requireOwner: false, budget: { inlineTokens: 1_000 } });
    const meta = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(2_000)) });
    const search = { id: "c1", name: "search_document", args: { document_id: meta.id, query: "ERROR", mode: "exact", max_results: 3 } };
    for (const remarks of ["show", "hide"] as const) {
      const events: AskEvent[] = [];
      const model = fakeModel([calls([search], { text: "There are errors. Checking." }), says("Found 20 errors.")]);
      const result = await askWithFiles({ files, model, documentIds: [meta.id], messages: question("How many?"), remarks, onText: () => undefined, onEvent: (event) => void events.push(event) });
      let shown = "";
      for (const event of events) {
        if (event.type === "text") {
          expect(event.at).toBe(shown.length);
          shown += event.delta;
        }
        if (event.type === "notice" && event.discardText) shown = shown.slice(0, event.keepChars ?? 0);
      }
      expect(shown).toBe(result.text);
      expect(events.filter((event) => event.type === "text").length).toBeGreaterThan(2);
    }
  });

  it("a page that lost a delta knows its text has a hole, and one that gets a delta again writes it once", () => {
    const base = { runId: "run_1", time: 0, requestId: "req_1" };
    const events = [
      { type: "run.start", seq: 1, models: { answer: "m" }, documentIds: [], ...base },
      { type: "text", seq: 2, delta: "Found ", at: 0, ...base },
      { type: "text", seq: 3, delta: "20 ", at: 6, ...base },
      { type: "text", seq: 4, delta: "errors.", at: 9, ...base },
    ] as unknown as AskEvent[];
    expect(view(events)).toMatchObject({ text: "Found 20 errors.", textComplete: true });
    expect(view([events[0]!, events[1]!, events[3]!])).toMatchObject({ textComplete: false });
    // The same text again under a later seq, as a server that sends from an earlier place would: written over, not doubled.
    const again = { ...events[2]!, seq: 4 } as AskEvent;
    expect(view([...events.slice(0, 3), again])).toMatchObject({ text: "Found 20 ", textComplete: true });
  });
});

describe("afterSeqOf", () => {
  it("reads Last-Event-ID as a whole number, and nothing else", () => {
    expect(afterSeqOf({ headers: { "last-event-id": "12" } })).toBe(12);
    expect(afterSeqOf({ headers: { "last-event-id": " 0 " } })).toBe(0);
    expect(afterSeqOf({ headers: { "last-event-id": ["7", "9"] } })).toBe(7);
    for (const value of [undefined, "", "abc", "-1", "1.5", "1e3", "12abc"]) expect(afterSeqOf({ headers: { "last-event-id": value } })).toBeUndefined();
    expect(afterSeqOf({ headers: {} })).toBeUndefined();
  });
});
