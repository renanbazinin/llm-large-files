// The run view of `llm-large-files/client` (0.99.18, the rest of DX-7): `createRunView` and
// `applyAskEvent` build what a page shows of a running question from its events. The view's text
// must be the answer's text at every moment, through remarks taken back; its calls, chips and end
// must be those of the result; and applying an event twice, or the events as a browser receives
// them, must give the same view.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskEvent, type AskOptions, type AskResult } from "llm-large-files";
import { applyAskEvent, createRunView, type RunView, type SseAskEvent } from "llm-large-files/client";
import { sseMessageOf } from "llm-large-files/node";
import { calls, fakeModel, httpError, says, serviceLog, utf8, type Scripted } from "./fake-model.js";

async function library() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000 } });
  const log = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(5_000)) });
  return { files, log };
}
const search = (id: string, documentId: string) => ({ id, name: "search_document", args: { document_id: documentId, query: "ERROR", mode: "exact", max_results: 3 } });

/** A question: a remark with a citation and a tool call, then the answer with a citation. */
async function ask(more: Partial<AskOptions> = {}, script?: (logId: string) => Scripted[]) {
  const { files, log } = await library();
  const events: AskEvent[] = [];
  const model = fakeModel(script ? script(log.id) : [calls([search("c1", log.id)], { text: "There are 51 errors [[app.log:L97]]. Checking again." }), says("Found 51 errors [[app.log:L97]].")]);
  const outcome: { result?: AskResult; error?: unknown } = await askWithFiles({ files, model, documentIds: [log.id], messages: [{ role: "user", text: "How many errors?" }], citationMarkers: "remove", ...more, onEvent: (event) => events.push(event) }).then((result) => ({ result }), (error: unknown) => ({ error }));
  return { ...outcome, events, log };
}

const viewOf = (events: readonly SseAskEvent[], from: RunView = createRunView()) => events.reduce(applyAskEvent, from);
/** The events as a browser receives them: the data of each SSE message, through JSON. */
const overSse = (events: AskEvent[]) => events.map((event) => JSON.parse(JSON.stringify(sseMessageOf(event).data)) as SseAskEvent);

function frozen<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const field of Object.values(value)) frozen(field);
  }
  return value;
}

