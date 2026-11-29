// CIT-13 (0.99.16, u4) on the recorded whole-file reads of 0.99.15: the 30 part notes, 17 merge
// replies and 6 answers of the 7 cassettes that read a file whole (the 4 items parts are not notes).
// test/fixtures/whole-read-notes-0.99.15.json was rebuilt from the cassettes by a replay that kept
// each part's lines, the heading line it was shown, and the parts each merge and answer cover.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { convertNoteCitations, noteCitations, type NotesChecked } from "../src/note-citations.js";

type Part = { from: number; to: number; heading?: number };
type Fixture = {
  parts: Array<{ read: string; notes: string } & Part>;
  merges: Array<{ read: string; covers: Part[]; text: string }>;
  finals: Array<{ read: string; covers: Part[]; text: string }>;
};
const fixture = JSON.parse(readFileSync(new URL("./fixtures/whole-read-notes-0.99.15.json", import.meta.url), "utf8")) as Fixture;

/** The lines of each file read: the last line of its last part. */
const lineCount = new Map<string, number>();
for (const part of fixture.parts) lineCount.set(part.read, Math.max(lineCount.get(part.read) ?? 0, part.to));

/** The 0.99.15 regex of the lines a note cites (NOTE_CITATION): a list only by its head. */
const OLD_NOTE_CITATION = /(?<![\p{L}\p{N}_])(?:[Ll] ?|lines? |[בלמוהכש]{0,2}שור(?:ה|ות) )(\d{1,9})(?:\s*[-–—־]\s*(?:[Ll] ?)?(\d{1,9}))?(?![\p{L}\p{N}_])/gu;
const WORDS = "<the part's words>";
/** A line cited in words or a list, as the hider does not read it as one form. */
const WORD_FORM = /(?<![\p{L}\p{N}_])(?:[Ll]ines? |[בלמוהכש]{0,2}שור(?:ה|ות) )\d/u;
const LIST_TAIL = /(?:[Ll]ines?\s|שורות\s|\bL\s?)\d+(?:\s*,\s*\d+)+(?!\d)/u;

const add = (sum: NotesChecked, one: NotesChecked): NotesChecked => ({
  kept: sum.kept + one.kept,
  dropped: { otherPart: sum.dropped.otherPart + one.dropped.otherPart, failedPart: sum.dropped.failedPart + one.dropped.failedPart, pastEnd: sum.dropped.pastEnd + one.dropped.pastEnd },
  converted: sum.converted + one.converted,
});
const none = (): NotesChecked => ({ kept: 0, dropped: { otherPart: 0, failedPart: 0, pastEnd: 0 }, converted: 0 });

async function convertAll(entries: Array<{ read: string; covers: Part[]; text: string }>) {
  let checked = none();
  const texts: string[] = [];
  for (const entry of entries) {
    const result = await convertNoteCitations(entry.text, { parts: entry.covers, failed: [], lineCount: lineCount.get(entry.read)!, words: () => WORDS });
    checked = add(checked, result.checked);
    texts.push(result.text);
  }
  return { checked, texts };
}

describe("the 30 recorded part notes", async () => {
  const parts = await convertAll(fixture.parts.map((part) => ({ read: part.read, covers: [{ from: part.from, to: part.to, ...(part.heading !== undefined ? { heading: part.heading } : {}) }], text: part.notes })));

  it("are 30, from the 6 reads that take notes", () => {
    expect(fixture.parts).toHaveLength(30);
    expect(new Set(fixture.parts.map((part) => part.read)).size).toBe(6);
  });

  it("keep all 569 citations the 0.99.15 regex finds, and the 27 later numbers of its lists, and drop none", () => {
    const old = fixture.parts.reduce((sum, part) => sum + [...part.notes.matchAll(OLD_NOTE_CITATION)].length, 0);
    expect(old).toBe(569);
    const all = fixture.parts.reduce((sum, part) => sum + noteCitations(part.notes).length, 0);
    expect(all).toBe(569 + 27);
    expect(parts.checked.kept).toBe(569 + 27);
    expect(parts.checked.dropped).toEqual({ otherPart: 0, failedPart: 0, pastEnd: 0 });
  });

  it("write the 12 notes that cite their own whole part in the part's words", () => {
    expect(parts.texts.reduce((sum, text) => sum + text.split(WORDS).length - 1, 0)).toBe(12);
  });

  it("leave no line in words and no list with bare numbers: every citation is an L form", () => {
    for (const text of parts.texts) {
      expect(text).not.toMatch(WORD_FORM);
      expect(text).not.toMatch(LIST_TAIL);
    }
    // The 10 lists, 8 "סעיף N (שורה M)", 5 "שורות a–b", 3 "lines a–b", the 9 "**L140 (סעיף 138):**" labels.
    expect(parts.checked.converted).toBeGreaterThanOrEqual(10 + 27 + 8 + 5 + 3);
  });

  it("are the same when converted again", async () => {
    for (const [index, text] of parts.texts.entries()) {
      const part = fixture.parts[index]!;
      const again = await convertNoteCitations(text, { parts: [{ from: part.from, to: part.to, ...(part.heading !== undefined ? { heading: part.heading } : {}) }], failed: [], lineCount: lineCount.get(part.read)!, words: () => WORDS });
      expect(again.text).toBe(text);
    }
  });
});

describe("the 17 recorded merge replies and 6 answers, against the parts each covers", async () => {
  const merges = await convertAll(fixture.merges);
  const finals = await convertAll(fixture.finals);

  it("are 17 and 6", () => {
    expect(fixture.merges).toHaveLength(17);
    expect(fixture.finals).toHaveLength(6);
  });

  it("put the 20 lists and the 29 label forms of the merges in the L form", () => {
    const lists = fixture.merges.reduce((sum, merge) => sum + (merge.text.match(new RegExp(LIST_TAIL, "gu")) ?? []).length, 0);
    expect(lists).toBe(20);
    const labels = fixture.merges.reduce((sum, merge) => sum + (merge.text.match(/\*\*שורה \d+ \(סעיף \d+\):\*\*/gu) ?? []).length, 0);
    expect(labels).toBe(29);
    for (const text of [...merges.texts, ...finals.texts]) {
      expect(text).not.toMatch(LIST_TAIL);
      expect(text).not.toMatch(/\*\*שורה \d+ \(סעיף \d+\):\*\*/u);
      expect(text).not.toMatch(WORD_FORM);
    }
  });

  it("drop only what is outside the parts they cover", () => {
    expect(merges.checked.dropped).toEqual(MERGE_DROPS);
    expect(finals.checked.dropped).toEqual(FINAL_DROPS);
  });
});

// Pinned from the run, each checked by hand (see the build notes).
const MERGE_DROPS = { otherPart: 0, failedPart: 0, pastEnd: 0 };
const FINAL_DROPS = { otherPart: 0, failedPart: 0, pastEnd: 0 };
