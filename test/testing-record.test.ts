// Record and replay as "llm-large-files/testing" gives them (M12, public since 0.99.18): into a
// folder as the evals record, and into a sink of the application's, with a redact function, a size
// limit per entry and a replay from memory, for a server that keeps what its model answered
// (DX-11). The recorder's own behavior over a folder is in test/evals-record.test.ts.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskResult, type LargeFiles, type ModelAdapter } from "llm-large-files";
import { gemini, geminiApi } from "llm-large-files/gemini";
import {
  calls, CassetteMissError, fakeFetch, fakeModel, readCassette, recordingFetch, recordingModel, replayFetch, replayModel, says, serviceLog, utf8,
  type CassetteEntry, type CassetteSink, type ModelEntry, type RecordedModel,
} from "llm-large-files/testing";

const folders: string[] = [];
const folder = () => {
  const made = mkdtempSync(path.join(tmpdir(), "llf-testing-record-"));
  folders.push(made);
  return made;
};
afterEach(() => {
  for (const made of folders.splice(0)) rmSync(made, { recursive: true, force: true });
});

/** A sink that keeps what it is given, as a collection of a database would. */
function memorySink<E>() {
  const written: Array<{ name: string; entry: E }> = [];
  const sink: CassetteSink<E> = { write: (name, entry) => void written.push({ name, entry: JSON.parse(JSON.stringify(entry)) as E }) };
  return { sink, written, entries: () => written.map((one) => one.entry) };
}

/** A library with a note sent whole and a log searched with the tools, under fixed IDs, as a replay needs them. */
async function library(): Promise<{ files: LargeFiles; ids: string[] }> {
  const now = () => new Date("2026-11-20T08:00:00.000Z");
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore({ now }), now, budget: { inlineTokens: 1_000 } });
  const notes = await files.ingest({ name: "notes.md", bytes: utf8("# Notes\n\nThe code word is heron.\n"), id: "notes-1" });
  const log = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(2_000)), id: "log-1" });
  return { files, ids: [notes.id, log.id] };
}

