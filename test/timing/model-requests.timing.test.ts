// Fairness of `maxConcurrentModelRequests` between questions (E19, 0.99.17): five heavy questions
// (two whole-file reads each) and a light one (a search, then the answer). Free turns go to the
// questions in turn, so the light question waits about one request per request it makes, not
// behind every queued part. Measured with a provider at 1.5 s a request (probes/load/fairness.mjs):
// the light question 5.6 s round-robin, 20.6 s FIFO, 4.1-4.4 s alone; 0.99.15 failed it ("Resource
// exhausted") after 2-3 s. Wall-clock bound, so it lives in the timing project.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type GenerateText, type ModelAdapter } from "llm-large-files";
import { calls, fakeModel, says, serviceLog, utf8 } from "../fake-model.js";

const LATENCY_MS = 300;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("maxConcurrentModelRequests between questions", () => {
  it("serves a light question within twice its time alone, next to five heavy ones, and loses no part", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { contextTokens: 200_000, inlineTokens: 1_000, mapChunkTokens: 15_000 }, maxConcurrentModelRequests: 6 });
    const a = await files.ingest({ name: "a.log", bytes: utf8(serviceLog(3_000)) });
    const b = await files.ingest({ name: "b.log", bytes: utf8(serviceLog(3_000)) });
    const slow = async <T>(work: () => Promise<T> | T): Promise<T> => {
      await wait(LATENCY_MS);
      return work();
    };
    const heavy = (tag: number) => {
      const generateText: GenerateText = () => slow(() => "NOTHING RELEVANT");
      const inner = fakeModel([calls([
        { id: `${tag}a`, name: "analyze_whole_document", args: { document_id: a.id, task: "Errors." } },
        { id: `${tag}b`, name: "analyze_whole_document", args: { document_id: b.id, task: "Errors." } },
      ]), says("Done.")], { generateText });
      const model: ModelAdapter = { ...inner, send: (request, hooks) => slow(() => inner.send(request, hooks)) };
      return askWithFiles({ files, model, documentIds: [a.id, b.id], messages: [{ role: "user", text: "Errors?" }], limits: { wholeReadsPerQuestion: 2 } });
    };
    const light = async () => {
      const inner = fakeModel([calls([{ id: "s", name: "search_document", args: { document_id: a.id, query: "timeout" } }]), says("Timeouts at 04:12.")]);
      const model: ModelAdapter = { ...inner, send: (request, hooks) => slow(() => inner.send(request, hooks)) };
      const began = Date.now();
      const result = await askWithFiles({ files, model, documentIds: [a.id], messages: [{ role: "user", text: "When were the timeouts?" }] });
      return { ms: Date.now() - began, result };
    };

    const alone = await light();
    const heavyOnes = [1, 2, 3, 4, 5].map((tag) => heavy(tag));
    // The light question comes once the heavy ones have filled the queue.
    while (files.stats().modelRequests!.waiting < 10) await wait(10);
    const loaded = await light();
    const done = await Promise.all(heavyOnes);
    expect(loaded.result.answered).toBe(true);
    expect(loaded.ms).toBeLessThanOrEqual(2 * alone.ms);
    for (const result of done) {
      expect(result.answered).toBe(true);
      expect(JSON.stringify(result.toolTurns)).not.toContain("could not be read");
    }
    expect(files.stats().modelRequests).toMatchObject({ active: 0, waiting: 0 });
  });
});
