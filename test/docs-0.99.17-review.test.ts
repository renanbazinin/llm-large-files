// The docs of 0.99.17 say what 0.99.17 does (review round 1, group "docs": G26, G31-G33, G45-G54).
// Most checks read the docs; where the docs describe the code, the code is run too.
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { askWithFiles, assistantTurnOf, createLargeFiles, MemoryDocumentStore, type AskEvent } from "llm-large-files";
import { createDemoServer, demoLibrary } from "../examples/server.js";
import { recordedUnits } from "../evals/lib/runner.js";
import { UNIT_NAMES } from "../src/units.js";
import { withRetry } from "../src/retry.js";
import { toolResultSummary } from "../src/tools.js";
import { calls, fakeModel, says, serviceLog, utf8, type Scripted } from "./fake-model.js";
import { book } from "./workbook-fixtures.js";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
/** The text with every run of white space made one space, so a sentence is found across line breaks. */
const flat = (path: string) => read(path).replace(/\s+/g, " ");
const changelog = read("CHANGELOG.md");
const entry = changelog.slice(changelog.indexOf("## 0.99.17"), changelog.indexOf("\n## 0.99.16"));
const upgrading = entry.slice(entry.indexOf("### Upgrading"), entry.indexOf("### New"));

const cutError = () => Object.assign(new Error("The model's reply was cut off on its way"), { status: 0, kind: "unreachable" });
/** A streamed reply that shows `half` and is then cut off. */
const cutter = (half: string): Scripted => (_request, _call, hooks) => { hooks.onText?.(half); return cutError(); };
const HALF = "There are 51 errors, mostly";
const FULL = "There are 51 errors.";

let server: Server | undefined;
let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
  if (!server) return;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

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

