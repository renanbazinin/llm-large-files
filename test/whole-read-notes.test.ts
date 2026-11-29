// CIT-13 in a whole-file read (0.99.16, u4, decisions 73-77): each part's notes are checked against
// the part's own lines before the merge, each merge reply against the parts its batch covers, and the
// read's answer against the parts it was written from. A part that could not be read is named in
// words in its merge header and in the result's note. With u4 off, the read sends what 0.99.15 sent.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskEvent, type GenerateText, type ToolOptions } from "../src/index.js";
import { sseMessageOf } from "../src/node/index.js";
import { ALL_UNITS_OFF, ALL_UNITS_ON, UNITS, type Units } from "../src/units.js";
import { calls, fakeModel, says, utf8 } from "./fake-model.js";

type Sent = { system: string; prompt: string };

/** A lease of 180 numbered clauses under one heading, read in parts of about 1,500 tokens. */
async function lease() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10, mapChunkTokens: 1_500 } });
  const clauses = Array.from({ length: 180 }, (_, index) => `${index + 1}. The tenant pays a late fee of ${(index % 9) + 1}% under clause ${index + 1} of this lease.`);
  const meta = await files.ingest({ name: "lease.md", bytes: utf8(`# Lease\n\n${clauses.join("\n")}`) });
  return { files, meta };
}

const partOf = (prompt: string) => {
  const match = /^Document: lease\.md, lines (\d+)-(\d+)/.exec(prompt);
  return match ? { from: Number(match[1]), to: Number(match[2]) } : undefined;
};

/**
 * Reads the lease whole. `notes(part, index)` gives a part's notes (it may throw, for a part that
 * cannot be read); `merge` and `final` the replies of the later steps.
 */
async function read(units: Units, replies: {
  notes: (part: { from: number; to: number }, index: number) => string;
  merge?: (prompt: string) => string;
  final?: (prompt: string) => string;
}) {
  const { files, meta } = await lease();
  const sent: Sent[] = [];
  const starts: number[] = [];
  const generate: GenerateText = async ({ system, prompt }) => {
    sent.push({ system, prompt });
    const part = partOf(prompt);
    if (part) {
      if (!starts.includes(part.from)) starts.push(part.from);
      starts.sort((left, right) => left - right);
      return replies.notes(part, starts.indexOf(part.from));
    }
    if (system.startsWith("You merge")) return replies.merge ? replies.merge(prompt) : "Merged notes.";
    return replies.final ? replies.final(prompt) : "The answer.";
  };
  const tools = files.tools([meta], { generate, retry: { retries: 0 }, [UNITS]: units } as ToolOptions);
  const result = await tools.execute("analyze_whole_document", { document_id: meta.id, task: "List the late fees." });
  const parts = sent.filter((request) => partOf(request.prompt)).map((request) => partOf(request.prompt)!).sort((left, right) => left.from - right.from);
  return { result, sent, parts, meta, files };
}

const finalOf = (sent: Sent[]) => sent.find((request) => request.system.startsWith("You write a complete answer"))!.prompt;

describe("part notes, checked against their own part", () => {
  const notes = (part: { from: number; to: number }) => `Fee in this part (L${part.from + 2}). In another part (L${part.from > 100 ? 5 : 150}). Past the end (L9999). Lines in words (שורות ${part.from + 3}, ${part.from + 4}).`;

  it("keep the part's own lines, in the L form, and drop the rest", async () => {
    const { sent, parts } = await read(ALL_UNITS_ON, { notes });
    expect(parts.length).toBeGreaterThanOrEqual(3);
    const final = finalOf(sent);
    for (const part of parts) {
      expect(final).toContain(`### Lines ${part.from}-${part.to}\nFee in this part (L${part.from + 2}). In another part. Past the end. Lines in words (L${part.from + 3}, L${part.from + 4}).`);
    }
    expect(final).not.toContain("L9999");
    expect(final).not.toContain("שורות");
  });

  it("are sent as the model wrote them with u4 off", async () => {
    const { sent, parts } = await read(ALL_UNITS_OFF, { notes });
    const final = finalOf(sent);
    for (const part of parts) expect(final).toContain(`### Lines ${part.from}-${part.to}\n${notes(part)}`);
  });

  it("keep the heading line a part was shown first", async () => {
    const { sent, parts } = await read(ALL_UNITS_ON, { notes: (part) => `The lease (L1). A fee (L${part.from}).` });
    const later = sent.filter((request) => partOf(request.prompt) && request.prompt.includes("under the heading on line 1"));
    expect(later.length).toBe(parts.length - 1);
    for (const part of parts) expect(finalOf(sent)).toContain(`### Lines ${part.from}-${part.to}\nThe lease (L1). A fee (L${part.from}).`);
  });

  it("that cite their own whole part get its clauses", async () => {
    const { sent, parts } = await read(ALL_UNITS_ON, { notes: (part) => `Notes on this part (lines ${part.from}-${part.to}): a fee (L${part.from + 1}).` });
    const final = finalOf(sent);
    // Part 1 starts at the heading, with no clause number: a heading is no unit (F26), so its number.
    expect(final).toContain(`Notes on this part (part 1 of ${parts.length}): a fee (L2).`);
    expect(final.match(/Notes on this part \(clauses \d+–\d+\): a fee/gu)).toHaveLength(parts.length - 1);
    for (const part of parts) expect(final).not.toContain(`lines ${part.from}-${part.to}`);
  });
});

