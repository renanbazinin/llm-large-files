// The docs of 0.99.17 say what 0.99.17 does (review round 1, group "docs": G26, G33, G45-G54).
// Most checks read the docs; where the docs describe the code, the code is run too.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { askWithFiles, assistantTurnOf, createLargeFiles, MemoryDocumentStore, type AskEvent } from "llm-large-files";
import { withRetry } from "../src/retry.js";
import { toolResultSummary } from "../src/tools.js";
import { calls, fakeModel, says, serviceLog, utf8 } from "./fake-model.js";
import { book } from "./workbook-fixtures.js";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
/** The text with every run of white space made one space, so a sentence is found across line breaks. */
const flat = (path: string) => read(path).replace(/\s+/g, " ");
const changelog = read("CHANGELOG.md");
const entry = changelog.slice(changelog.indexOf("## 0.99.17"), changelog.indexOf("\n## 0.99.16"));
const upgrading = entry.slice(entry.indexOf("### Upgrading"), entry.indexOf("### New"));

describe("G26: a record with no sources", () => {
  it("a default-settings (keep) record has no sources and goes as stored; the reference and JSDoc say keep mode is one", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const rows: Array<[number, Array<string | number>]> = [[1, ["Budget 2026 (thousands)"]], [2, ["Dept", "Q1", "Q2"]], ...Array.from({ length: 10 }, (_, i): [number, Array<string | number>] => [i + 3, [`Dept ${i + 1}`, 100 + i, 200 + i]])];
    const meta = await files.ingest({ id: "budget-1", name: "budget.xlsx", bytes: await book([{ name: "Budget", rows }, { name: "Notes", rows: [[1, ["n"]], [2, ["x"]]] }]) });
    const keep = await askWithFiles({ files, model: fakeModel([says("Dept 4 spent 103 (budget.xlsx L8).")]), documentIds: [meta.id], messages: [{ role: "user", text: "Dept 4 Q1?" }] });
    expect(keep.sources).toBeUndefined();
    expect(assistantTurnOf(keep, [meta.id])!.text).toBe("Dept 4 spent 103 (budget.xlsx L8).");

    const doc = flat("docs/reference/ask.md");
    const at = doc.indexOf("A record with no `sources`");
    expect(doc.slice(at, at + 140)).toMatch(/citationMarkers: "keep"/);
    expect(read("src/history.ts").replace(/\n\s*\*\s*/g, " ")).toMatch(/citationMarkers "keep" \(the default\) has no sources/);
    // The changelog's rewrite of a workbook citation holds for a record with sources only.
    const fixed = entry.replace(/\s+/g, " ");
    expect(fixed).toMatch(/`assistantTurnOf` rewrites it as the row \("\(budget\.xlsx, תקציב, Row 32\)"\) for an answer stored with its `sources`/);
  });
});

describe("G33: keepChars is in UTF-16 code units", () => {
  it("every page that defines keepChars says so", () => {
    const row = read("docs/reference/events.md").split("\n").find((l) => l.startsWith("| `keepChars`"))!;
    expect(row).toMatch(/UTF-16/);
    expect(flat("docs/guides/errors-and-reliability.md")).toMatch(/`keepChars` is the length of the text the page was sent before the request taken back, in UTF-16 code units/);
    expect(read("docs/reference/ask.md").split("\n").find((l) => l.startsWith("| `remarks` |"))).toMatch(/UTF-16/);
    expect(read("docs/guides/chatbot.md").split("\n").find((l) => l.startsWith("| `notice` |"))).toMatch(/UTF-16/);
    const jsdoc = read("src/events.ts");
    expect(jsdoc.slice(jsdoc.indexOf("With `discardText`: how many"), jsdoc.indexOf("keepChars?: number;"))).toMatch(/UTF-16/);
  });
});

