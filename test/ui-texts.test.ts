// The words a question shows a user while it runs, as a pack (0.99.18, FMT-29): `AskOptions.texts`,
// `englishTexts` and `hebrewTexts`. The English pack is the words of 0.99.17, pinned here one by
// one: a change to one of them is a change an application's page shows. A question asked in Hebrew
// shows Hebrew labels, steps, notices and activity, and sends the model the same requests, byte for
// byte: none of these words reaches a model.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, englishTexts, hebrewTexts, MemoryDocumentStore, type AskEvent, type AskOptions, type CallLabel, type NoticeText, type ProgressText, type RetryText, type ToolSummary, type UiTexts } from "llm-large-files";
import { calls, fakeModel, httpError, says, serviceLog, utf8 } from "./fake-model.js";

const LABELS: Array<[CallLabel, string]> = [
  [{ tool: "search_document", file: "app.log", query: "timeout", mode: "exact" }, "Search app.log (exact) for “timeout”"],
  [{ tool: "search_document", file: "app.log", query: "why it failed", mode: "keywords" }, "Search app.log (keywords) for “why it failed”"],
  [{ tool: "search_document", file: "app.log", query: "E\\d+", mode: "regex", lines: { from: 100, to: 900 }, groupBy: "capture" }, "Search app.log (regex) for “E\\d+” in lines 100-900, counted by capture"],
  [{ tool: "search_document", file: "app.log", query: "ERROR", mode: "exact", lines: { from: 1 }, last: true }, "Search app.log (exact) for “ERROR” in lines 1-end, the last ones"],
  [{ tool: "search_document", query: "x", mode: "exact" }, "Search the file (exact) for “x”"],
  [{ tool: "read_document", file: "app.log", unit: "lines", range: { kind: "from", from: 10, to: 50 } }, "Read app.log lines 10-50"],
  [{ tool: "read_document", file: "app.log", unit: "lines", range: { kind: "from", from: 1200 } }, "Read app.log lines 1200"],
  [{ tool: "read_document", file: "app.log", unit: "lines", range: { kind: "last", count: 50 } }, "Read app.log, the last 50 lines"],
  [{ tool: "read_document", file: "app.log", unit: "lines", range: { kind: "last", count: 1 } }, "Read app.log, the last line"],
  [{ tool: "read_document", file: "app.log", unit: "lines", range: { kind: "fromEnd", start: -50, end: 0 } }, "Read app.log line -50, counted from the end"],
  [{ tool: "read_document", file: "app.log", unit: "lines", range: { kind: "fromEnd", start: -50, end: 10 } }, "Read app.log from line -50, counted from the end, to line 10"],
  [{ tool: "read_document", file: "app.log", unit: "lines", range: { kind: "fromEnd", start: -50, end: -10 } }, "Read app.log lines -50 to -10, counted from the end"],
  [{ tool: "read_document", file: "app.log", unit: "lines", range: { kind: "fromEnd", start: 5, end: -10 } }, "Read app.log lines 5 to -10, counted from the end"],
  [{ tool: "read_document", file: "sales.xlsx", unit: "rows", range: { kind: "from", from: 2, to: 5 } }, "Read sales.xlsx rows 2-5"],
  [{ tool: "read_document", file: "sales.xlsx", unit: "rows", range: { kind: "from", from: 2 } }, "Read sales.xlsx rows 2"],
  [{ tool: "read_document", file: "sales.xlsx", unit: "rows", range: { kind: "upTo", to: 4 } }, "Read sales.xlsx rows up to 4"],
  [{ tool: "read_document", file: "sales.xlsx", unit: "rows", range: { kind: "sheet" } }, "Read sales.xlsx a sheet"],
  [{ tool: "read_document", file: "sales.xlsx", unit: "rows", range: { kind: "last", count: 1 } }, "Read sales.xlsx, the last row"],
  [{ tool: "read_document", file: "sales.xlsx", unit: "rows", range: { kind: "last", count: 3 } }, "Read sales.xlsx, the last 3 rows"],
  [{ tool: "read_document", file: "sales.xlsx", unit: "rows", range: { kind: "fromEnd", start: -9, end: -3 } }, "Read sales.xlsx from row -9 to row -3, counted from the end"],
  [{ tool: "read_document", file: "sales.xlsx", unit: "rows", range: { kind: "fromEnd", end: -3 } }, "Read sales.xlsx up to row -3, counted from the end"],
  [{ tool: "get_document_overview", file: "app.log" }, "Overview of app.log"],
  [{ tool: "aggregate_table", file: "sales.csv", metrics: ["count"], groupBy: [], filters: [] }, "Aggregate sales.csv: count"],
  [{ tool: "aggregate_table", file: "sales.xlsx", table: "Q1", metrics: ["sum:Revenue", "count"], groupBy: ["Region", "Date:month"], filters: [{ column: "Amount", op: ">", value: 100 }, { column: "Note", op: "not_empty" }] }, "Aggregate sales.xlsx (Q1): sum:Revenue, count by Region, Date:month where Amount > 100 and Note not_empty"],
  [{ tool: "aggregate_table", file: "report.pdf", table: 2, metrics: ["count"], groupBy: [], filters: [] }, "Aggregate report.pdf (table 2): count"],
  [{ tool: "analyze_whole_document", file: "lease.txt", task: "a summary", items: false }, "Read all of lease.txt for “a summary”"],
  [{ tool: "analyze_whole_document", file: "lease.txt", task: "fines", items: true }, "Read all of lease.txt for “fines”, as a list of items"],
  [{ tool: "view_pages", file: "report.pdf", from: 2, to: 2 }, "Look at report.pdf page 2"],
  [{ tool: "view_pages", file: "report.pdf", from: 2, to: 4 }, "Look at report.pdf pages 2-4"],
  [{ tool: "unknown", name: "do_magic" }, "Call “do_magic”"],
];