describe("applyAskEvent", () => {
  it("builds the answer, the calls and the end of a question from its events", async () => {
    const { result, events } = await ask();
    const view = viewOf(events);
    expect(view).toMatchObject({ status: "finished", runId: events[0]!.runId, seq: events.length, textComplete: true });
    expect(view.text).toBe(result!.text);
    expect(view.activity).toBeUndefined();
    expect(view.plan!.searchable.map((document) => document.name)).toEqual(["app.log"]);
    expect(view.calls).toEqual([{
      callId: "call_1", tool: "search_document", label: "Search app.log (exact) for “ERROR”", args: expect.objectContaining({ query: "ERROR" }), documentId: expect.any(String), round: 1,
      outcome: "ok", ms: expect.any(Number), step: "Search app.log (exact) for “ERROR” — 51 matching lines", summary: { matchingLines: 51 }, evidence: expect.objectContaining({ tool: "search_document", totalMatchingLines: 51 }),
    }]);
    expect(view.notices.map((notice) => notice.code)).toEqual(["searching_instead", "remark"]);
    // The chips are the result's: each where it goes in the text, with the source it opens.
    expect(view.citations.map((chip) => chip.anchor)).toEqual(result!.anchors);
    expect(view.citations.every((chip) => chip.sources.length === 1 && chip.sources[0]!.name === "app.log")).toBe(true);
    expect(view.result).toMatchObject({ answered: true, text: result!.text });
  });

  it("shows, at every event, the text the answer has at that moment", async () => {
    for (const remarks of ["show", "hide"] as const) {
      const { result, events } = await ask({ remarks });
      let view = createRunView();
      const status: string[] = [];
      for (const event of events.slice(0, -1)) {
        view = applyAskEvent(view, event);
        if (view.activity !== undefined && status.at(-1) !== view.activity) status.push(view.activity);
        // No chip sits past the end of the text shown.
        for (const chip of view.citations) expect(chip.anchor.at).toBeLessThanOrEqual(view.text.length);
      }
      // Before run.finish: the deltas joined, less what was taken back, are the answer's text.
      expect(view.status).toBe("running");
      expect(view.text).toBe(result!.text);
      expect(view.citations.map((chip) => chip.anchor.at)).toEqual(result!.anchors!.map((anchor) => anchor.at));
      expect(status).toEqual(["Too large to read at once: app.log. Searching instead…", "Search app.log (exact) for “ERROR”"]);
    }
    const hidden = await ask({ remarks: "hide" });
    expect(hidden.result!.text).toBe("Found 51 errors.");
  });

  it("gives the same view from the events a browser receives", async () => {
    const { events } = await ask();
    const [server, browser] = [viewOf(events), viewOf(overSse(events))];
    // The browser's result is the smaller one of sseMessageOf; everything else is equal.
    const { result: full, ...rest } = server;
    const { result: sent, ...same } = browser;
    expect(same).toEqual(JSON.parse(JSON.stringify(rest)));
    expect(sent).not.toHaveProperty("modelText");
    expect(sent).not.toHaveProperty("toolTurns");
    expect(sent!.text).toBe(full!.text);
  });

  it("changes nothing for an event applied twice, and never changes a view it was given", async () => {
    const { events } = await ask();
    let view = frozen(createRunView());
    for (const event of events) {
      const next = frozen(applyAskEvent(view, event));
      expect(next).not.toBe(view);
      // The same event again, and every earlier one: the same object.
      expect(applyAskEvent(next, event)).toBe(next);
      view = next;
    }
    for (const event of events) expect(applyAskEvent(view, event)).toBe(view);
    // Every event twice in a row, as a stream read again from a break would give them.
    expect(viewOf(events.flatMap((event) => [event, event]))).toEqual(view);
  });

  it("marks the text of a view that joined a running question as not complete, until the end brings it", async () => {
    const { result, events } = await ask();
    const firstText = events.findIndex((event) => event.type === "text");
    const joined = events.slice(firstText + 1);
    let view = createRunView();
    for (const event of joined.slice(0, -1)) view = applyAskEvent(view, event);
    expect(view).toMatchObject({ status: "running", textComplete: false, runId: events[0]!.runId });
    expect(result!.text.endsWith(view.text) || view.text.length < result!.text.length).toBe(true);
    view = applyAskEvent(view, joined.at(-1)!);
    expect(view).toMatchObject({ status: "finished", textComplete: true, text: result!.text });
    expect(view.citations.map((chip) => chip.anchor)).toEqual(result!.anchors);
    // An event missed inside a run does the same.
    const holed = viewOf(events.filter((_event, index) => index !== firstText).slice(0, -1));
    expect(holed.textComplete).toBe(false);
  });

  it("ends failed with the error and what was found, and starts clean when the question runs again", async () => {
    const failed = await ask({ retry: { retries: 0 } }, (logId) => [calls([search("c1", logId)]), httpError(500)]);
    expect(failed.error).toBeDefined();
    const view = viewOf(overSse(failed.events));
    expect(view).toMatchObject({ status: "failed", error: { kind: "server", status: 500 }, partial: { steps: ["Search app.log (exact) for “ERROR” — 51 matching lines"] } });
    expect(view.activity).toBeUndefined();
    expect(view.calls).toHaveLength(1);

    // The same page asks again: another run, from run.start.
    const again = await ask();
    const next = viewOf(again.events, view);
    expect(next).toMatchObject({ status: "finished", runId: again.events[0]!.runId, text: again.result!.text });
    expect(next.error).toBeUndefined();
    expect(next.calls).toHaveLength(1);
    // Nothing of a run that ended is applied again.
    expect(applyAskEvent(next, { ...again.events.at(-2)!, seq: 999 })).toBe(next);
  });

  it("takes all the text back for a filtered answer that is dropped, and passes over what it does not know", async () => {
    const dropped = await ask({ filteredAnswer: "drop" }, () => [says("Half an ans", { finish: "filtered", finishReason: "SAFETY" })]);
    const before = viewOf(dropped.events.slice(0, -1));
    expect(before.text).toBe("");
    expect(before.notices.map((notice) => notice.code)).toContain("answer_filtered");

    const view = viewOf(dropped.events.slice(0, 3));
    const later = { type: "something.new", seq: view.seq + 1, runId: view.runId!, time: 0 } as unknown as SseAskEvent;
    expect(applyAskEvent(view, later)).toEqual({ ...view, seq: view.seq + 1 });
    expect(applyAskEvent(view, null as unknown as SseAskEvent)).toBe(view);
    expect(applyAskEvent(view, { seq: 1 } as unknown as SseAskEvent)).toBe(view);
  });

  it("follows a whole-file read: its progress while it runs, and none once it ended", async () => {
    const { files, log } = await library();
    const model = fakeModel([calls([{ id: "c1", name: "analyze_whole_document", args: { document_id: log.id, task: "List the errors." } }]), says("Done.")], { generateText: async () => "Errors (L97)." });
    const events: AskEvent[] = [];
    await askWithFiles({ files, model, documentIds: [log.id], messages: [{ role: "user", text: "Errors?" }], onEvent: (event) => events.push(event) });
    const progress = events.findIndex((event) => event.type === "tool.progress");
    const during = viewOf(events.slice(0, progress + 1));
    expect(during.calls[0]!.progress).toMatchObject({ stage: "map", done: 1, message: expect.stringMatching(/^Reading app\.log: part 1 of \d+$/) });
    expect(during.activity).toBe(during.calls[0]!.progress!.message);
    const done = viewOf(events);
    expect(done.calls[0]).toMatchObject({ outcome: "ok", summary: { parts: expect.any(Number) } });
    expect(done.calls[0]!.progress).toBeUndefined();
  });
});
