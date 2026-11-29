// CARD-HOOK (D23, decision 79): the card of a searched file holds text of the document (its first
// lines, outline and profiles), so it goes through the application's hook before the model gets it:
// `onCard`, or `onToolResult` in its place; `onCard: null` sends cards as they are. The context is
// shaped like a get_document_overview result, with `call.id` "card" and `card: true`.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, ModelRequestError, type AskEvent, type AskOptions, type CardContext, type PrepareOptions, type ToolResult, type ToolResultContext } from "../src/index.js";
import { CARD_HEAD_CHARACTERS } from "../src/card-hook.js";
import { CARD_LINES } from "../src/plan.js";
import { ALL_UNITS_OFF, UNITS } from "../src/units.js";
import { sseMessageOf } from "../src/node/index.js";
import { fakeModel, says, utf8 } from "./fake-model.js";

const question = (text: string) => [{ role: "user" as const, text }];
const SECRET = /\b0\d{8}\b/g;
/** A hook that masks every 9-digit ID in every string of a result, as docs/security.md's recipe does. */
const maskStrings = (value: unknown): unknown => (typeof value === "string" ? value.replace(SECRET, "#########") : Array.isArray(value) ? value.map(maskStrings) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, maskStrings(item)])) : value);
const masking = (context: ToolResultContext) => ({ result: maskStrings(context.result) as ToolResult });

/** A CSV of people with ID numbers in its first lines, in its profile, and in a heading-like column. */
async function people() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const rows = Array.from({ length: 300 }, (_, index) => `0${String(12_345_678 + (index % 4))},Name ${index},${index % 7}`);
  const meta = await files.ingest({ name: "people.csv", bytes: utf8(["ID,Name,Team", ...rows].join("\n")) });
  return { files, meta };
}

/** A Markdown file whose headings and first lines hold ID numbers. */
async function notes() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const lines = ["# Case 012345678", "", ...Array.from({ length: 600 }, (_, index) => (index % 100 === 0 ? `## Visit ${index} by 0${12_345_600 + index}` : `Line ${index}: the visitor 0${12_345_600 + index} signed in.`))];
  const meta = await files.ingest({ name: "notes.md", bytes: utf8(lines.join("\n")) });
  return { files, meta };
}

/** A log whose problems hold an ID number. */
async function log() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const lines = Array.from({ length: 600 }, (_, index) => `2026-03-01T10:${String(index % 60).padStart(2, "0")}:00Z ${index % 10 === 0 ? "ERROR" : "INFO"} user 0${12_345_678} failed with code ${index % 3}`);
  const meta = await files.ingest({ name: "app.log", bytes: utf8(lines.join("\n")) });
  return { files, meta };
}

/** The card prepare writes for `id`, with `options`. */
async function preparedCard(files: Awaited<ReturnType<typeof people>>["files"], id: string, options: PrepareOptions = {}): Promise<string> {
  return (await files.prepare([id], { tokens: 0, bytes: 0 }, options)).blocks.get(id)!;
}

describe("the card's context", () => {
  it("is shaped like a get_document_overview result, with call.id card and card: true", async () => {
    const { files, meta } = await people();
    const seen: CardContext[] = [];
    await preparedCard(files, meta.id, { owner: "user-7", onCard: (context) => void seen.push(context) } as PrepareOptions);
    expect(seen).toHaveLength(1);
    const [context] = seen;
    expect(context).toMatchObject({ call: { id: "card", name: "get_document_overview", args: { document_id: meta.id } }, documentId: meta.id, owner: "user-7", card: true });
    expect(context!.signal).toBeInstanceOf(AbortSignal);
    expect(Object.keys(context!.result)).toEqual(["document", "format", "first_lines", "outline", "table_profile"]);
    expect(context!.result).toMatchObject({ document: "people.csv", format: "csv", outline: [], table_profile: meta.tableProfile });
    expect(String(context!.result.first_lines).split("\n")).toHaveLength(CARD_LINES);
    expect(String(context!.result.first_lines)).toMatch(/^1\| ID,Name,Team\n2\| 012345678,Name 0,0/);
  });

  it("holds the outline as the card shows it, and the log's profile", async () => {
    const { files, meta } = await notes();
    const seen: CardContext[] = [];
    await preparedCard(files, meta.id, { onCard: (context) => void seen.push(context) } as PrepareOptions);
    expect(seen[0]!.result.outline).toEqual(["L1 Case 012345678", "L3   Visit 0 by 012345600", "L103   Visit 100 by 012345700", "L203   Visit 200 by 012345800", "L303   Visit 300 by 012345900", "L403   Visit 400 by 012346000", "L503   Visit 500 by 012346100"]);
    const logged = await log();
    const logs: CardContext[] = [];
    await preparedCard(logged.files, logged.meta.id, { onCard: (context) => void logs.push(context) } as PrepareOptions);
    expect(Object.keys(logs[0]!.result)).toEqual(["document", "format", "first_lines", "outline", "log_profile"]);
    expect(logs[0]!.result.log_profile).toEqual(logged.meta.logProfile);
  });
});