describe("a part that could not be read", () => {
  const replies = {
    notes: (part: { from: number; to: number }, index: number) => {
      if (index === 1) throw new Error("boom");
      return `A fee (L${part.from + 1}). One in the failed part (L${index === 0 ? part.to + 3 : 5}).`;
    },
  };

  it("is named in clauses in its merge header and in the result's note", async () => {
    const { sent, result, parts } = await read(ALL_UNITS_ON, replies);
    const failed = parts[1]!;
    const final = finalOf(sent);
    expect(final).toMatch(new RegExp(`### A part that could not be read: clauses \\d+–\\d+\\n\\[This part could not be read: The model request failed\\.\\]`));
    expect(final).not.toContain(`### Lines ${failed.from}-${failed.to}`);
    expect(String(result.note)).toMatch(new RegExp(`^Incomplete: 1 of the ${parts.length} parts could not be read \\(clauses \\d+–\\d+\\), so this answer misses what they hold\\. Tell the user it is incomplete\\.$`));
    // The citation into the failed part is gone from the first part's notes.
    expect(final).toContain(`### Lines ${parts[0]!.from}-${parts[0]!.to}\nA fee (L${parts[0]!.from + 1}). One in the failed part.\n`);
    // The final step's sentences about the failure are those of 0.99.15.
    expect(final).toContain(`These notes cover ${parts.length - 1} of the ${parts.length} parts of lease.md (1 part(s) could not be read). Parts with nothing relevant are omitted.\nSome parts could not be read, so the notes are incomplete. Say in the answer that it is incomplete.`);
  });

  it("keeps the header and note of 0.99.15 with u4 off", async () => {
    const { sent, result, parts } = await read(ALL_UNITS_OFF, replies);
    const failed = parts[1]!;
    expect(finalOf(sent)).toContain(`### Lines ${failed.from}-${failed.to}\n[This part could not be read: The model request failed.]`);
    expect(result.note).toBe(`Incomplete: 1 of the ${parts.length} parts could not be read, so this answer misses what they hold. Tell the user it is incomplete.`);
  });

  it("is counted without a place when its lines have no certain unit", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10, mapChunkTokens: 1_500 } });
    const text = Array.from({ length: 400 }, (_, index) => `worker ${index % 7} served request ${index} in ${index % 90} ms`).join("\n");
    const meta = await files.ingest({ name: "plain.txt", bytes: utf8(text) });
    let call = 0;
    const generate: GenerateText = async ({ prompt, system }) => {
      if (prompt.startsWith("Document: ") && ++call === 2) throw new Error("boom");
      return system.startsWith("You write") ? "The answer." : "Slow (L3).";
    };
    const sent: string[] = [];
    const spy: GenerateText = async (request) => {
      sent.push(request.prompt);
      return generate(request);
    };
    const result = await files.tools([meta], { generate: spy, retry: { retries: 0 } }).execute("analyze_whole_document", { document_id: meta.id, task: "Slow requests." });
    const parts = Number(result.parts_read);
    expect(result.note).toBe(`Incomplete: 1 of the ${parts} parts could not be read, so this answer misses what they hold. Tell the user it is incomplete.`);
    expect(sent.at(-1)).toMatch(new RegExp(`### A part that could not be read: part \\d of ${parts}\\n`));
    expect(sent.at(-1)).not.toMatch(/### Lines \d+-\d+\n\[This part/);
  });
});