describe("G31: pages that show a cut retry", () => {
  it("examples/server.ts's page ends on result.text after a cut retry", async () => {
    const { files, isolated } = demoLibrary(new MemoryDocumentStore());
    close = () => isolated.close();
    server = createDemoServer({ files, model: fakeModel([cutter(HALF), says(FULL)]) });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let cookie = "";
    const request = async (path: string, init: RequestInit = {}) => {
      const response = await fetch(`${base}${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), ...(cookie ? { Cookie: cookie } : {}) } });
      const set = response.headers.get("set-cookie");
      if (set) cookie = set.split(";")[0]!;
      return response;
    };
    const html = await (await request("/")).text();
    const { id } = (await (await request("/api/documents", { method: "POST", headers: { "X-File-Name": "app.log" }, body: "ERROR one\nERROR two\n" })).json()) as { id: string };
    const sse = await (await request("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chatId: "c", question: "How many errors?", documentIds: [id] }) })).text();
    const messages = sse.split("\n\n").filter(Boolean).flatMap((block) => {
      const name = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      return name && data ? [{ name, data: JSON.parse(data) as unknown }] : [];
    });
    expect(messages.some((m) => m.name === "notice" && (m.data as { discardText?: boolean }).discardText === true)).toBe(true);

    // The page's own handler of the chat's events, as the server serves it, run on stand-ins of its elements.
    const askHandler = html.slice(html.indexOf("ask.onclick"));
    const start = askHandler.indexOf("await readEvents(response, ") + "await readEvents(response, ".length;
    const end = askHandler.indexOf("\n  });\n};", start);
    const handler = askHandler.slice(start, end + "\n  }".length);
    const element = () => ({ textContent: "", className: "" });
    const log = element();
    const activity = element();
    const on = new Function("activity", "log", "line", "calls", "MARKS", `let answer = ""; return ${handler};`)(
      activity, log, () => element(), new Map(), {},
    ) as (name: string, data: unknown) => void;
    const shown: string[] = [];
    for (const { name, data } of messages) {
      on(name, data);
      shown.push(log.textContent);
    }
    // Right after the take-back the cut text is gone, and the page ends on the answer.
    expect(shown.some((text) => text.includes(HALF))).toBe(true);
    expect(log.textContent).toBe(FULL);
  }, 20_000);

  it("the web-app chat page and the getting-started route handle the take-back; onText is said to re-send with the events", async () => {
    const guide = read("docs/guides/web-app.md");
    const chatPage = guide.slice(guide.indexOf("// chat-page.ts"), guide.indexOf("- **The page reads `data` alone.**"));
    expect(chatPage).toContain("discardText");
    expect(chatPage).toContain("event.result.text");
    expect(guide).not.toContain("**`onText`.** The pieces add up to `result.text`.");
    expect(guide.replace(/\s+/g, " ")).not.toContain("Once text of a reply was shown, that reply is not sent again if it fails");
    const start = read("docs/getting-started.md");
    expect(start.slice(start.indexOf("export async function ask(session"), start.indexOf("- The last message must be"))).toContain("discardText");
    const onTextRow = read("docs/reference/ask.md").split("\n").find((line) => line.startsWith("| `onText` |"))!;
    expect(onTextRow).toMatch(/discardText/);

    // What the rows say: with the events listened to, onText's pieces hold the cut text, and
    // result.text does not. With onText alone the cut request is not sent again (G30).
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const log = await files.ingest({ name: "app.log", bytes: utf8("ERROR one\nERROR two\n") });
    const model = fakeModel([cutter(HALF), says(FULL)]);
    const pieces: string[] = [];
    const result = await askWithFiles({ files, model, documentIds: [log.id], messages: [{ role: "user", text: "How many errors?" }], onText: (d) => pieces.push(d), onEvent: () => {}, retry: { sleep: async () => {} } });
    expect(result.text).toBe(FULL);
    expect(model.requests).toHaveLength(2);
    expect(pieces.join("")).toBe(HALF + FULL);
    const alone = fakeModel([cutter(HALF), says(FULL)]);
    await expect(askWithFiles({ files, model: alone, documentIds: [log.id], messages: [{ role: "user", text: "How many errors?" }], onText: () => {}, retry: { sleep: async () => {} } })).rejects.toThrow();
    expect(alone.requests).toHaveLength(1);
  });
});

describe("G32: no page says a shown request is never sent again", () => {
  it("the docs and JSDoc state the 0.99.17 rule", () => {
    const stale: Array<[string, string]> = [
      ["docs/reference/ask.md", "but never once text of its reply was shown"],
      ["docs/reference/ask.md", "A reply that fails after its first piece of text is not sent again: that text was shown."],
      ["src/ask.ts", "a reply that fails after its first piece of text is not sent again"],
      ["docs/guides/errors-and-reliability.md", "Nothing is sent again once text of the reply was shown to the user"],
      ["docs/how-it-works.md", "sent again once, unless text of it was shown"],
      ["docs/how-it-works.md", "a request whose reply already showed text;"],
      ["docs/how-it-works.md", "and is an error otherwise"],
      ["docs/how-it-works.md", "a type it does not know is 500, sent again when none of the reply was shown."],
      ["src/events.ts", "Joined, the deltas of a run are `AskResult.text`."],
      ["docs/reference/ask.md", "Everything the answering model wrote, as `onText` got it"],
    ];
    const found = stale.filter(([path, phrase]) => flat(path).includes(phrase)).map(([path, phrase]) => `${path}: ${phrase}`);
    expect(found).toEqual([]);
  });
});

describe("G33: keepChars is in UTF-16 code units", () => {
  it("keepChars counts UTF-16 units, and every page that defines it says so", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000 } });
    const log = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(5_000)) });
    const events: AskEvent[] = [];
    const search = { id: "c1", name: "search_document", args: { document_id: log.id, query: "ERROR", mode: "exact", max_results: 3 } };
    const model = fakeModel([calls([search], { text: "😀😀 בודק (app.log L97)." }), cutter("There are 51 errors (app.log L97)"), says("There are 51 errors (app.log L194).")]);
    await askWithFiles({ files, model, documentIds: [log.id], messages: [{ role: "user", text: "q" }], citationMarkers: "remove", retry: { sleep: async () => {} }, onText: () => {}, onEvent: (e) => events.push(e) });
    const retried = events.find((e) => e.type === "notice" && e.code === "answer_retried") as { keepChars: number } | undefined;
    expect(retried?.keepChars).toBe("😀😀 בודק.".length);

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
  it("does not claim one exception, and names remark and answer_retried as NoticeCode members", () => {
    expect(upgrading).not.toContain("Code written for 0.99.16 compiles, with one exception");
    expect(upgrading).toMatch(/`NoticeCode` has two more members[^]*"remark"[^]*"answer_retried"[^]*TS2322/);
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
      // The round order may stay, named as the one with u9 off: only next to "0.99.16".
      const hits = [...text.matchAll(new RegExp(stale, "g"))].filter((hit) => !/0\.99\.16/.test(text.slice(Math.max(0, hit.index! - 160), hit.index! + 260)));
      expect(hits.map((hit) => `${path}: ${hit[0]}`)).toEqual([]);
    }
    expect(flat("docs/guides/conversations.md")).not.toMatch(/As the history grows, a document that went in whole may be searched instead/);
    expect(flat("docs/how-it-works.md")).not.toMatch(/Before the first request\*\* \(new in 0\.9\.0\), when the stored rounds of earlier questions make it larger than the room it has in tokens, their results are replaced the same way/);
    expect(flat("docs/how-it-works.md")).toMatch(/80%[^.]*60%/);
    expect(flat("docs/guides/conversations.md")).toMatch(/80%[^.]*60%/);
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
    expect(security).toMatch(/rateLimitRetries`[^.]*8 tries of one request at most/);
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
    expect(guide.slice(guide.indexOf("## Rolling deploys"), guide.indexOf("## New and optional"))).toMatch(/room_left/);
  });
});

describe("G54: CONTRIBUTING names unitsOn", () => {
  it("a case.json's unitsOn wins over unitsOff, and CONTRIBUTING says so", () => {
    expect(recordedUnits({ unitsOff: ["u1"], unitsOn: [...UNIT_NAMES] }).u1).toBe(true);
    const doc = read("CONTRIBUTING.md");
    const replay = doc.slice(doc.indexOf("A replay uses each cassette's recorded units"), doc.indexOf("names the cassettes one unit"));
    expect(replay).toContain("unitsOn");
  });
});
