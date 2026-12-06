// What `askWithFiles` shows of an answer's citation marks (0.99.17), for two things the tests of
// the hider guarded that hold with marks too: a mark that names its file by the document ID, and
// words that look like a citation and are no mark; and for marks in parentheses of their own,
// which two recorded answers of Flash-Lite hold; and for a mark with one bracket on each side
// (0.99.19), as Flash-Lite writes one answer of five about a small file; and for the shapes of the
// live probe of 2026-12-06 (0.99.19): a range written as two marks, a mark alone in an inline code
// span, and the document ID of the file alone. The scanner itself is in
// test/citation-marks.test.ts, the chips in test/sources.test.ts, and an answer shown without its
// marks, however it is cut, in test/hidden-citations.test.ts.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskOptions } from "llm-large-files";
import { fakeModel, says, utf8 } from "./fake-model.js";

describe("the marks of an answer, as shown", () => {
  /** Asks about one small file, sent whole, and the model answers `answer`. */
  const ask = async (file: { id: string; name: string; text: string }, answer: string, more: Partial<AskOptions> = {}) => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000 } });
    const meta = await files.ingest({ id: file.id, name: file.name, bytes: utf8(file.text) });
    return askWithFiles({ files, model: fakeModel([says(answer)]), documentIds: [meta.id], messages: [{ role: "user", text: "?" }], ...more });
  };

  it("a mark that names the file by its document ID is shown with the file's name, or taken out with its chip on that file", async () => {
    const contract = { id: "contract-1", name: "contract.txt", text: "Clause 1.\nClause 2: payment is due in 45 days.\nClause 3.\n" };
    const answer = "Due in 45 days [[contract-1:L2]].";
    const kept = await ask(contract, answer);
    expect(kept.text).toBe("Due in 45 days (contract.txt L2).");
    expect(kept.modelText).toBe(answer);
    const removed = await ask(contract, answer, { citationMarkers: "remove" });
    expect(removed.text).toBe("Due in 45 days.");
    expect(removed.anchors).toMatchObject([{ at: "Due in 45 days".length, status: "resolved", sources: ["contract-1:2-2"] }]);
    expect(removed.sources).toMatchObject([{ key: "contract-1:2-2", documentId: "contract-1", name: "contract.txt", from: 2, to: 2 }]);
  });

  it("words of the file that look like a citation stay as the model wrote them: only a mark is taken out, or gets a chip", async () => {
    const report = { id: "mri-1", name: "mri.md", text: "# MRI\n\nDisc bulge at L4-L5.\nNo change at L1.\n" };
    const answer = "A bulge at (L4–L5) [[mri.md:L3]], none at (L1) [[L4]].";
    const removed = await ask(report, answer, { citationMarkers: "remove" });
    expect(removed.text).toBe("A bulge at (L4–L5), none at (L1).");
    expect(removed.anchors).toHaveLength(2);
    expect(removed.citations?.cited?.map((one) => [one.from, one.to, one.status])).toEqual([[3, 3, "supported"], [4, 4, "supported"]]);
    const kept = await ask(report, answer);
    expect(kept.text).toBe("A bulge at (L4–L5) (mri.md L3), none at (L1) (L4).");
  });

  it("parentheses that hold marks alone go: no \"()\" is left, and no second pair is put around the mark", async () => {
    const policy = { id: "policy-1", name: "policy.md", text: "# Returns\n\nA return is taken within 90 days.\nA refund is paid within 14 days.\n" };
    const answer = "A return is taken within 90 days ([[policy-1:L3]]). A refund takes 14 ([[policy.md:L4]], [[L3]]), not (30).";
    const removed = await ask(policy, answer, { citationMarkers: "remove" });
    expect(removed.text).toBe("A return is taken within 90 days. A refund takes 14, not (30).");
    expect(removed.modelText).toBe(answer);
    expect(removed.anchors).toMatchObject([
      { at: "A return is taken within 90 days".length, status: "resolved", sources: ["policy-1:3-3"] },
      { at: "A return is taken within 90 days. A refund takes 14".length, status: "resolved", sources: ["policy-1:4-4"] },
      { at: "A return is taken within 90 days. A refund takes 14".length, status: "resolved", sources: ["policy-1:3-3"] },
    ]);
    const token = await ask(policy, answer, { citationMarkers: "token" });
    expect(token.text).toBe("A return is taken within 90 days⟦1⟧. A refund takes 14⟦2⟧,⟦3⟧, not (30).");
    const kept = await ask(policy, answer);
    expect(kept.text).toBe("A return is taken within 90 days (policy.md L3). A refund takes 14 (policy.md L4), (L3), not (30).");
    // Words beside the mark: the parentheses are the sentence's, and stay.
    const beside = await ask(policy, "Within 90 days (see [[policy-1:L3]]).", { citationMarkers: "remove" });
    expect(beside.text).toBe("Within 90 days (see).");
    // What was held is counted.
    expect(removed.lineTalk?.held.characters).toBe(" ([[policy.md:L4]], [[L3]]".length);
  });

  it("a mark with one bracket on each side is shown as any mark, or taken out with its chip; a link's label and a place alone stay", async () => {
    // The smoke's note and an answer of Gemini 3.5 Flash-Lite to it, as recorded live on 2026-12-06.
    const note = { id: "doc_5f1c2a9be07d4c3f8a6b1d2e3f405162", name: "note.txt", text: "Shift handover note\nThe loading dock door code changed to 4471 on Monday.\nThe forklift battery is at 60 percent.\n" };
    const answer = "Based on the shift handover note, the new loading dock door code is **4471** [note.txt:L2].";
    const kept = await ask(note, answer);
    expect(kept.text).toBe("Based on the shift handover note, the new loading dock door code is **4471** (note.txt L2).");
    expect(kept.modelText).toBe(answer);
    expect(kept.citations).toMatchObject({ checked: 1, supported: 1 });
    const removed = await ask(note, answer, { citationMarkers: "remove" });
    expect(removed.text).toBe("Based on the shift handover note, the new loading dock door code is **4471**.");
    expect(removed.modelText).toBe(answer);
    expect(removed.anchors).toMatchObject([{ at: "Based on the shift handover note, the new loading dock door code is **4471**".length, status: "resolved", sources: [`${note.id}:2-2`] }]);
    expect(removed.sources).toMatchObject([{ documentId: note.id, name: "note.txt", from: 2, to: 2 }]);
    const hidden = await ask(note, answer, { showCitations: false });
    expect(hidden.text).toBe(removed.text);
    const token = await ask(note, "The code is 4471 [note.txt:L2], the battery at 60 percent [note.txt:L3].", { citationMarkers: "token" });
    expect(token.text).toBe("The code is 4471⟦1⟧, the battery at 60 percent⟦2⟧.");
    // No mark: the label of a link, a place with no file, and words beside the place.
    const none = "See [note.txt:L2](https://example.com/note), [L3] and [note.txt:L3, the battery].";
    const left = await ask(note, none, { citationMarkers: "remove" });
    expect(left.text).toBe(none);
    expect(left.anchors ?? []).toEqual([]);
  });

  /** A log of 12 lines, for the shapes of the live probe of 2026-12-06. */
  const log = { id: "log-7", name: "app.log", text: `${Array.from({ length: 12 }, (_, index) => `08:35:${10 + index} event ${index + 1}`).join("\n")}\n` };

  it("a range written as two marks joined by a dash is one citation: one chip, and no dash left", async () => {
    // As Gemini 4 Hydrogen wrote a range in 7 of 9 follow-up answers, at each thinking level.
    const answer = "Two slow queries came first ([[app.log:L3]]–[[app.log:L4]]). The failure followed [[app.log:L9]].";
    const kept = await ask(log, answer);
    expect(kept.text).toBe("Two slow queries came first (app.log L3-L4). The failure followed (app.log L9).");
    expect(kept.modelText).toBe(answer);
    expect(kept.citations).toMatchObject({ checked: 2, supported: 2 });
    expect(kept.citations?.cited?.map((one) => [one.from, one.to])).toEqual([[3, 4], [9, 9]]);
    const removed = await ask(log, answer, { citationMarkers: "remove" });
    expect(removed.text).toBe("Two slow queries came first. The failure followed.");
    expect(removed.anchors).toMatchObject([
      { at: "Two slow queries came first".length, status: "resolved", sources: ["log-7:3-4"] },
      { at: "Two slow queries came first. The failure followed".length, status: "resolved", sources: ["log-7:9-9"] },
    ]);
    expect(removed.sources).toMatchObject([{ key: "log-7:3-4", from: 3, to: 4 }, { key: "log-7:9-9", from: 9, to: 9 }]);
    const token = await ask(log, answer, { citationMarkers: "token" });
    expect(token.text).toBe("Two slow queries came first⟦1⟧. The failure followed⟦2⟧.");
    // Beside other words the parentheses are the sentence's, and stay: one chip stands in them.
    const beside = await ask(log, "Before the failure ([[app.log:L3]]–[[app.log:L8]], spanning `08:35:12` to `08:35:17`), nothing.", { citationMarkers: "token" });
    expect(beside.text).toBe("Before the failure (⟦1⟧, spanning `08:35:12` to `08:35:17`), nothing.");
    expect(beside.sources).toMatchObject([{ key: "log-7:3-8" }]);
  });

  it("a whole mark alone in an inline code span is a citation: its chip, and no backticks or brackets left", async () => {
    // As Gemini 4 Hydrogen (medium thinking) wrote every mark of an answer about a file with a Hebrew name.
    const hebrew = { ...log, id: "doc_c258be0f1d2e4a6b8c9d0e1f2a3b4c5d", name: "יומן שרת.log" };
    const answer = "* **שגיאת התשלום (`PAY-7731`):** התרחשה בבקשה `rq-58f2c1` (`[[יומן שרת.log:L9]]`).\n* **המשתמש:** `u-40817` (`[[יומן שרת.log:L3]]`).";
    const removed = await ask(hebrew, answer, { citationMarkers: "remove" });
    expect(removed.text).toBe("* **שגיאת התשלום (`PAY-7731`):** התרחשה בבקשה `rq-58f2c1`.\n* **המשתמש:** `u-40817`.");
    expect(removed.modelText).toBe(answer);
    expect(removed.anchors).toMatchObject([{ status: "resolved", sources: [`${hebrew.id}:9-9`] }, { status: "resolved", sources: [`${hebrew.id}:3-3`] }]);
    expect(removed.citations).toMatchObject({ checked: 2, supported: 2 });
    const token = await ask(hebrew, answer, { citationMarkers: "token" });
    expect(token.text).toBe("* **שגיאת התשלום (`PAY-7731`):** התרחשה בבקשה `rq-58f2c1`⟦1⟧.\n* **המשתמש:** `u-40817`⟦2⟧.");
    const kept = await ask(hebrew, answer);
    expect(kept.text).toBe("* **שגיאת התשלום (`PAY-7731`):** התרחשה בבקשה `rq-58f2c1` (יומן שרת.log L9).\n* **המשתמש:** `u-40817` (יומן שרת.log L3).");
    // Code that holds more than the mark stays code, and has no chip.
    const code = "Write `see [[יומן שרת.log:L3]]` to cite it.";
    const left = await ask(hebrew, code, { citationMarkers: "remove" });
    expect(left.text).toBe(code);
    expect(left.anchors ?? []).toEqual([]);
  });

  it("the document ID of the file alone in double brackets is a citation of the file: its chip, and no ID left", async () => {
    // As Gemini 3.5 Flash-Lite wrote it about a file with a Hebrew name, live on 2026-12-06.
    const hebrew = { ...log, id: "doc_1ba7eba7f5d94ccba97826c8f1bce767", name: "יומן שרת.log" };
    const answer = `על פי יומן השרת [[${hebrew.id}]]:\n\n* האירוע התשיעי נרשם [[${hebrew.id}:L9]].`;
    const removed = await ask(hebrew, answer, { citationMarkers: "remove" });
    expect(removed.text).toBe("על פי יומן השרת:\n\n* האירוע התשיעי נרשם.");
    expect(removed.modelText).toBe(answer);
    expect(removed.anchors).toMatchObject([
      { at: "על פי יומן השרת".length, status: "resolved", sources: [`${hebrew.id}:0-0`] },
      { status: "resolved", sources: [`${hebrew.id}:9-9`] },
    ]);
    expect(removed.sources?.[0]).toEqual({
      key: `${hebrew.id}:0-0`, documentId: hebrew.id, name: "יומן שרת.log", version: expect.any(String), textVersion: expect.any(Number),
      from: 0, to: 0, form: "line", whole: true, locators: [{ kind: "document" }], basis: "none", shown: true, seen: "shown", reason: "file_alone",
    });
    // The file has no line to check: only the mark with a line is counted.
    expect(removed.citations).toMatchObject({ checked: 1, supported: 1 });
    const token = await ask(hebrew, answer, { citationMarkers: "token" });
    expect(token.text).toBe("על פי יומן השרת⟦1⟧:\n\n* האירוע התשיעי נרשם⟦2⟧.");
    const kept = await ask(hebrew, answer);
    expect(kept.text).toBe("על פי יומן השרת (יומן שרת.log):\n\n* האירוע התשיעי נרשם (יומן שרת.log L9).");
    // A file's name alone, and the ID of no file of the question, stay as written.
    const none = "See [[יומן שרת.log]] and [[doc_ffffffffffffffffffffffffffffffff]].";
    const left = await ask(hebrew, none, { citationMarkers: "remove" });
    expect(left.text).toBe(none);
    expect(left.anchors ?? []).toEqual([]);
  });
});