describe("merge replies and the answer", () => {
  it("are checked against the parts each covers", async () => {
    // Long notes, so that the parts are merged in batches.
    const filler = "The tenant pays a late fee for each clause. ".repeat(60);
    const { sent, parts, result } = await read(ALL_UNITS_ON, {
      notes: (part) => `A fee (L${part.from + 1}). ${filler}`,
      merge: (prompt) => {
        const covered = [...prompt.matchAll(/^### Lines (\d+)-(\d+)$/gmu)].map((match) => [Number(match[1]), Number(match[2])] as const);
        const outside = covered.some(([from]) => from === 1) ? 170 : 3;
        return `Merged: a fee (L${covered[0]![0] + 1}), another (L${outside}), lines ${covered[0]![0] + 1}, ${covered[0]![0] + 2}.`;
      },
      final: () => "Fees are in clauses 1 to 180 (L2, L9999). The first part (שורות 1–30). Lines 2, 3.",
    });
    const merges = sent.filter((request) => request.system.startsWith("You merge"));
    expect(merges.length).toBeGreaterThan(0);
    const final = finalOf(sent);
    expect(final).not.toMatch(/another \(L/u);
    expect(final).toMatch(/Merged: a fee \(L\d+\), another, \(L\d+, L\d+\)\./u);
    expect(parts[0]!.from).toBe(1);
    // The answer: L9999 is past the end; lines 1-30 are not a whole part, and are kept.
    expect(result.answer).toBe("Fees are in clauses 1 to 180 (L2). The first part (L1–30). (L2, L3).");
  });
});

describe("the evidence of a read", () => {
  async function ask(units: Units) {
    const { files, meta } = await lease();
    const generateText: GenerateText = async ({ prompt, system }) => {
      const part = partOf(prompt);
      if (part && part.from > 1 && part.from < 100) throw new Error("boom");
      if (part) return `A fee (L${part.from + 1}). Elsewhere (L${part.from > 100 ? 5 : 170}). Past (L9999). Words (שורה ${part.from + 2}).`;
      return system.startsWith("You write") ? "Fees (L2)." : "Merged.";
    };
    const model = fakeModel([
      calls([{ name: "analyze_whole_document", args: { document_id: meta.id, task: "List the late fees." } }]),
      says("Fees run from 1% to 9% (lease.md L2)."),
    ], { generateText });
    const events: AskEvent[] = [];
    const result = await askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "What are the late fees?" }], retry: { retries: 0 }, onEvent: (event: AskEvent) => events.push(event), [UNITS]: units } as never);
    return Object.assign(result, { events });
  }

  it("counts the citations kept, dropped by why and converted, and gives the failed parts' lines", async () => {
    const result = await ask(ALL_UNITS_ON);
    const entry = result.evidence.find((one) => one.tool === "analyze_whole_document")!;
    expect(entry.failedParts).toHaveLength(1);
    const [from, to] = entry.failedParts![0]!;
    expect(from).toBeGreaterThan(1);
    expect(to).toBeGreaterThan(from);
    // Each read part: its own line and its words kept; the other part's line, past the end, dropped.
    // The answer's L2 kept.
    const read = entry.notesChecked!;
    expect(read.dropped.pastEnd).toBeGreaterThanOrEqual(2);
    expect(read.dropped.otherPart + read.dropped.failedPart).toBeGreaterThanOrEqual(2);
    expect(read.converted).toBeGreaterThanOrEqual(2);
    expect(read.kept).toBeGreaterThanOrEqual(5);
    expect(Object.keys(read).sort()).toEqual(["converted", "dropped", "kept"]);
    // Both reach run.finish and SSE whole: numbers and line ranges, no words of the notes.
    const finish = result.events.find((event) => event.type === "run.finish")!;
    const sse = JSON.stringify(sseMessageOf(finish).data);
    expect(sse).toContain(`"notesChecked":${JSON.stringify(read)},"failedParts":${JSON.stringify(entry.failedParts)}`);
    expect(JSON.stringify(entry)).not.toMatch(/Elsewhere|Past|Words|could not be read/u);
  });

  it("gives the failed parts but no count with u4 off", async () => {
    const result = await ask(ALL_UNITS_OFF);
    const entry = result.evidence.find((one) => one.tool === "analyze_whole_document")!;
    expect(entry.failedParts).toHaveLength(1);
    expect(entry.notesChecked).toBeUndefined();
  });
});