describe("G45: what an app that sets nothing gets", () => {
  it("Upgrading names AskResult.remarks and the remark notice, and the line on options does not say remarks change nothing", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000 } });
    const log = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(5_000)) });
    const events: AskEvent[] = [];
    const model = fakeModel([
      calls([{ id: "c1", name: "search_document", args: { document_id: log.id, query: "ERROR", mode: "exact", max_results: 3 } }], { text: "Let me check." }),
      says("There are 51 errors."),
    ]);
    const result = await askWithFiles({ files, model, documentIds: [log.id], messages: [{ role: "user", text: "How many errors?" }], onEvent: (event) => events.push(event) });
    expect(result.remarks).toEqual([{ requestId: "req_1", text: "Let me check." }]);
    expect(events.some((event) => event.type === "notice" && event.code === "remark")).toBe(true);

    const flatEntry = entry.replace(/\s+/g, " ");
    expect(flatEntry).not.toMatch(/`history`, `remarks`, `answerWithinMs`, `wholeReadConcurrency`, `maxConcurrentModelRequests` and `ChatTurn.attachments` change nothing unless set/);
    expect(upgrading).toMatch(/`AskResult\.remarks`[^.]*(whenever|nothing set|unset)/);
    expect(upgrading).toMatch(/`remark` notice/);
    expect(upgrading).toMatch(/must be an array of document IDs/);
  });
});

describe("G46: Upgrading names the new NoticeCode members", () => {
  it("does not claim one exception, and names remark as a NoticeCode member", () => {
    expect(upgrading).not.toContain("Code written for 0.99.16 compiles, with one exception");
    expect(upgrading).toMatch(/`NoticeCode` has one more member, `"remark"`[^]*TS2322/);
    expect(upgrading.replace(/\s+/g, " ")).toMatch(/notice has `keepChars` and `requestId`/);
  });
});

describe("G47: guides that narrow documentIds say what it costs the history", () => {
  it("costs-and-limits and storage name history.unplanned where they pick documents per question", () => {
    const around = (text: string, needle: string, lines = 6) => {
      const at = text.split("\n").findIndex((line) => line.includes(needle));
      expect(at, needle).toBeGreaterThanOrEqual(0);
      return text.split("\n").slice(Math.max(0, at - lines), at + lines).join("\n");
    };
    expect(around(read("docs/guides/costs-and-limits.md"), "Name in `documentIds` only the documents")).toMatch(/unplanned/);
    expect(around(read("docs/guides/storage.md"), "export async function documentsFor", 4)).toMatch(/unplanned/);
  });
});

describe("G48: the guides describe 0.99.17's shortening", () => {
  it("no guide gives the round order as the default, nor says a whole document becomes searched as the chat grows", () => {
    const stale = /all but the last three tool rounds, then all but the last two, then all but the last one|results of all but the last three tool rounds are replaced/;
    for (const path of ["docs/how-it-works.md", "docs/guides/conversations.md", "docs/guides/errors-and-reliability.md"]) {
      const text = flat(path);
      // The round order may stay, named as the one of 0.99.16: only next to "0.99.16".
      const hits = [...text.matchAll(new RegExp(stale, "g"))].filter((hit) => !/0\.99\.16/.test(text.slice(Math.max(0, hit.index! - 160), hit.index! + 260)));
      expect(hits.map((hit) => `${path}: ${hit[0]}`)).toEqual([]);
    }
    expect(flat("docs/guides/conversations.md")).not.toMatch(/As the history grows, a document that went in whole may be searched instead/);
    expect(flat("docs/how-it-works.md")).not.toMatch(/Before the first request\*\* \(new in 0\.9\.0\), when the stored rounds of earlier questions make it larger than the room it has in tokens, their results are replaced the same way/);
    // Results are shortened only when a request does not fit: no guide says one past 80% is shortened to 60%.
    for (const path of ["docs/how-it-works.md", "docs/guides/conversations.md", "docs/guides/costs-and-limits.md"]) {
      expect(flat(path), path).not.toMatch(/80%[^.]*60%/);
      expect(flat(path), path).toMatch(/only until it fits/);
    }
  });
});