const NOTICES: Array<[NoticeText, string]> = [
  [{ code: "searching_instead", files: ["app.log", "b.csv"] }, "Too large to read at once: app.log, b.csv. Searching instead…"],
  [{ code: "writing_answer" }, "Writing the answer…"],
  [{ code: "replanned", limitTokens: 128_000 }, "The first request was larger than the model's window of 128,000 tokens: the files were planned again to fit it"],
  [{ code: "replanned", limitTokens: 30_000, period: "minute" }, "The first request was larger than the 30,000 tokens a minute that the provider allows: the files were planned again to fit it"],
  [{ code: "replanned", period: "day" }, "The first request was larger than the provider allows in a day: the files were planned again for a smaller request"],
  [{ code: "replanned" }, "The first request was larger than the model takes: the files were planned again for a smaller window"],
  [{ code: "room_made" }, "The request was larger than the model takes: older tool results were shortened, and it was sent again"],
  [{ code: "room_made", period: "minute" }, "The request was larger than the provider allows in a minute: older tool results were shortened, and it was sent again"],
  [{ code: "nudged", why: "malformed_call" }, "The model's tool call could not be read: it was asked to send it again"],
  [{ code: "nudged", why: "empty" }, "The model's first reply was empty: it was asked again"],
  [{ code: "results_shortened" }, "Older tool results were shortened to make room in the request"],
  [{ code: "answer_again", why: "called_tool" }, "The model called a tool instead of answering: it was asked again for the answer"],
  [{ code: "answer_again", why: "empty" }, "The model's answer was empty: it was asked again"],
  [{ code: "calls_not_run", notRun: 1, most: 8 }, "1 more tool call in this turn was not run (at most 8 a turn)"],
  [{ code: "calls_not_run", notRun: 3, most: 8 }, "3 more tool calls in this turn were not run (at most 8 a turn)"],
  [{ code: "budget_reached", why: "budget" }, "No more tools: the question reached its limit of input tokens or requests."],
  [{ code: "budget_reached", why: "time" }, "No more tools: the question is near its time limit, so the answer is written from what was found."],
  [{ code: "no_room" }, "There is no room left in this conversation for another tool result."],
  [{ code: "blocked", reason: "SAFETY" }, "The provider refused the prompt: SAFETY."],
  [{ code: "documents_missing", count: 1 }, "1 of the attached files is no longer available: the question is answered without it."],
  [{ code: "documents_missing", count: 2 }, "2 of the attached files are no longer available: the question is answered without them."],
  [{ code: "document_gone", file: "app.log" }, "app.log is no longer available on the server."],
  [{ code: "document_gone" }, "A file is no longer available on the server."],
  [{ code: "page_looks_busy", file: "report.pdf" }, "The pages of report.pdf were not looked at: the server was busy with other looks at pages."],
  [{ code: "page_looks_busy" }, "The pages of a file were not looked at: the server was busy with other looks at pages."],
  [{ code: "answer_filtered", text: "none" }, "A filter of the provider stopped the answer before any text came."],
  [{ code: "answer_filtered", text: "dropped" }, "A filter of the provider stopped the answer before it was finished: its text was dropped."],
  [{ code: "answer_filtered", text: "kept" }, "A filter of the provider stopped the answer before it was finished."],
  [{ code: "answer_cut", text: true }, "The answer stopped at the model's output limit, so it is incomplete."],
  [{ code: "answer_cut", text: false }, "The answer stopped at the model's output limit before any text came."],
  [{ code: "read_incomplete", failed: 2, parts: 9, file: "app.log" }, "2 of the 9 parts of app.log could not be read, so the answer may miss what they hold."],
  [{ code: "citations_only" }, "The answer was only line citations, which are not shown: the lines it cited are shown in words."],
  [{ code: "remark", hidden: false }, "The model wrote this before it called a tool: it is a remark, not the answer."],
  [{ code: "remark", hidden: true }, "The model wrote this before it called a tool: it is a remark, not the answer, and is taken out of it."],
];