/** Gemini's replies for a question about the log: a search, then the answer. */
const geminiReplies = () => fakeFetch([
  Response.json({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "search_document", args: { document_id: "log-1", query: "ERROR", mode: "exact" } }, thoughtSignature: "c2lnbmF0dXJl" }] }, finishReason: "STOP" }] }),
  Response.json({ candidates: [{ content: { role: "model", parts: [{ text: "20 errors [[app.log:L97]]." }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 9, totalTokenCount: 909 } }),
]);

const askGeminiLog = async (fetch: typeof globalThis.fetch, question = "How many errors are in the log?"): Promise<AskResult> => {
  const { files, ids } = await library();
  return askWithFiles({ files, model: gemini(geminiApi({ apiKey: "AIzaSecretKey123", model: "gemini-test" }), { fetch }), documentIds: ids, system: "Be brief.", messages: [{ role: "user", text: question }], retry: { retries: 0 } });
};

/** A scripted model for a question about the log: a search, then the answer. */
const scripted = () => fakeModel([calls([{ id: "c1", name: "search_document", args: { document_id: "log-1", query: "ERROR", mode: "exact" } }]), says("20 errors.")], { id: "fake-x", contextTokens: 64_000 });
const askModelLog = async (model: ModelAdapter, question = "How many errors?"): Promise<AskResult> => {
  const { files } = await library();
  return askWithFiles({ files, model, documentIds: ["log-1"], messages: [{ role: "user", text: question }], streamText: true });
};

/** The microtasks and timers a rejected promise of a sink needs to be told. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("recordingFetch into a sink, and replayFetch from memory", () => {
  it("writes each entry to the sink under its file's name, touches no folder, and replays from what the sink kept", async () => {
    const { sink, written, entries } = memorySink<CassetteEntry>();
    const first = await askGeminiLog(recordingFetch(sink, { fetch: geminiReplies().fetch }));
    expect(written.map((one) => one.name)).toEqual([expect.stringMatching(/^001-[0-9a-f]{16}\.json$/), expect.stringMatching(/^002-[0-9a-f]{16}\.json$/)]);
    expect(written.map((one) => one.entry.n)).toEqual([1, 2]);

    // In any order, as a database may give them back.
    const replay = replayFetch([...entries()].reverse());
    const again = await askGeminiLog(replay);
    expect(again.text).toBe(first.text);
    expect(again.toolTurns).toEqual(first.toolTurns);
    expect(replay.misses).toEqual([]);
    expect(replay.unused()).toEqual([]);

    // Another question misses, and the error names the cassette by its label.
    const other = replayFetch(entries(), { label: "question q-17" });
    await expect(askGeminiLog(other, "How many warnings are in the log?")).rejects.toThrow();
    expect(other.misses[0]).toBeInstanceOf(CassetteMissError);
    expect(other.misses[0]!.message).toMatch(/^prompt changed: re-record\. Case "question q-17", request 1: /);
    expect(other.misses[0]!.message).not.toContain("npm run");
    expect(replayFetch(entries()).misses).toEqual([]);
    await expect(replayFetch([])("https://x.test/a", { method: "POST", body: "{}" })).rejects.toMatchObject({ cassette: "cassette", field: "request" });
  });

  it("gives a sink the same entries a folder holds", async () => {
    const dir = folder();
    await askGeminiLog(recordingFetch(dir, { fetch: geminiReplies().fetch }));
    const { sink, written } = memorySink<CassetteEntry>();
    await askGeminiLog(recordingFetch(sink, { fetch: geminiReplies().fetch }));
    expect(written.map((one) => one.name)).toEqual(readdirSync(dir).sort());
    expect(written.map((one) => one.entry)).toEqual(readCassette(dir));
  });

  it("keeps no request body and no key, whatever it writes to", async () => {
    const { sink, entries } = memorySink<CassetteEntry>();
    await askGeminiLog(recordingFetch(sink, { fetch: geminiReplies().fetch }));
    const written = JSON.stringify(entries());
    expect(written).not.toContain("AIzaSecretKey123");
    expect(written).not.toContain("The code word is heron");
    expect(written).not.toContain("GET /api/v2/orders");
    expect(entries()[0]!.request.headers["x-goog-api-key"]).toBe("<redacted>");
    // The response is kept whole: the model's own words and the arguments of its call.
    expect(written).toContain("20 errors [[app.log:L97]].");
    expect(written).toContain("\"query\":\"ERROR\"");
  });

  it("does not wait for a sink's promise, and a record that could not be written fails nothing", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const names: string[] = [];
    const slow = recordingFetch({ write: async (name) => { names.push(name); await held; } }, { fetch: geminiReplies().fetch });
    // The question ends while every write still waits.
    expect((await askGeminiLog(slow)).text).toContain("20 errors");
    expect(names).toHaveLength(2);
    release();

    // A sink that throws, and one whose promise rejects: the question is answered, onError is told.
    const told: Array<{ message: string; name: string }> = [];
    const onError = (error: unknown, name: string) => void told.push({ message: (error as Error).message, name });
    const throwing = recordingFetch({ write: () => { throw new Error("The database is down."); } }, { fetch: geminiReplies().fetch, onError });
    expect((await askGeminiLog(throwing)).answered).toBe(true);
    const rejecting = recordingFetch({ write: async () => { throw new Error("The bucket refused."); } }, { fetch: geminiReplies().fetch, onError });
    expect((await askGeminiLog(rejecting)).answered).toBe(true);
    await settled();
    expect(told.map((one) => one.message)).toEqual(["The database is down.", "The database is down.", "The bucket refused.", "The bucket refused."]);
    expect(told[0]!.name).toMatch(/^001-[0-9a-f]{16}\.json$/);

    // Without onError a sink's failure is dropped, and so is what onError itself throws.
    const silent = recordingFetch({ write: () => { throw new Error("The database is down."); } }, { fetch: geminiReplies().fetch });
    expect((await askGeminiLog(silent)).answered).toBe(true);
    const loud = recordingFetch({ write: async () => { throw new Error("The bucket refused."); } }, { fetch: geminiReplies().fetch, onError: () => { throw new Error("The logger is down too."); } });
    expect((await askGeminiLog(loud)).answered).toBe(true);
    await settled();
  });
});

describe("redact, and the size limit of an entry", () => {
  /** The entry with the number of the model's answer taken out of its response. */
  const masked = (entry: CassetteEntry): CassetteEntry => {
    if ("error" in entry.response || entry.response.json === undefined) return entry;
    const json = JSON.parse(JSON.stringify(entry.response.json).replaceAll("20 errors", "[masked]")) as unknown;
    return { ...entry, response: { ...entry.response, json } };
  };

  it("writes what redact returns, in a sink and in a folder, and the replay gives the redacted reply", async () => {
    const { sink, entries } = memorySink<CassetteEntry>();
    const live = await askGeminiLog(recordingFetch(sink, { fetch: geminiReplies().fetch, redact: masked }));
    // The question itself got the reply as the provider sent it.
    expect(live.text).toContain("20 errors");
    expect(JSON.stringify(entries())).not.toContain("20 errors");
    expect(JSON.stringify(entries())).toContain("[masked]");

    const dir = folder();
    await askGeminiLog(recordingFetch(dir, { fetch: geminiReplies().fetch, redact: masked }));
    expect(readCassette(dir)).toEqual(entries());
    expect(readdirSync(dir).map((name) => readFileSync(path.join(dir, name), "utf8")).join("\n")).not.toContain("20 errors");

    // The replay asks the same requests (the hash is of the request, which redact does not see),
    // and answers with what was written.
    const replay = replayFetch(entries());
    const again = await askGeminiLog(replay);
    expect(again.modelText).toBe("[masked] [[app.log:L97]].");
    expect(replay.misses).toEqual([]);
  });

  it("stops a replay where a redacted tool call makes the next request another one", async () => {
    // The arguments of a tool call decide the result the library sends back: with the query
    // masked, the replayed search finds other lines, and the second request is not the recorded one.
    const { sink, entries } = memorySink<CassetteEntry>();
    const redact = (entry: CassetteEntry): CassetteEntry => {
      if ("error" in entry.response || entry.response.json === undefined) return entry;
      return { ...entry, response: { ...entry.response, json: JSON.parse(JSON.stringify(entry.response.json).replaceAll("\"query\":\"ERROR\"", "\"query\":\"[masked]\"")) as unknown } };
    };
    await askGeminiLog(recordingFetch(sink, { fetch: geminiReplies().fetch, redact }));
    const replay = replayFetch(entries());
    await expect(askGeminiLog(replay)).rejects.toThrow();
    expect(replay.misses[0]).toMatchObject({ request: 2 });
  });

  it("keeps the number and the hash of an entry whatever redact returns, so a replay still finds it", async () => {
    const { sink, entries } = memorySink<CassetteEntry>();
    const redact = (entry: CassetteEntry): CassetteEntry => ({ ...entry, n: 99, request: { ...entry.request, hash: "0000000000000000", url: "https://hidden.example/", outline: null } });
    const first = await askGeminiLog(recordingFetch(sink, { fetch: geminiReplies().fetch, redact }));
    expect(entries().map((entry) => entry.n)).toEqual([1, 2]);
    expect(entries().every((entry) => /^[0-9a-f]{16}$/.test(entry.request.hash) && entry.request.hash !== "0000000000000000")).toBe(true);
    expect(entries()[0]!.request).toMatchObject({ url: "https://hidden.example/", outline: null });
    const replay = replayFetch(entries());
    expect((await askGeminiLog(replay)).text).toBe(first.text);
    expect(replay.misses).toEqual([]);
  });

  it("writes nothing of an entry redact drops, or fails on, and tells onError of the failure", async () => {
    const { sink, entries } = memorySink<CassetteEntry>();
    const told: string[] = [];
    // The first entry is dropped, the second fails in redact: neither is written, the question is answered.
    const redact = (entry: CassetteEntry): CassetteEntry | undefined => {
      if (entry.n === 1) return undefined;
      throw new Error("The masking service is down.");
    };
    const result = await askGeminiLog(recordingFetch(sink, { fetch: geminiReplies().fetch, redact, onError: (error, name) => void told.push(`${name}: ${(error as Error).message}`) }));
    expect(result.answered).toBe(true);
    expect(entries()).toEqual([]);
    expect(told).toEqual([expect.stringMatching(/^002-[0-9a-f]{16}\.json: The masking service is down\.$/)]);
  });

  it("leaves out an entry larger than maxEntryBytes, and a replay stops at its request", async () => {
    const { sink, entries } = memorySink<CassetteEntry>();
    const told: unknown[] = [];
    // The first reply (a tool call with a thought signature) is the larger of the two here.
    const sizes = await (async () => {
      const all = memorySink<CassetteEntry>();
      await askGeminiLog(recordingFetch(all.sink, { fetch: geminiReplies().fetch }));
      return all.entries().map((entry) => Buffer.byteLength(JSON.stringify(entry)));
    })();
    const limit = Math.max(...sizes) - 1;
    const result = await askGeminiLog(recordingFetch(sink, { fetch: geminiReplies().fetch, maxEntryBytes: limit, onError: (error) => void told.push(error) }));
    expect(result.answered).toBe(true);
    expect(entries()).toHaveLength(sizes.filter((size) => size <= limit).length);
    expect(told).toHaveLength(sizes.filter((size) => size > limit).length);
    expect(told[0]).toBeInstanceOf(RangeError);
    expect((told[0] as Error).message).toMatch(/more than maxEntryBytes \([\d,]+\): it was not written\.$/);
    const replay = replayFetch(entries());
    await expect(askGeminiLog(replay)).rejects.toThrow();
    expect(replay.misses[0]).toBeInstanceOf(CassetteMissError);
  });

  it("throws a folder's failure from the request when there is no onError, as a recording for tests always did", async () => {
    const dir = folder();
    const record = recordingFetch(dir, { fetch: geminiReplies().fetch, redact: () => { throw new Error("redact failed"); } });
    await expect(record("https://x.test/v1/models/m:generateContent", { method: "POST", body: "{}" })).rejects.toThrow("redact failed");
    expect(readdirSync(dir)).toEqual([]);
    // With onError the request is answered, and nothing is written.
    const told: string[] = [];
    const quiet = recordingFetch(dir, { fetch: geminiReplies().fetch, redact: () => { throw new Error("redact failed"); }, onError: (error) => void told.push((error as Error).message) });
    expect((await quiet("https://x.test/v1/models/m:generateContent", { method: "POST", body: "{}" })).status).toBe(200);
    expect(told).toEqual(["redact failed"]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses options it cannot use, before any request", () => {
    expect(() => recordingFetch({} as CassetteSink<CassetteEntry>)).toThrow(TypeError);
    expect(() => recordingFetch(undefined as unknown as string)).toThrow(/a folder to write to, or a sink/);
    const { sink } = memorySink<CassetteEntry>();
    expect(() => recordingFetch(sink, { maxEntryBytes: 0 })).toThrow(RangeError);
    expect(() => recordingFetch(sink, { maxEntryBytes: Number.NaN })).toThrow(RangeError);
    expect(() => recordingFetch(sink, { redact: "yes" as unknown as () => undefined })).toThrow(TypeError);
    expect(() => recordingModel(scripted(), sink as unknown as CassetteSink<ModelEntry | RecordedModel>, { onError: 1 as unknown as () => void })).toThrow(TypeError);
  });
});