describe("G49: the retry bounds the docs give", () => {
  it("a request can be tried 8 times with the defaults, and the docs say so", async () => {
    const statuses = [503, 503, 503, 429, 429, 429, 429];
    let attempts = 0;
    const result = await withRetry(async () => {
      const status = statuses[attempts++];
      if (status !== undefined) throw Object.assign(new Error(`HTTP ${status}`), { status });
      return "ok";
    }, { retry: { sleep: async () => {}, random: () => 0 } });
    expect([result, attempts]).toEqual(["ok", 8]);
    expect(flat("docs/guides/errors-and-reliability.md")).not.toContain("tried up to 4 times (5 for a 429 that names no wait)");
    expect(flat("docs/guides/errors-and-reliability.md")).toMatch(/tried up to 8 times/);
    const security = flat("docs/security.md");
    expect(security).not.toContain("a request that failed is retried (`retry.retries`, 3 by default). One");
    expect(security).toMatch(/a 429 that names no wait has up to 4 retries of its own[^.]*8 tries of one request at most/);
  });
});

describe("G50: wholeReadConcurrency is per read", () => {
  it("deployment.md and ask.md do not credit it with the per-question cap's measurement", () => {
    const doc = read("docs/guides/deployment.md");
    const para = doc.slice(doc.indexOf("`wholeReadConcurrency` (`AskOptions`"), doc.indexOf("## A shared store"));
    expect(para).not.toMatch(/cap of 4 per question/);
    expect(para).not.toMatch(/keeps one question from taking many turns at once/);
    expect(read("docs/reference/ask.md")).not.toMatch(/keeps one question from taking many requests at once/);
  });
});

describe("G51: parts_not_read of an items read", () => {
  it("the items table and the step-label row name it", () => {
    expect(toolResultSummary("Read contract.docx", { document: "contract.docx", total_items: 3, items: [], unverified_items: 0, parts_read: 5, parts_not_read: 2 })).toContain(", incomplete");
    const doc = read("docs/reference/tools.md");
    const start = doc.indexOf("| `total_items` | number |");
    expect(doc.slice(start, doc.indexOf("```json", start))).toContain("`parts_not_read`");
    expect(doc.split("\n").find((line) => line.startsWith("| `total_items` and `parts_read`"))).toContain("parts_not_read");
  });
});

describe("G52: measurement figures agree", () => {
  it("the deadline read has 29 parts, and the load probe one version", () => {
    expect(read("docs/guides/errors-and-reliability.md")).not.toMatch(/30-part read/);
    expect(changelog).not.toMatch(/30-part read/);
    expect(changelog).not.toMatch(/0\.99\.16: about 150 sent, 106-111 refused/);
  });
});

describe("G53: reference gaps", () => {
  it("ask.md's index names the history exports, modelText's row its exclusions, and upgrading has a 0.99.17 section", () => {
    const head = read("docs/reference/ask.md").slice(0, read("docs/reference/ask.md").indexOf("## The question"));
    for (const name of ["pruneToolTurns", "pruneSources", "assistantTurnOf", "RemovedSource", "AssistantTurnRecord", "AssistantTurnOptions"]) expect(head, name).toContain(name);
    const modelTextRow = read("docs/reference/ask.md").split("\n").find((l) => l.startsWith("| `modelText`"))!;
    expect(modelTextRow).not.toContain("What the model wrote, as it wrote it:");
    expect(modelTextRow).toMatch(/remarks: "hide"/);
    const guide = read("docs/upgrading-0.99.md");
    expect(guide).toMatch(/## From 0\.99\.16 to 0\.99\.17/);
    const rolling = guide.slice(guide.indexOf("## Rolling deploys"), guide.indexOf("## New and optional"));
    expect(rolling).toMatch(/\*\*Removed files\*\* \(0\.99\.17\)/);
    expect(rolling).toMatch(/history\.unplanned/);
  });
});