const RETRIES: Array<[RetryText, string]> = [
  [{ why: "auth_refresh" }, "The model refused the token (HTTP 401). Trying again with a new one…"],
  [{ why: "status", status: 429, delayMs: 17_000 }, "The model did not answer (HTTP 429). Trying again in 17 s…"],
  [{ why: "status", status: 503, delayMs: 400 }, "The model did not answer (HTTP 503). Trying again…"],
  [{ why: "timeout", delayMs: 2_000 }, "The model sent nothing for too long. Trying again in 2 s…"],
  [{ why: "cut", delayMs: 1_000 }, "The model's reply was cut off on its way. Trying again in 1 s…"],
  [{ why: "unreachable", delayMs: 0 }, "The model could not be reached. Trying again…"],
];

const PROGRESS: Array<[ProgressText, string]> = [
  [{ stage: "reading", file: "app.log", done: 3, total: 12 }, "Reading app.log: part 3 of 12"],
  [{ stage: "combining", file: "app.log", round: 2, done: 1, total: 4 }, "Combining notes on app.log (round 2): 1 of 4"],
  [{ stage: "writing", file: "app.log", relevantParts: 1 }, "Writing the answer from 1 relevant part of app.log"],
  [{ stage: "writing", file: "app.log", relevantParts: 7 }, "Writing the answer from 7 relevant parts of app.log"],
];

const SUMMARIES: ToolSummary[] = [
  { failed: true }, { matchingLines: 1 }, { matchingLines: 1203, groups: 3, coverage: "partial" }, { matchingLines: 5, groups: 1 }, { passages: 1 }, { passages: 5 },
  { rows: 1, groups: 1 }, { rows: 1250, groups: 5 }, { items: 1, parts: 1 }, { items: 37, parts: 5, itemsNotCounted: 2, coverage: "incomplete" },
  { parts: 9, relevantParts: 3 }, { parts: 1, relevantParts: 1, coverage: "notes_only" }, { parts: 2, relevantParts: 0, coverage: "partial" },
  { lines: [4, 300], totalLines: 900, coverage: "cut" }, { lines: [1200, 1342], totalLines: 1342, rangeDiffers: true }, { pages: [2, 2], totalPages: 9, rangeDiffers: true }, { pages: [2, 3], totalPages: 9, rangeDiffers: true },
];