describe("a card verdict", () => {
  it("undefined, or the same result given back, writes the card it would be with no hook, byte for byte", async () => {
    for (const make of [people, notes, log]) {
      const { files, meta } = await make();
      for (const units of [undefined, ALL_UNITS_OFF]) {
        const withUnits = units ? { [UNITS]: units } : {};
        const plain = await preparedCard(files, meta.id, withUnits as PrepareOptions);
        expect(await preparedCard(files, meta.id, { ...withUnits, onCard: () => undefined } as PrepareOptions)).toBe(plain);
        expect(await preparedCard(files, meta.id, { ...withUnits, onCard: (context) => ({ result: context.result }) } as PrepareOptions)).toBe(plain);
        expect(await preparedCard(files, meta.id, { ...withUnits, onCard: (context) => ({ result: structuredClone(context.result) }) } as PrepareOptions)).toBe(plain);
      }
    }
  });

  it("{ result } writes the card from the fields returned: a masking hook leaves no ID in head, outline or profiles", async () => {
    for (const make of [people, notes, log]) {
      const { files, meta } = await make();
      const plain = await preparedCard(files, meta.id);
      expect(plain).toMatch(SECRET);
      const card = await preparedCard(files, meta.id, { onCard: masking } as PrepareOptions);
      expect(card.replaceAll(meta.id, "")).not.toMatch(SECRET);
      expect(card).toContain("#########");
      // Only the parts changed: the frame and the lines from the metadata are as they were.
      expect(card.split("\n").slice(0, 4)).toEqual(plain.split("\n").slice(0, 4));
      expect(card.split("\n").at(-1)).toBe(plain.split("\n").at(-1));
    }
  });

  it("drops a field left out or not well formed", async () => {
    const { files, meta } = await people();
    const card = await preparedCard(files, meta.id, { onCard: () => ({ result: { first_lines: 7, outline: "x", table_profile: { tables: "no" } } }) } as PrepareOptions);
    expect(card).not.toContain("First lines:");
    expect(card).not.toContain("Tables (");
    expect(card).not.toContain("012345678");
    const head = await preparedCard(files, meta.id, { onCard: () => ({ result: { first_lines: "1| masked" } }) } as PrepareOptions);
    expect(head).toContain("First lines:\n  1| masked\n");
    expect(head).not.toContain("Tables (");
  });

  it("cannot make the card larger: no more lines or entries, none longer than the card's own", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const many = await files.ingest({ name: "many.md", bytes: utf8(Array.from({ length: 300 }, (_, index) => (index % 3 === 0 ? `# Heading ${index}` : `Line ${index}`)).join("\n")) });
    const { meta: csv } = await people().then(async ({ meta }) => ({ meta: await files.ingest({ name: "people.csv", bytes: utf8(["ID,Name", ...Array.from({ length: 300 }, (_, index) => `${index},N${index}`)].join("\n")) }), unused: meta }));
    const { meta: logged } = await log().then(async () => ({ meta: await files.ingest({ name: "app.log", bytes: utf8(Array.from({ length: 300 }, (_, index) => `2026-03-01T10:00:00Z ${index % 2 ? "ERROR" : "WARN"} job ${index} failed`).join("\n")) }) }));
    const long = "x".repeat(1_000);
    const onCard = () => ({
      result: {
        first_lines: Array.from({ length: 100 }, () => long).join("\n"),
        outline: Array.from({ length: 100 }, () => long),
        log_profile: { levels: Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`L${index}${long}`, 1])), firstTimestamp: long, lastTimestamp: long, topIssues: Array.from({ length: 50 }, () => ({ level: long, count: 1, template: long, firstLine: 1 })) },
        table_profile: { tables: Array.from({ length: 50 }, () => ({ table: long, rows: 1, columns: Array.from({ length: 50 }, () => ({ name: long, type: "text", filled: 1, distinct: 1, top: Array.from({ length: 50 }, () => [long, 1]) })) })) },
      },
    });
    for (const meta of [many, csv, logged]) {
      const plain = await preparedCard(files, meta.id);
      const card = await preparedCard(files, meta.id, { onCard } as PrepareOptions);
      // No line or value longer than the card's own at its place: the card does not grow.
      expect(card.length).toBeLessThanOrEqual(plain.length);
      const lines = card.split("\n");
      expect(lines.length).toBeLessThanOrEqual(plain.split("\n").length);
      const head = lines.slice(lines.indexOf("First lines:") + 1, -1);
      expect(head).toHaveLength(CARD_LINES);
      for (const line of head) expect(line.length).toBeLessThanOrEqual(2 + CARD_HEAD_CHARACTERS);
      expect(lines.every((line) => !line.includes(long))).toBe(true);
      if (meta === many) {
        expect(lines.find((line) => line.startsWith("Outline ("))).toBe("Outline (40 of 100 headings):");
        expect(lines.filter((line) => /^ {2}x+$/.test(line))).toHaveLength(40 + CARD_LINES);
      }
      // No part the card did not have: a Markdown file gets no log or table profile.
      if (meta !== logged) expect(card).not.toContain("Log levels:");
      if (meta !== csv) expect(card).not.toContain("Tables (");
      // No more problems than the card had: two message shapes.
      if (meta === logged) expect(lines.filter((line) => line.startsWith("  [x")).length).toBe(logged.logProfile!.topIssues.length);
      // No more tables than the card had: one.
      if (meta === csv) expect(lines.slice(lines.findIndex((line) => line.startsWith("Tables (")) + 1).filter((line) => /^ {2}x+: /.test(line))).toHaveLength(1);
    }
  });

  it("{ reject } keeps the header, document_id, sizes and how to read it, and none of the parts", async () => {
    const { files, meta } = await people();
    const plain = (await preparedCard(files, meta.id)).split("\n");
    const card = await preparedCard(files, meta.id, { onCard: () => ({ reject: "Withheld by policy." }) } as PrepareOptions);
    const lines = card.split("\n");
    expect(lines.slice(0, 4)).toEqual(plain.slice(0, 4));
    expect(lines.at(-1)).toBe(plain.at(-1));
    expect(card).toContain("The first lines, outline and profiles of this file are not shown: Withheld by policy.");
    expect(card).not.toContain("First lines:");
    expect(card).not.toContain("Tables (");
    expect(card).not.toContain("012345678");
  });

  it("thrown, or of another shape, fails the call", async () => {
    const { files, meta } = await people();
    await expect(preparedCard(files, meta.id, { onCard: () => { throw new Error("DLP is down"); } } as PrepareOptions)).rejects.toThrow("DLP is down");
    await expect(preparedCard(files, meta.id, { onCard: () => ({ result: "masked" }) } as unknown as PrepareOptions)).rejects.toThrow(TypeError);
    await expect(preparedCard(files, meta.id, { onCard: () => "masked" } as unknown as PrepareOptions)).rejects.toThrow(/The card hook \(onCard, or onToolResult in its place\) returned a string of 6 characters/);
    await expect(preparedCard(files, meta.id, { onCard: "mask" } as unknown as PrepareOptions)).rejects.toThrow(/onCard must be a function or null/);
  });
});

