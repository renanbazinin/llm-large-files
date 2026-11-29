import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, createQuestionRegistry, MemoryDocumentStore, partialResultOf, type AskEvent } from "llm-large-files";
import { calls, fakeModel, says, serviceLog, utf8, type Scripted } from "./fake-model.js";

const cutError = () => Object.assign(new Error("The model's reply was cut off on its way"), { status: 0, kind: "unreachable" });
const cutter = (half: string): Scripted => (_r, _c, hooks) => { hooks.onText?.(half); return cutError(); };
async function library() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000 } });
  const log = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(5_000)) });
  return { files, log };
}
const search = (id: string, documentId: string) => ({ id, name: "search_document", args: { document_id: documentId, query: "ERROR", mode: "exact", max_results: 3 } });

describe("G30 via registry", () => {
  it("askWithFiles onText only: fails (baseline)", async () => {
    const { files, log } = await library();
    const model = fakeModel([calls([search("c1", log.id)]), cutter("There are 51 errors, mostly in worker-3 and"), says("There are 51 errors.")]);
    const printed: string[] = [];
    const run = askWithFiles({ files, model, documentIds: [log.id], messages: [{ role: "user", text: "Summarize the errors" }], onText: (d) => printed.push(d), retry: { sleep: async () => {} } });
    await expect(run).rejects.toThrow(/cut off/);
    expect(model.requests).toHaveLength(2);
  });
  it("registry.ask onText only: same as askWithFiles (G30)", async () => {
    const { files, log } = await library();
    const model = fakeModel([calls([search("c1", log.id)]), cutter("There are 51 errors, mostly in worker-3 and"), says("There are 51 errors.")]);
    const printed: string[] = [];
    const registry = createQuestionRegistry();
    const outcome = await registry.ask({ files, model, questionId: "q-1", documentIds: [log.id], messages: [{ role: "user", text: "Summarize the errors" }], onText: (d) => printed.push(d), retry: { sleep: async () => {} } }).then((r) => r, (e: unknown) => e);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/cut off/);
    expect(model.requests).toHaveLength(2);
    expect(partialResultOf(outcome)?.text).toBe(printed.join(""));
  });
  it("registry.ask with onEvent too: sent again once, and the take-back reaches the caller", async () => {
    const { files, log } = await library();
    const model = fakeModel([calls([search("c1", log.id)]), cutter("There are 51 errors, mostly in worker-3 and"), says("There are 51 errors.")]);
    const notices: AskEvent[] = [];
    const registry = createQuestionRegistry();
    const result = await registry.ask({ files, model, questionId: "q-1", documentIds: [log.id], messages: [{ role: "user", text: "Summarize the errors" }], onText: () => {}, onEvent: (e) => { if (e.type === "notice" && e.code === "answer_retried") notices.push(e); }, retry: { sleep: async () => {} } });
    expect(result.text).toBe("There are 51 errors.");
    expect(model.requests).toHaveLength(3);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ discardText: true });
  });
  it("registry.askStream: sent again once (the stream listens)", async () => {
    const { files, log } = await library();
    const model = fakeModel([calls([search("c1", log.id)]), cutter("There are 51 errors, mostly in worker-3 and"), says("There are 51 errors.")]);
    const registry = createQuestionRegistry();
    const stream = registry.askStream({ files, model, questionId: "q-1", documentIds: [log.id], messages: [{ role: "user", text: "Summarize the errors" }], retry: { sleep: async () => {} } });
    const codes: string[] = [];
    for await (const event of stream) if (event.type === "notice") codes.push(event.code);
    expect((await stream.result).text).toBe("There are 51 errors.");
    expect(model.requests).toHaveLength(3);
    expect(codes).toContain("answer_retried");
  });
  it("registry.ask: a joiner with onText alone keeps the run from being sent again", async () => {
    const { files, log } = await library();
    const registry = createQuestionRegistry();
    const asked = { files, questionId: "q-1", documentIds: [log.id], messages: [{ role: "user" as const, text: "Summarize the errors" }], retry: { sleep: async () => {} } };
    const joinerText: string[] = [];
    let joiner: Promise<unknown> | undefined;
    const model = fakeModel([calls([search("c1", log.id)]), (_r, _c, hooks) => {
      hooks.onText?.("There are 51 errors, mostly in worker-3 and");
      joiner = registry.ask({ ...asked, model, onText: (d) => joinerText.push(d) }).then((r) => r, (e: unknown) => e);
      return cutError();
    }, says("There are 51 errors.")]);
    const first = await registry.ask({ ...asked, model, onText: () => {}, onEvent: () => {} }).then((r) => r, (e: unknown) => e);
    expect(first).toBeInstanceOf(Error);
    expect((first as Error).message).toMatch(/cut off/);
    expect(await joiner).toBeInstanceOf(Error);
    expect(model.requests).toHaveLength(2);
    expect(joinerText.join("")).not.toContain("There are 51 errors.There");
  });
});
