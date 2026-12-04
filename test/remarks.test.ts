// LOOP-2 (E16, decision 105): text a model writes in a request that goes on to call tools is a
// remark, not the answer. It still streams as it comes; at the end of its request a "remark" notice
// says so, and `AskResult.remarks` lists it. `remarks: "hide"` takes it out of `text` and
// `modelText` (the notice then says `discardText` and `keepChars`), and its chips with it.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskEvent, type AskOptions, type AskResult } from "llm-large-files";
import { calls, fakeModel, says, serviceLog, utf8, type Scripted } from "./fake-model.js";
import { pageView } from "./stream-page.js";

type Notice = Extract<AskEvent, { type: "notice" }>;
const notices = (events: AskEvent[], code?: string) => events.filter((event): event is Notice => event.type === "notice" && (code === undefined || event.code === code));

async function library() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000 } });
  const log = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(5_000)) });
  return { files, log };
}

const search = (id: string, documentId: string, query = "ERROR") => ({ id, name: "search_document", args: { document_id: documentId, query, mode: "exact", max_results: 3 } });

/** The honest probe's chat (`probes/honest/honest-probe.mjs` §5): a remark with a citation, a tool call, then the answer. */
async function probe(more: Partial<AskOptions> = {}, script?: (logId: string) => Scripted[], shared?: Awaited<ReturnType<typeof library>>) {
  const { files, log } = shared ?? await library();
  const events: AskEvent[] = [];
  const model = fakeModel(script ? script(log.id) : [calls([search("c1", log.id)], { text: "יש 51 שגיאות בקובץ [[app.log:L97]]. אבדוק שוב." }), says("נמצאו 51 שגיאות [[app.log:L97]].")]);
  const result = await askWithFiles({ files, model, documentIds: [log.id], messages: [{ role: "user", text: "כמה שגיאות?" }], citationMarkers: "remove", onEvent: (event) => events.push(event), ...more });
  return { result, events, model, log };
}

const bodies = (model: { requests: unknown[] }) => JSON.stringify(model.requests);

describe("remarks: show (the default)", () => {
  it("keeps 0.99.16's text and stream, and says which request wrote a remark", async () => {
    const { result, events } = await probe();
    expect(result.text).toBe("יש 51 שגיאות בקובץ. אבדוק שוב.\n\nנמצאו 51 שגיאות.");
    expect(result.modelText).toBe("יש 51 שגיאות בקובץ [[app.log:L97]]. אבדוק שוב.\n\nנמצאו 51 שגיאות [[app.log:L97]].");
    expect(result.anchors?.map((anchor) => [anchor.at, anchor.requestId])).toEqual([[18, "req_1"], [47, "req_2"]]);
    expect(result.remarks).toEqual([{ requestId: "req_1", text: "יש 51 שגיאות בקובץ. אבדוק שוב." }]);
    const [remark] = notices(events, "remark");
    expect(notices(events, "remark")).toHaveLength(1);
    expect(remark).toMatchObject({ code: "remark", display: "none", requestId: "req_1" });
    expect(remark).not.toHaveProperty("discardText");
    expect(remark).not.toHaveProperty("keepChars");
    // At the end of its request, before the next one starts.
    const order = events.map((event) => (event.type === "notice" ? event.code : event.type === "request.end" || event.type === "request.start" ? `${event.type}:${event.requestId}` : undefined)).filter(Boolean);
    expect(order.indexOf("remark")).toBe(order.indexOf("request.end:req_1") + 1);
    expect(order.indexOf("remark")).toBeLessThan(order.indexOf("request.start:req_2"));
    // Apps that set nothing: text events as in 0.99.16, without a purpose.
    expect(events.filter((event) => event.type === "text").every((event) => !("purpose" in event))).toBe(true);
  });

  it("sends the model the same requests in every mode", async () => {
    const shared = await library();
    const unset = await probe({}, undefined, shared);
    const show = await probe({ remarks: "show" }, undefined, shared);
    const hide = await probe({ remarks: "hide" }, undefined, shared);
    expect(bodies(show.model)).toBe(bodies(unset.model));
    expect(bodies(hide.model)).toBe(bodies(unset.model));
  });

  it("set to \"show\": text events carry their request's purpose, and remarks are always listed", async () => {
    const { result, events } = await probe({ remarks: "show" });
    expect(result.text).toBe("יש 51 שגיאות בקובץ. אבדוק שוב.\n\nנמצאו 51 שגיאות.");
    const texts = events.filter((event): event is Extract<AskEvent, { type: "text" }> => event.type === "text");
    expect(texts.length).toBeGreaterThan(0);
    expect(texts.every((event) => event.purpose === "turn")).toBe(true);
    const plain = await probe({ remarks: "show" }, (logId) => [calls([search("c1", logId)]), says("נמצאו 51 שגיאות [[app.log:L97]].")]);
    expect(plain.result.remarks).toEqual([]);
    expect(notices(plain.events, "remark")).toEqual([]);
  });

  it("leaves `remarks` out of an unset question's result when there are none (0.99.16's shape)", async () => {
    const { result, events } = await probe({}, (logId) => [calls([search("c1", logId)]), says("נמצאו 51 שגיאות [[app.log:L97]].")]);
    expect(result).not.toHaveProperty("remarks");
    expect(notices(events, "remark")).toEqual([]);
    const finish = events.at(-1) as Extract<AskEvent, { type: "run.finish" }>;
    expect(finish.result).not.toHaveProperty("remarks");
  });

  it("does not take a turn that called tools without writing anything for a remark", async () => {
    const { result, events } = await probe({ remarks: "hide" }, (logId) => [calls([search("c1", logId)]), says("נמצאו 51 שגיאות [[app.log:L97]].")]);
    expect(result.text).toBe("נמצאו 51 שגיאות.");
    expect(notices(events, "remark")).toEqual([]);
  });
});