describe("cards in a question", () => {
  it("go through onToolResult when onCard is left out, once per card, with no event, step or evidence for the call", async () => {
    const { files, meta } = await people();
    const seen: ToolResultContext[] = [];
    const events: AskEvent[] = [];
    const model = fakeModel([says("Done.")]);
    const result = await askWithFiles({ files, model, documentIds: [meta.id], messages: question("Who?"), onEvent: (event) => events.push(event), onToolResult: (context) => { seen.push(context); return masking(context); } });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ call: { id: "card" }, card: true });
    expect(JSON.stringify(model.requests[0]!.messages).replaceAll(meta.id, "")).not.toMatch(SECRET);
    expect(result.evidence).toEqual([]);
    expect(result.steps).toEqual([]);
    expect(events.filter((event) => event.type.startsWith("tool."))).toEqual([]);
  });

  it("go through onCard in place of onToolResult, and as they are with onCard: null", async () => {
    const { files, meta } = await people();
    const byTool: ToolResultContext[] = [];
    const byCard: CardContext[] = [];
    const onToolResult = (context: ToolResultContext) => { byTool.push(context); return masking(context); };
    const own = fakeModel([says("Done.")]);
    await askWithFiles({ files, model: own, documentIds: [meta.id], messages: question("Who?"), onToolResult, onCard: (context) => { byCard.push(context); return undefined; } });
    expect(byCard).toHaveLength(1);
    expect(byTool).toHaveLength(0);
    expect(JSON.stringify(own.requests[0]!.messages)).toMatch(SECRET);
    const none = fakeModel([says("Done.")]);
    await askWithFiles({ files, model: none, documentIds: [meta.id], messages: question("Who?"), onToolResult, onCard: null });
    expect(byTool).toHaveLength(0);
    const plain = fakeModel([says("Done.")]);
    await askWithFiles({ files, model: plain, documentIds: [meta.id], messages: question("Who?") });
    expect(JSON.stringify(none.requests)).toBe(JSON.stringify(plain.requests));
  });

  it("refuses an onCard that is not a function or null before any request, and ends the question on a throw", async () => {
    const { files, meta } = await people();
    const model = fakeModel([says("Done.")]);
    await expect(askWithFiles({ files, model, documentIds: [meta.id], messages: question("Who?"), onCard: "mask" } as unknown as AskOptions)).rejects.toThrow(/onCard must be a function or null/);
    await expect(askWithFiles({ files, model, documentIds: [meta.id], messages: question("Who?"), onToolResult: () => { throw new Error("DLP is down"); } })).rejects.toThrow("DLP is down");
    expect(model.requests).toHaveLength(0);
  });

  it("marks the document redacted for its sources when the hook changed the card", async () => {
    const { files, meta } = await people();
    const answer = "Name 3 is on team 3 (people.csv L5).";
    const changed = await askWithFiles({ files, model: fakeModel([says(answer)]), documentIds: [meta.id], messages: question("Who?"), citationMarkers: "remove", sources: "on", onCard: masking });
    expect(changed.sources?.length).toBeGreaterThan(0);
    expect(changed.sources!.every((source) => source.redacted === true)).toBe(true);
    const same = await askWithFiles({ files, model: fakeModel([says(answer)]), documentIds: [meta.id], messages: question("Who?"), citationMarkers: "remove", sources: "on", onCard: (context) => ({ result: context.result }) });
    expect(same.sources?.length).toBeGreaterThan(0);
    expect(same.sources!.some((source) => source.redacted === true)).toBe(false);
  });
});