describe("englishTexts: the words of 0.99.17", () => {
  it("writes every label as before", () => {
    for (const [call, label] of LABELS) expect(englishTexts.label(call)).toBe(label);
  });
  it("writes every notice as before", () => {
    for (const [notice, message] of NOTICES) expect(englishTexts.notice(notice)).toBe(message);
  });
  it("writes every retry and progress message as before", () => {
    for (const [retry, message] of RETRIES) expect(englishTexts.retry(retry)).toBe(message);
    for (const [progress, message] of PROGRESS) expect(englishTexts.progress(progress)).toBe(message);
    expect(englishTexts.activity("Reading app.log: part 3 of 12")).toBe("Reading app.log: part 3 of 12…");
    expect(englishTexts.alreadyShown()).toBe(" — already shown above");
    expect(englishTexts.summary({ failed: true }, "Unknown tool “do_magic”.")).toBe(" — failed: Unknown tool “do_magic”.");
  });
});

describe("hebrewTexts", () => {
  const HEBREW = /[א-ת]/;
  /** A word of the English pack: four Latin letters or more that are not data put into the text. */
  const englishWords = (text: string, data: string[]) => (data.reduce((left, part) => left.split(part).join(" "), text).match(/[A-Za-z]{4,}/g) ?? []).filter((word) => word !== "HTTP");
  const dataOf = (value: object): string[] => Object.values(value).flatMap((field) => (Array.isArray(field) ? field.flatMap((one) => (typeof one === "object" ? Object.values(one as object).map(String) : [String(one)])) : typeof field === "object" && field !== null ? Object.values(field).map(String) : [String(field)]));

  it("says every label, notice, retry and progress message in Hebrew, with the same data", () => {
    const said: Array<[object, string]> = [
      ...LABELS.map(([call]): [object, string] => [call, hebrewTexts.label(call)]),
      ...NOTICES.map(([notice]): [object, string] => [notice, hebrewTexts.notice(notice)]),
      ...RETRIES.map(([retry]): [object, string] => [retry, hebrewTexts.retry(retry)]),
      ...PROGRESS.map(([progress]): [object, string] => [progress, hebrewTexts.progress(progress)]),
    ];
    for (const [data, text] of said) {
      expect(text, JSON.stringify(data)).toMatch(HEBREW);
      // File names, the model's words and the provider's own stay as they are; nothing else is English.
      expect(englishWords(text, dataOf(data)), text).toEqual([]);
    }
    expect(hebrewTexts.label({ tool: "search_document", file: "app.log", query: "timeout", mode: "exact" })).toBe("חיפוש ב-app.log (מדויק): ״timeout״");
    expect(hebrewTexts.label({ tool: "read_document", file: "app.log", unit: "lines", range: { kind: "from", from: 10, to: 50 } })).toBe("קריאת app.log, שורות 10-50");
    expect(hebrewTexts.notice({ code: "writing_answer" })).toBe("כותב את התשובה…");
    expect(hebrewTexts.notice({ code: "read_incomplete", failed: 2, parts: 9, file: "app.log" })).toContain("2 מתוך 9");
    expect(hebrewTexts.retry({ why: "status", status: 429, delayMs: 17_000 })).toBe("המודל לא ענה (HTTP 429). מנסה שוב בעוד 17 שניות…");
    expect(hebrewTexts.progress({ stage: "reading", file: "app.log", done: 3, total: 12 })).toBe("קורא את app.log: חלק 3 מתוך 12");
  });

  it("says what every summary says, with its numbers, and leaves an error's English words out", () => {
    for (const summary of SUMMARIES) {
      const [english, hebrew] = [englishTexts.summary(summary, "Unknown tool."), hebrewTexts.summary(summary, "Unknown tool.")];
      expect(hebrew, JSON.stringify(summary)).toMatch(HEBREW);
      expect(englishWords(hebrew, [])).toEqual([]);
      // Every number above one that English shows is shown: a count of one is told in a word.
      for (const shown of english.match(/\d[\d,]*/g) ?? []) if (shown !== "1") expect(hebrew, `${english} / ${hebrew}`).toContain(shown);
    }
    expect(hebrewTexts.summary({ failed: true }, "Unknown tool “do_magic”.")).toBe(" — נכשל");
    expect(hebrewTexts.summary({ matchingLines: 1203 })).toBe(" — 1,203 שורות תואמות");
    expect(hebrewTexts.summary({ matchingLines: 1 })).toBe(" — שורה תואמת אחת");
    expect(hebrewTexts.summary({})).toBe("");
    expect(hebrewTexts.alreadyShown()).toMatch(HEBREW);
  });
});