describe("remarks: whitespace is not a remark (G35)", () => {
  it("a line break before a tool call gives no notice and no remarks key, for an app that set nothing", async () => {
    const { result, events } = await probe({}, (logId) => [calls([search("c1", logId)], { text: "\n" }), says("Done.")]);
    expect(notices(events, "remark")).toEqual([]);
    expect(result).not.toHaveProperty("remarks");
  });

  it("nor under \"hide\": nothing is taken back", async () => {
    const { result, events } = await probe({ remarks: "hide" }, (logId) => [calls([search("c1", logId)], { text: " \n" }), says("Done.")]);
    expect(notices(events, "remark")).toEqual([]);
    expect(result.remarks).toEqual([]);
  });

  it("nor a blank draft answer that is asked again", async () => {
    const script = (logId: string): Scripted[] => [calls([search("c1", logId)]), says("\n", { finish: "malformed_call" }), says("There are 51 errors.")];
    const { result, events } = await probe({ remarks: "show", limits: { toolTurns: 2 } }, script);
    expect(events.filter((event) => event.type === "request.start").map((event) => (event as { purpose: string }).purpose)).toEqual(["turn", "closing", "answer_again"]);
    expect(notices(events, "remark")).toEqual([]);
    expect(result.remarks).toEqual([]);
  });
});

describe("remarks: hide sends what show sends (G38)", () => {
  const overflow = () => Object.assign(new Error("too long"), { status: 400, kind: "context_overflow" });
  const run = async (mode: "show" | "hide", { files, log }: Awaited<ReturnType<typeof library>>) => {
    const model = fakeModel([says("Let me search.", { finish: "malformed_call" }), overflow(), says("answer")]);
    const outcome = await askWithFiles({ files, model, documentIds: [log.id], messages: [{ role: "user", text: "Summarize" }], remarks: mode, onText: () => {}, onEvent: () => {}, retry: { sleep: async () => {} }, citationMarkers: "remove" })
      .then((result) => `ok:${result.text}`, (error: unknown) => `error:${(error as Error).message}`);
    return { outcome, requests: bodies(model), count: model.requests.length };
  };

  it("a hidden remark, then an overflow that cannot be made room for: no replan in either mode", async () => {
    const shared = await library();
    const show = await run("show", shared);
    const hide = await run("hide", shared);
    expect(show.outcome).toBe("error:too long");
    expect(hide.count).toBe(show.count);
    expect(hide.requests).toBe(show.requests);
    expect(hide.outcome).toBe(show.outcome);
  });
});