// Review round 1 of 0.99.16 (F34, F44, F45): the hook runs once per card per question, also when
// the question is planned again, and its mistakes never put text of the document in an error.
describe("the card hook, once per card per question (F34)", () => {
  const count = (seen: CardContext[]) => seen.reduce<Record<string, number>>((counts, context) => ({ ...counts, [context.documentId!]: (counts[context.documentId!] ?? 0) + 1 }), {});
  async function two() {
    const { files, meta: people_ } = await people();
    const other = await files.ingest({ name: "other.csv", bytes: utf8(["A,B", ...Array.from({ length: 300 }, (_, index) => `${index},${index * 2}`)].join("\n")) });
    return { files, people: people_, other };
  }

  it("onMissingDocuments { replace }: the card of a document planned twice goes through the hook once", async () => {
    const { files, people: peopleMeta, other } = await two();
    const seen: CardContext[] = [];
    const model = fakeModel([says("Done.")]);
    const result = await askWithFiles({
      files, model, documentIds: [peopleMeta.id, "gone-1"], messages: question("Who?"),
      onMissingDocuments: () => ({ replace: { "gone-1": other.id } }),
      onCard: (context) => { seen.push(context); return masking(context); },
    });
    expect(result.answered).toBe(true);
    expect(model.requests).toHaveLength(1);
    expect(count(seen)).toEqual({ [peopleMeta.id]: 1, [other.id]: 1 });
    // The verdict given once still writes the card of the plan that is sent.
    expect(JSON.stringify(model.requests[0]!.messages)).not.toMatch(SECRET);
  });

  it("a provider window rejection (planned again): each card goes through the hook once", async () => {
    const { files, people: peopleMeta, other } = await two();
    const seen: CardContext[] = [];
    let first = true;
    const model = fakeModel([() => {
      if (first) {
        first = false;
        return new ModelRequestError("This model's maximum context length is 8192 tokens. However, your messages resulted in 21000 tokens.", 400);
      }
      return says("Answered.");
    }]);
    const result = await askWithFiles({ files, model, documentIds: [peopleMeta.id, other.id], messages: question("Who?"), onCard: (context) => { seen.push(context); return masking(context); } });
    expect(model.requests).toHaveLength(2);
    expect(result.steps[0]).toMatch(/planned again/);
    expect(count(seen)).toEqual({ [peopleMeta.id]: 1, [other.id]: 1 });
    for (const request of model.requests) expect(JSON.stringify(request.messages)).not.toMatch(SECRET);
  });

  it("a card that differs is a card of its own: two questions each call the hook", async () => {
    const { files, people: peopleMeta } = await two();
    const seen: CardContext[] = [];
    const onCard = (context: CardContext) => { seen.push(context); return undefined; };
    await askWithFiles({ files, model: fakeModel([says("Done.")]), documentIds: [peopleMeta.id], messages: question("Who?"), onCard });
    await askWithFiles({ files, model: fakeModel([says("Done.")]), documentIds: [peopleMeta.id], messages: question("Who?"), onCard });
    expect(seen).toHaveLength(2);
  });
});

