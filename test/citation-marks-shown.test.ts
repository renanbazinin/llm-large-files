// What `askWithFiles` shows of an answer's citation marks (0.99.17), for two things the tests of
// the hider guarded that hold with marks too: a mark that names its file by the document ID, and
// words that look like a citation and are no mark; and for marks in parentheses of their own,
// which two recorded answers of Flash-Lite hold. The scanner itself is in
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
});
