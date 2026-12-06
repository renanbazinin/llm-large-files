// AL-8 (0.99.18): `onPartRead`, the application's say on each model request of a whole-file read.
// The parts of a file go to the model inside the read, where `onToolResult` never saw them: the
// hook is given what each request sends and what comes back, may put another text in its place,
// and may refuse it. A part it refuses is a part that could not be read. A hook that returns
// nothing changes no request by a byte.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskEvent, type GenerateText, type PartReadContext, type PartReadHook } from "llm-large-files";
import { calls, fakeModel, says, utf8 } from "./fake-model.js";

const PLANTED = "QZIBAN4471";

/** A lease of 180 clauses, read in parts of about 1,500 tokens; clause 60 holds a value to mask. */
async function lease() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10, mapChunkTokens: 1_500 } });
  const clauses = Array.from({ length: 180 }, (_, index) => `${index + 1}. The tenant pays a late fee of ${(index % 9) + 1}% under clause ${index + 1}${index === 59 ? `, to account ${PLANTED}` : ""}.`);
  const meta = await files.ingest({ id: "lease-1", name: "lease.md", bytes: utf8(`# Lease\n\n${clauses.join("\n")}`) });
  return { files, meta };
}

type Sent = { system: string; prompt: string };
const isPart = (prompt: string) => /^Document: lease\.md, lines \d+-\d+/.test(prompt);

/** A part reader that notes what it is sent, and answers each kind of request. */
function reader() {
  const sent: Sent[] = [];
  const generate: GenerateText = async ({ system, prompt }) => {
    sent.push({ system, prompt });
    if (isPart(prompt)) return `Fees found${prompt.includes(PLANTED) ? ` for ${PLANTED}` : ""}.`;
    return system.startsWith("You merge") ? "Merged notes." : "The answer.";
  };
  return { sent, generate };
}

/** Reads the lease whole through the tool set, with a hook. */
async function read(onPartRead: PartReadHook | undefined, args: Record<string, unknown> = {}) {
  const { files, meta } = await lease();
  const { sent, generate } = reader();
  const tools = files.tools([meta], { generate, retry: { retries: 0 } });
  const output = tools.executeWithFiles("analyze_whole_document", { document_id: meta.id, task: "List the late fees.", ...args }, {}, onPartRead ? { onPartRead } : {});
  return { output, sent };
}