describe("remarks: hide", () => {
  it("takes the remark and its line break out of text and modelText, and rebases the answer's chips (47 → 15)", async () => {
    const { result, events } = await probe({ remarks: "hide" });
    expect(result.text).toBe("נמצאו 51 שגיאות.");
    expect(result.modelText).toBe("נמצאו 51 שגיאות [[app.log:L97]].");
    expect(result.anchors?.map((anchor) => [anchor.at, anchor.requestId])).toEqual([[15, "req_2"]]);
    expect(result.anchors!.every((anchor) => anchor.at <= result.text.length)).toBe(true);
    expect(result.remarks).toEqual([{ requestId: "req_1", text: "יש 51 שגיאות בקובץ. אבדוק שוב." }]);
    expect(notices(events, "remark")).toEqual([expect.objectContaining({ requestId: "req_1", discardText: true, keepChars: 0, display: "none" })]);
    // Every source an anchor opens is listed, and only those.
    const opened = new Set(result.anchors!.flatMap((anchor) => anchor.sources));
    expect(new Set(result.sources!.map((source) => source.key))).toEqual(opened);
  });

  it("gives a page that follows discardText and keepChars the result's text and chips", async () => {
    const { result, events } = await probe({ remarks: "hide" });
    const page = pageView(events);
    expect(page.text).toBe(result.text);
    expect(page.chips).toEqual(result.anchors!.map((anchor) => anchor.at));
  });

  it("takes out a draft answer that was asked again (answer_again)", async () => {
    const script = (logId: string): Scripted[] => [
      calls([search("c1", logId)]),
      // A draft that ends in a tool call that could not be read: asked again for the answer.
      says("Let me look at the warnings too.", { finish: "malformed_call" }),
      says("There are 51 errors [[app.log:L97]]."),
    ];
    const hidden = await probe({ remarks: "hide", limits: { toolTurns: 2 } }, script);
    expect(hidden.model.requests.map((request) => request.toolChoice)).toEqual(["auto", "none", "none"]);
    expect(hidden.events.filter((event) => event.type === "request.start").map((event) => (event as { purpose: string }).purpose)).toEqual(["turn", "closing", "answer_again"]);
    expect(hidden.result.text).toBe("There are 51 errors.");
    expect(hidden.result.remarks).toEqual([{ requestId: "req_2", text: "Let me look at the warnings too." }]);
    expect(notices(hidden.events, "remark")).toEqual([expect.objectContaining({ requestId: "req_2", discardText: true, keepChars: 0 })]);
    // The remark is told before the step that asks again.
    const codes = notices(hidden.events).map((event) => event.code);
    expect(codes.indexOf("remark")).toBeLessThan(codes.indexOf("answer_again"));
    const shown = await probe({ limits: { toolTurns: 2 } }, script);
    expect(shown.result.text).toBe("Let me look at the warnings too.\n\nThere are 51 errors.");
    expect(shown.result.remarks).toEqual(hidden.result.remarks);
  });

  it("takes out the text of a tool call that could not be read, before its nudge", async () => {
    const script = (logId: string): Scripted[] => [
      says("Let me search the log.", { finish: "malformed_call" }),
      calls([search("c1", logId)]),
      says("There are 51 errors [[app.log:L97]]."),
    ];
    const { result, events } = await probe({ remarks: "hide" }, script);
    expect(events.filter((event) => event.type === "request.start").map((event) => (event as { purpose: string }).purpose)).toEqual(["turn", "nudge", "turn"]);
    expect(result.text).toBe("There are 51 errors.");
    expect(result.remarks).toEqual([{ requestId: "req_1", text: "Let me search the log." }]);
  });

  it("works with token markers: the answer's first chip is [1]", async () => {
    const { result, events } = await probe({ remarks: "hide", citationMarkers: "token" });
    expect(result.text).toMatch(/^נמצאו 51 שגיאות/u);
    expect(result.text).not.toContain("אבדוק");
    expect(result.anchors?.map((anchor) => anchor.label)).toEqual([1]);
    expect(result.anchors!.every((anchor) => anchor.at <= result.text.length)).toBe(true);
    const page = pageView(events);
    expect(page.text).toBe(result.text);
  });

  it("works with citations kept: text and modelText lose the remark", async () => {
    const { result, events } = await probe({ remarks: "hide", citationMarkers: "keep" });
    expect(result.text).toBe("נמצאו 51 שגיאות (app.log L97).");
    expect(result.modelText).toBe("נמצאו 51 שגיאות [[app.log:L97]].");
    expect(pageView(events).text).toBe(result.text);
  });

  it("keeps several remarks apart, each with its own keepChars", async () => {
    const script = (logId: string): Scripted[] => [
      calls([search("c1", logId)], { text: "Looking at the errors." }),
      calls([search("c2", logId, "WARN")], { text: "Now the warnings." }),
      says("There are 51 errors [[app.log:L97]]."),
    ];
    const { result, events } = await probe({ remarks: "hide" }, script);
    expect(result.text).toBe("There are 51 errors.");
    expect(result.remarks?.map((remark) => remark.text)).toEqual(["Looking at the errors.", "Now the warnings."]);
    expect(notices(events, "remark").map((event) => event.keepChars)).toEqual([0, 0]);
    expect(pageView(events).text).toBe(result.text);
  });
});

describe("remarks: the option", () => {
  it("refuses a value it cannot be", async () => {
    const { files, log } = await library();
    const model = fakeModel([says("ok")]);
    await expect(askWithFiles({ files, model, documentIds: [log.id], messages: [{ role: "user", text: "?" }], remarks: "Hide" as never })).rejects.toThrow(/remarks must be "show" or "hide"/);
    expect(model.requests).toHaveLength(0);
  });

  it("finds no remark in an explorer's words: they are never shown", async () => {
    const { files, log } = await library();
    const explorer = fakeModel([calls([search("c1", log.id)], { text: "Exploring." }), says("")], { id: "explorer" });
    const model = fakeModel([says("There are 51 errors.")]);
    const events: AskEvent[] = [];
    const result: AskResult = await askWithFiles({ files, model, explorer, documentIds: [log.id], messages: [{ role: "user", text: "Errors?" }], remarks: "hide", onEvent: (event) => events.push(event) });
    expect(result.text).toBe("There are 51 errors.");
    expect(result.remarks).toEqual([]);
    expect(notices(events, "remark")).toEqual([]);
  });
});