describe("recordingModel into a sink, and replayModel from memory", () => {
  it("writes model.json first, then each call, and replays from what the sink kept", async () => {
    const { sink, written, entries } = memorySink<ModelEntry | RecordedModel>();
    const model = scripted();
    const first = await askModelLog(recordingModel(model, sink));
    expect(written.map((one) => one.name)).toEqual(["model.json", expect.stringMatching(/^001-[0-9a-f]{16}\.json$/), expect.stringMatching(/^002-[0-9a-f]{16}\.json$/)]);
    expect(written[0]!.entry).toEqual({ id: "fake-x", capabilities: JSON.parse(JSON.stringify(model.capabilities)), generateText: false });

    const replay = replayModel([...entries()].reverse());
    expect(replay.id).toBe("fake-x");
    expect(replay.capabilities).toEqual(JSON.parse(JSON.stringify(model.capabilities)));
    expect(replay.generateText).toBeUndefined();
    const again = await askModelLog(replay);
    expect(again.text).toBe(first.text);
    expect(again.toolTurns).toEqual(first.toolTurns);
    expect(replay.unused()).toEqual([]);

    await expect(askModelLog(replayModel(entries(), { label: "q-17" }), "How many warnings?")).rejects.toThrow(/^prompt changed: re-record\. Case "q-17", request 1: /);
    // Without its model.json the cassette cannot say which model it was.
    expect(() => replayModel(entries().filter((entry) => "n" in entry))).toThrow(/needs the cassette's model\.json among its entries/);
    expect(() => replayModel(undefined as unknown as string[] as never)).toThrow(TypeError);
  });

  it("gives a sink the same entries a folder holds, and no text of the request", async () => {
    const dir = folder();
    await askModelLog(recordingModel(scripted(), dir));
    const { sink, written, entries } = memorySink<ModelEntry | RecordedModel>();
    await askModelLog(recordingModel(scripted(), sink));
    expect(written.map((one) => one.name).sort()).toEqual(readdirSync(dir).sort());
    for (const { name, entry } of written) expect(entry).toEqual(JSON.parse(readFileSync(path.join(dir, name), "utf8")));
    const text = JSON.stringify(entries());
    // The request is its hash and its outline: the card's lines of the log are not there.
    expect(text).not.toContain("GET /api/v2/orders");
    expect(text).not.toContain("How many errors?");
    expect(text).toContain("20 errors.");
  });

  it("redacts each call's entry, not model.json, and keeps what a replay matches by", async () => {
    const { sink, entries } = memorySink<ModelEntry | RecordedModel>();
    const seen: number[] = [];
    const redact = (entry: ModelEntry): ModelEntry | undefined => {
      seen.push(entry.n);
      const reply = entry.reply?.reply;
      if (!reply) return entry;
      // The answer's text is replaced; the turn that called a tool has none, and is kept.
      return { ...entry, n: 7, kind: "generateText", reply: reply.text ? { deltas: ["[masked]"], reply: { ...reply, text: "[masked]" } } : entry.reply! };
    };
    await askModelLog(recordingModel(scripted(), sink, { redact }));
    expect(seen).toEqual([1, 2]);
    const calls = entries().filter((entry): entry is ModelEntry => "n" in entry);
    expect(calls.map((entry) => [entry.n, entry.kind])).toEqual([[1, "send"], [2, "send"]]);
    expect(JSON.stringify(entries())).not.toContain("20 errors.");
    // The replay asks the same requests, and gets the redacted answer.
    const again = await askModelLog(replayModel(entries()));
    expect(again.text).toBe("[masked]");
  });

  it("answers the question when the sink or redact fails, and writes nothing it could not redact", async () => {
    const told: string[] = [];
    const onError = (error: unknown, name: string) => void told.push(`${name}: ${(error as Error).message}`);
    const down: CassetteSink<ModelEntry | RecordedModel> = { write: () => { throw new Error("The database is down."); } };
    expect((await askModelLog(recordingModel(scripted(), down, { onError }))).text).toBe("20 errors.");
    expect(told).toEqual(["model.json: The database is down.", expect.stringMatching(/^001-.*: The database is down\.$/), expect.stringMatching(/^002-.*: The database is down\.$/)]);

    const { sink, entries } = memorySink<ModelEntry | RecordedModel>();
    expect((await askModelLog(recordingModel(scripted(), sink, { redact: () => { throw new Error("redact failed"); } }))).text).toBe("20 errors.");
    // model.json only: no call was written unredacted.
    expect(entries()).toEqual([expect.objectContaining({ id: "fake-x" })]);
  });

  it("writes to no folder when it is given a sink", async () => {
    const before = new Set(readdirSync(process.cwd()));
    const { sink } = memorySink<ModelEntry | RecordedModel>();
    await askModelLog(recordingModel(scripted(), sink));
    await askGeminiLog(recordingFetch(memorySink<CassetteEntry>().sink, { fetch: geminiReplies().fetch }));
    expect(readdirSync(process.cwd()).filter((name) => !before.has(name))).toEqual([]);
    expect(existsSync(path.join(process.cwd(), "model.json"))).toBe(false);
  });
});