describe("onPartRead", () => {
  it("is given each request of the read before it is sent and when its reply came, with the part's lines", async () => {
    const seen: PartReadContext[] = [];
    const { output, sent } = await read((context) => void seen.push(context));
    const { result } = await output;
    expect(result.parts_read).toBeGreaterThan(2);
    // Twice a request, in order: the request, then its reply.
    const parts = seen.filter((context) => context.purpose === "part");
    const requests = parts.filter((context) => context.stage === "request");
    expect(requests).toHaveLength(result.parts_read as number);
    expect(parts.filter((context) => context.stage === "reply")).toHaveLength(requests.length);
    for (const context of seen) expect(context).toMatchObject({ documentId: "lease-1", document: "lease.md" });
    // The parts cover the file with no gap, and each request's text is what was sent, lines and all.
    const ranges = requests.map((context) => context.lines!).sort((left, right) => left[0] - right[0]);
    expect(ranges[0]![0]).toBe(1);
    for (let index = 1; index < ranges.length; index++) expect(ranges[index]![0]).toBe(ranges[index - 1]![1] + 1);
    expect(ranges.at(-1)![1]).toBe(182);
    for (const context of requests) {
      expect(sent.map((request) => request.prompt)).toContain(context.text);
      expect(context.text).toContain(`${context.lines![0]}| `);
      expect(context.detail).toMatch(/^part \d+ of \d+$/);
    }
    expect(parts.find((context) => context.stage === "reply")!.text).toMatch(/^Fees found/);
    // The steps after the parts are told too, with no lines.
    const final = seen.filter((context) => context.purpose === "final");
    expect(final.map((context) => context.stage)).toEqual(["request", "reply"]);
    expect(final[0]).toMatchObject({ detail: "the answer" });
    expect(final[0]!.lines).toBeUndefined();
    expect(final[1]!.text).toBe("The answer.");
  });

  it("changes no request when it returns nothing", async () => {
    const [without, withHook] = [await read(undefined), await read(() => undefined)];
    const [plain, hooked] = [await without.output, await withHook.output];
    expect(withHook.sent.map((request) => request.prompt).sort()).toEqual(without.sent.map((request) => request.prompt).sort());
    expect(hooked.result).toEqual(plain.result);
  });

  it("puts another text in place of what a part sends: the model never gets what was masked", async () => {
    const masked = await read((context) => (context.stage === "request" && context.text.includes(PLANTED) ? { text: context.text.replaceAll(PLANTED, "[account]") } : undefined));
    const { result } = await masked.output;
    expect(JSON.stringify(masked.sent)).not.toContain(PLANTED);
    expect(JSON.stringify(masked.sent)).toContain("to account [account]");
    expect(JSON.stringify(result)).not.toContain(PLANTED);
    // Without the hook the part goes as it is, and the notes repeat it.
    const plain = await read(undefined);
    await plain.output;
    expect(JSON.stringify(plain.sent)).toContain(PLANTED);
  });

  it("puts another text in place of what comes back", async () => {
    const replies: string[] = [];
    const { output, sent } = await read((context) => {
      if (context.stage !== "reply" || context.purpose !== "part") return undefined;
      replies.push(context.text);
      return { text: context.text.replaceAll(PLANTED, "[account]") };
    });
    await output;
    expect(replies.some((reply) => reply.includes(PLANTED))).toBe(true);
    // The notes go on to the next step as the hook left them.
    const later = sent.filter((request) => !isPart(request.prompt));
    expect(later.length).toBeGreaterThan(0);
    expect(JSON.stringify(later)).not.toContain(PLANTED);
  });

  it("counts a part it refuses as a part that could not be read, never sent, and tells the model why in its own words", async () => {
    const { output, sent } = await read((context) => (context.stage === "request" && context.text.includes(PLANTED) ? { reject: "This part holds payment details." } : undefined));
    const { result } = await output;
    expect(result).toMatchObject({ parts_that_failed: 1 });
    expect(JSON.stringify(sent)).not.toContain(PLANTED);
    expect(sent.filter((request) => isPart(request.prompt))).toHaveLength((result.parts_read as number) - 1);
    // The notes the answer is written from say so, with the application's reason.
    const final = sent.find((request) => request.system.startsWith("You write a complete answer"))!.prompt;
    expect(final).toContain("This part could not be read: This part holds payment details.");
    expect(final).toContain("Say in the answer that it is incomplete.");

    // Every part refused: no read was made, and the call says why.
    const all = await read(() => ({ reject: "Whole-file reads of this file are not allowed." }));
    expect((await all.output).result.error).toMatch(/^Could not read any part of lease\.md: Whole-file reads of this file are not allowed\./);
    expect(all.sent).toHaveLength(0);
  });

  it("is asked for a read that lists items too", async () => {
    const seen: PartReadContext[] = [];
    const { files, meta } = await lease();
    const sent: Sent[] = [];
    const generate: GenerateText = async ({ system, prompt }) => {
      sent.push({ system, prompt });
      return "";
    };
    const tools = files.tools([meta], { generate, retry: { retries: 0 } });
    await tools.executeWithFiles("analyze_whole_document", { document_id: meta.id, task: "List the late fees.", output: "items" }, {}, {
      onPartRead: (context) => {
        seen.push(context);
        return context.stage === "request" ? { text: context.text.replaceAll(PLANTED, "[account]") } : undefined;
      },
    });
    expect(seen.filter((context) => context.stage === "request").length).toBe(sent.length);
    expect(seen.every((context) => context.purpose === "part" && context.lines !== undefined)).toBe(true);
    expect(JSON.stringify(sent)).not.toContain(PLANTED);
  });

  it("stops the read when it throws, or returns what is no verdict: the call throws, and gives the model no result", async () => {
    const boom = new Error("The masking service is down.");
    const thrown = await read((context) => {
      if (context.stage === "request" && context.text.includes(PLANTED)) throw boom;
      return undefined;
    });
    await expect(thrown.output).rejects.toBe(boom);
    const odd = await read(() => ({ masked: true }) as never);
    await expect(odd.output).rejects.toThrow(new TypeError('onPartRead returned ["masked"]: it must return { text }, { reject: "why" } or undefined.'));
    const empty = await read(() => ({ reject: "  " }));
    await expect(empty.output).rejects.toThrow(TypeError);
  });
});

describe("AskOptions.onPartRead", () => {
  async function ask(onPartRead: PartReadHook) {
    const { files, meta } = await lease();
    const { sent, generate } = reader();
    const model = fakeModel([calls([{ id: "c1", name: "analyze_whole_document", args: { document_id: meta.id, task: "List the late fees." } }]), says("Fees of 1% to 9%.")], { generateText: generate });
    const events: AskEvent[] = [];
    const outcome = await askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "Which late fees?" }], retry: { retries: 0 }, onPartRead, onEvent: (event) => events.push(event) })
      .then((result) => ({ result }), (error: unknown) => ({ error }));
    return { ...outcome, events, sent, model };
  }

  it("is told which call the read is of, and what it refuses shows in the evidence and the events", async () => {
    const seen: PartReadContext[] = [];
    const run = await ask((context) => {
      seen.push(context);
      return context.stage === "request" && context.text.includes(PLANTED) ? { reject: "Payment details." } : undefined;
    });
    expect(new Set(seen.map((context) => context.callId))).toEqual(new Set(["call_1"]));
    const { result } = run as { result: Awaited<ReturnType<typeof askWithFiles>> };
    const refused = seen.find((context) => context.stage === "request" && context.text.includes(PLANTED))!;
    expect(result.evidence[0]).toMatchObject({ tool: "analyze_whole_document", whole: true, failedParts: [refused.lines] });
    expect(run.events.find((event) => event.type === "notice" && event.code === "read_incomplete")).toMatchObject({ counts: { failed: 1 } });
    // What the model was sent, in the read and in the chat, never holds the part.
    expect(JSON.stringify(run.sent)).not.toContain(PLANTED);
    expect(JSON.stringify(run.model.requests)).not.toContain(PLANTED);
  });

  it("fails the question with what the hook threw", async () => {
    const boom = new Error("The masking service is down.");
    const run = await ask(() => {
      throw boom;
    });
    expect((run as { error: unknown }).error).toBe(boom);
    expect(run.events.at(-1)).toMatchObject({ type: "run.error" });
    // The read's call ended with the turn, and the model was asked nothing more.
    expect(run.model.requests).toHaveLength(1);
  });
});