describe("AskOptions.texts", () => {
  async function log() {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const meta = await files.ingest({ id: "log-1", name: "prod.log", bytes: utf8(serviceLog(300)) });
    return { files, meta };
  }

  /** A question of two turns: a search and a read, then a call repeated and one too many, then the answer. */
  async function run(texts: UiTexts | undefined, more: Partial<AskOptions> = {}) {
    const { files, meta } = await log();
    const search = { id: "c1", name: "search_document", args: { document_id: meta.id, query: "ERROR", mode: "exact" } };
    const model = fakeModel([
      httpError(503),
      calls([search, { id: "c2", name: "read_document", args: { document_id: meta.id, start_line: -5 } }]),
      calls([{ ...search, id: "c3" }, { id: "c4", name: "do_magic", args: {} }, { id: "c5", name: "get_document_overview", args: { document_id: meta.id } }]),
      says("Three errors."),
    ]);
    const events: AskEvent[] = [];
    const activity: string[] = [];
    const steps: string[] = [];
    const result = await askWithFiles({
      files, model, documentIds: [meta.id], messages: [{ role: "user", text: "How many errors?" }],
      retry: { retries: 1, sleep: async () => undefined }, limits: { callsPerTurn: 2 },
      ...(texts ? { texts } : {}), ...more,
      onEvent: (event) => events.push(event), onActivity: (text) => activity.push(text), onStep: (text) => steps.push(text),
    });
    const shown = events.flatMap((event) => (event.type === "tool.start" ? [event.label] : event.type === "tool.end" && event.step !== undefined ? [event.step] : event.type === "notice" || event.type === "retry" ? [event.message] : []));
    return { result, events, activity, steps, shown, requests: JSON.stringify(model.requests) };
  }
  /** The events without what differs from run to run: the clock, the waits and the run's ID. */
  const stable = (events: AskEvent[]) => JSON.stringify(events, (key, value: unknown) => (key === "time" || key === "ms" || key === "delayMs" || key === "runId" ? 0 : value));

  it("shows English by default, and the same with englishTexts or a copy of it", async () => {
    const [none, given, copy] = [await run(undefined), await run(englishTexts), await run({ ...englishTexts })];
    expect(none.shown).toEqual([
      "Too large to read at once: prod.log. Searching instead…",
      "The model did not answer (HTTP 503). Trying again…",
      "Search prod.log (exact) for “ERROR”",
      "Read prod.log, the last 5 lines",
      "Search prod.log (exact) for “ERROR” — 3 matching lines",
      "Read prod.log, the last 5 lines — got 296-300",
      "Search prod.log (exact) for “ERROR”",
      "Call “do_magic”",
      "Search prod.log (exact) for “ERROR” — already shown above",
      expect.stringMatching(/^Call “do_magic” — failed: Unknown tool “do_magic”\./),
      "Overview of prod.log",
      "1 more tool call in this turn was not run (at most 2 a turn)",
    ]);
    expect(stable(given.events)).toBe(stable(none.events));
    expect(stable(copy.events)).toBe(stable(none.events));
    expect(copy.activity).toEqual(none.activity);
    expect(copy.result.steps).toEqual(none.result.steps);
  });

  it("shows a question in Hebrew, and sends the model the same requests", async () => {
    const [english, hebrew] = [await run(undefined), await run(hebrewTexts)];
    expect(hebrew.shown).toEqual([
      "גדול מדי לקריאה בבת אחת: prod.log. מחפש במקום זאת…",
      "המודל לא ענה (HTTP 503). מנסה שוב…",
      "חיפוש ב-prod.log (מדויק): ״ERROR״",
      "קריאת prod.log, 5 השורות האחרונות",
      "חיפוש ב-prod.log (מדויק): ״ERROR״ — 3 שורות תואמות",
      "קריאת prod.log, 5 השורות האחרונות — התקבלו שורות 296-300",
      "חיפוש ב-prod.log (מדויק): ״ERROR״",
      "קריאה לכלי ״do_magic״",
      "חיפוש ב-prod.log (מדויק): ״ERROR״ — כבר הוצג למעלה",
      "קריאה לכלי ״do_magic״ — נכשל",
      "סקירה של prod.log",
      "קריאה נוספת אחת לכלי בתור הזה לא בוצעה (לכל היותר 2 בתור)",
    ]);
    // The steps, in the result and to onStep, and what onActivity gets.
    expect(hebrew.result.steps).toEqual(hebrew.steps);
    expect(hebrew.steps).toContain("חיפוש ב-prod.log (מדויק): ״ERROR״ — 3 שורות תואמות");
    expect(hebrew.activity).toContain("חיפוש ב-prod.log (מדויק): ״ERROR״…");
    expect(hebrew.activity).toContain("גדול מדי לקריאה בבת אחת: prod.log. מחפש במקום זאת…");
    // Not a word of it reaches the model, and the data of the events is the same.
    expect(hebrew.requests).toBe(english.requests);
    for (const word of ["חיפוש", "קריאת", "שורות תואמות", "נכשל"]) expect(hebrew.requests).not.toContain(word);
    const data = (events: AskEvent[]) => stable(events.map((event) => ({ ...event, label: undefined, step: undefined, message: undefined, ...(event.type === "run.finish" ? { result: { ...event.result, steps: undefined } } : {}) }) as unknown as AskEvent));
    expect(data(hebrew.events)).toBe(data(english.events));
    // The error of a call stays as the model was sent it.
    const failed = hebrew.events.find((event): event is Extract<AskEvent, { type: "tool.end" }> => event.type === "tool.end" && event.outcome !== "ok" && event.error !== undefined);
    expect(failed!.error).toMatch(/^Unknown tool “do_magic”\./);
  });

  it("tells the progress of a whole-file read in the pack's words", async () => {
    const { files, meta } = await log();
    const ask = async (texts?: UiTexts) => {
      const model = fakeModel([calls([{ id: "c1", name: "analyze_whole_document", args: { document_id: meta.id, task: "List the errors." } }]), says("Done.")], { generateText: async () => "Three errors (L97)." });
      const told: string[] = [];
      const activity: string[] = [];
      await askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "Errors?" }], ...(texts ? { texts } : {}), onActivity: (text) => activity.push(text), onEvent: (event) => { if (event.type === "tool.progress") told.push(event.message); } });
      return { told, activity };
    };
    const [english, hebrew] = [await ask(), await ask(hebrewTexts)];
    expect(english.told[0]).toMatch(/^Reading prod\.log: part 1 of \d+$/);
    expect(hebrew.told).toHaveLength(english.told.length);
    expect(hebrew.told[0]).toMatch(/^קורא את prod\.log: חלק 1 מתוך \d+$/);
    expect(hebrew.told.at(-1)).toMatch(/^כותב את התשובה מ/);
    expect(hebrew.activity).toContain(`${hebrew.told[0]}…`);
  });

  it("takes a pack that changes a few words, and one of an application's own", async () => {
    const quiet = await run({ ...englishTexts, activity: (text) => text, notice: (notice) => (notice.code === "calls_not_run" ? `${notice.notRun} left for later` : englishTexts.notice(notice)) });
    expect(quiet.activity).toContain("Search prod.log (exact) for “ERROR”");
    expect(quiet.shown).toContain("1 left for later");
    expect(quiet.result.steps).toContain("1 left for later");
    expect(quiet.shown).toContain("Too large to read at once: prod.log. Searching instead…");
    // What a pack returns is made one line of plain text, as every step is.
    const odd = await run({ ...englishTexts, label: (call) => `Tool\n[x](${call.tool})‮` });
    expect(odd.shown).toContain("Tool [x] (search_document)");
  });

  it("refuses what is not a pack before any request", async () => {
    const { files, meta } = await log();
    const model = fakeModel([says("ok")]);
    const ask = (texts: unknown) => askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "?" }], texts: texts as UiTexts });
    await expect(ask("he")).rejects.toThrow(new TypeError("texts must be a pack of UI texts, such as englishTexts or hebrewTexts, and is string."));
    await expect(ask(null)).rejects.toThrow(/and is null\.$/);
    const { retry: _retry, progress: _progress, ...partial } = englishTexts;
    await expect(ask(partial)).rejects.toThrow(/has no retry, progress\. Spread a pack/);
    expect(model.requests).toHaveLength(0);
  });
});