describe("a card hook's mistake (F44, F45)", () => {
  for (const via of ["onCard", "onToolResult"] as const) {
    it(`does not put what the hook returned (text of the document) in run.error or SSE (${via})`, async () => {
      const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
      const lines = ["Jane Roe 012345678 salary 250000", ...Array.from({ length: 600 }, (_, index) => `Line ${index}: text.`)];
      const meta = await files.ingest({ name: "a.txt", bytes: utf8(lines.join("\n")) });
      for (const hook of [
        // The usual DLP mistake: the masked copy itself, without { result }.
        (context: ToolResultContext) => maskStrings(context.result) as never,
        // A string: the first lines, masked.
        (context: ToolResultContext) => String(context.result.first_lines) as never,
      ]) {
        const events: AskEvent[] = [];
        const outcome = askWithFiles({ files, model: fakeModel([says("Done.")]), documentIds: [meta.id], messages: question("Who?"), onEvent: (event) => events.push(event), [via]: hook });
        await expect(outcome).rejects.toThrow(TypeError);
        await expect(outcome).rejects.toThrow(/^The card hook \(onCard, or onToolResult in its place\) returned (an object with the keys document, format, first_lines, outline|a string of \d+ characters): it must return/);
        const error = events.find((event) => event.type === "run.error")!;
        const sse = JSON.stringify(sseMessageOf(error as never));
        expect(sse).not.toContain("Jane Roe");
        expect(sse).not.toContain("250000");
      }
    });
  }
});
