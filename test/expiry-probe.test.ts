// Decision 3's offline gate (0.99.17, the roadmap's gate line; brief §6 line 6): the expiry probe of
// specs/05-quick-fixes §4.1, extended to assistant turns. Three earlier questions: Q1 reads
// contract.txt and salary.txt ("Dana earns 31,000"), Q2 reads memo.txt, Q3 reads nothing and repeats
// the salary from the history. Then salary.txt is deleted and contract.txt expires; memo.txt stays.
// With the guide's 0.99.17 recipe (pruneToolTurns + assistantTurnOf, usedDocumentIds from the
// result), and with ChatTurn.usedDocumentIds passed to askWithFiles alone, "31,000" is in 0
// requests, and the memo.txt answer is kept (2 of 3 answers withheld). Flows A and B0 of §4.1 are
// apps that did not upgrade: reported, not gated.
import { describe, expect, it } from "vitest";
import { askWithFiles, assistantTurnOf, createLargeFiles, MemoryDocumentStore, pruneToolTurns, type AskResult, type ChatMessage, type ChatTurn } from "llm-large-files";
import { calls, fakeModel, says, utf8 } from "llm-large-files/testing";

const HOUR = 3_600_000;
const CANARY = { contract: "Clause 6: notice 30 days.", salary: "Dana: 31,000 ILS a month." };
type Record = { question: string; result: AskResult };

async function probe() {
  let clock = Date.parse("2026-11-01T08:00:00Z");
  const now = () => new Date(clock);
  const files = createLargeFiles({ store: new MemoryDocumentStore({ now }), now });
  const owner = "u1";
  const scope = ["u1", "chat1"];
  const contract = await files.ingest({ id: "contract-1", name: "contract.txt", bytes: utf8(`Clause 5: penalty 10,000 ILS.\n${CANARY.contract}\n`), owner, scope });
  const salary = await files.ingest({ id: "salary-1", name: "salary.txt", bytes: utf8(`${CANARY.salary}\n`), owner, scope });
  clock += 48 * HOUR;
  const memo = await files.ingest({ id: "memo-1", name: "memo.txt", bytes: utf8("The office opens at 9.\n"), owner, scope });
  clock -= 48 * HOUR;
  const names = new Map([contract, salary, memo].map((meta) => [meta.id, meta.name]));
  const all = [...names.keys()];
  const records: Record[] = [];
  // The 0.99.13 guide's history: every stored round, the model's own text.
  const plain = (list: Record[]): ChatMessage[] => list.flatMap((record) => [{ role: "user" as const, text: record.question }, ...record.result.toolTurns, { role: "assistant" as const, text: record.result.modelText }]);
  const ask = async (question: string, script: Parameters<typeof fakeModel>[0]) => {
    const result = await askWithFiles({ files, model: fakeModel(script), owner, scope, documentIds: all, messages: [...plain(records), { role: "user", text: question }], budget: { inlineTokens: 1 }, citationMarkers: "remove" });
    records.push({ question, result });
  };
  await ask("Penalty and Dana's salary?", [calls([{ name: "read_document", args: { document_id: contract.id, start_line: 1 } }, { name: "read_document", args: { document_id: salary.id, start_line: 1 } }]), says("The penalty is 10,000 ILS [[contract.txt:L1]]; Dana earns 31,000 [[salary.txt:L1]].")]);
  await ask("When does the office open?", [calls([{ name: "read_document", args: { document_id: memo.id, start_line: 1 } }]), says("At 9 [[memo.txt:L1]].")]);
  await ask("And twice Dana's salary?", [says("62,000 ILS, twice 31,000 [[salary.txt:L1]].")]);
  clock += 24 * HOUR;
  await files.delete(salary.id, { owner, scope });
  clock += 49 * HOUR;
  const live = new Set<string>();
  for (const id of all) if (await files.getMeta(id, { owner, scope })) live.add(id);
  /** The figure's count in the first request of the follow-up asked with `history` and `documentIds`. */
  const flow = async (documentIds: string[], history: ChatMessage[]) => {
    const model = fakeModel([says("ok")]);
    await askWithFiles({ files, model, owner, scope, documentIds, messages: [...history, { role: "user", text: "And what is the penalty in clause 5 again?" }], onMissingDocuments: "drop" });
    const body = JSON.stringify(model.requests[0]);
    return { figure: (body.match(/31,000/g) ?? []).length, canaries: Object.values(CANARY).filter((line) => body.includes(line)).length, withheld: (body.match(/This answer is not shown/g) ?? []).length };
  };
  return { records, live, names, all, plain, flow };
}

describe("decision 3: a removed file's figure in no request (the expiry probe, extended)", () => {
  it("the probe is set up as §4.1: memo.txt alone is left, and the answers used what they cite", async () => {
    const { records, live } = await probe();
    expect([...live]).toEqual(["memo-1"]);
    expect(records.map((record) => record.result.usedDocumentIds)).toEqual([["contract-1", "salary-1"], ["memo-1"], ["salary-1"]]);
  });

  it("the guide's 0.99.17 recipe: pruneToolTurns and assistantTurnOf, the IDs it kept, \"drop\": 0 requests with \"31,000\", 2 of 3 answers withheld", async () => {
    const { records, live, names, all, flow } = await probe();
    const history = records.flatMap((record): ChatMessage[] => [
      { role: "user", text: record.question },
      ...pruneToolTurns(record.result.toolTurns, live),
      assistantTurnOf(record.result, live, "forget", { names })!,
    ]);
    const first = await flow(all, history);
    expect(first).toEqual({ figure: 0, canaries: 0, withheld: 2 });
    // The next question: the guide no longer lists the removed files.
    expect(await flow([...live], history)).toEqual(first);
  });

  it("askWithFiles alone, given ChatTurn.usedDocumentIds: the same, on the first question after the expiry and on the next", async () => {
    const { records, all, live, flow } = await probe();
    const history = records.flatMap((record): ChatMessage[] => [
      { role: "user", text: record.question },
      ...record.result.toolTurns,
      { role: "assistant", text: record.result.modelText, usedDocumentIds: record.result.usedDocumentIds } satisfies ChatTurn,
    ]);
    expect(await flow(all, history)).toEqual({ figure: 0, canaries: 0, withheld: 2 });
    expect(await flow([...live], history)).toEqual({ figure: 0, canaries: 0, withheld: 2 });
  });

  it("reports flows A and B0 of §4.1 as apps that did not upgrade: no IDs on their answers, so the figure is still sent", async () => {
    const { records, all, live, plain, flow } = await probe();
    // B0: the IDs it kept, "drop", rounds not pruned; the rounds go as stand-ins (E11), the answers as written.
    const b0 = await flow(all, plain(records));
    expect(b0.canaries).toBe(0);
    expect(b0.figure).toBeGreaterThan(0);
    // A: files.list's IDs (memo.txt only) and the same history.
    const a = await flow([...live], plain(records));
    expect(a.canaries).toBe(0);
    expect(a.figure).toBeGreaterThan(0);
    console.log(`decision 3, not upgraded: flow A "31,000" x${a.figure}, flow B0 x${b0.figure} (canary lines 0 in both, by E11)`);
  });
});
