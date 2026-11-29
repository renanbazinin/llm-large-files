// The foundation of 0.99.17 (a chat that stays cheap and honest): the fields the areas fill,
// declared once, all optional, and absent where nothing sets them. Nothing here changes a byte the
// model is sent: the units u8-u13 are in test/units.test.ts, the pointer rule's move in
// test/history-pointers.test.ts, the result keys' visibility in test/event-visibility.test.ts.
import { describe, expect, it } from "vitest";
import {
  askWithFiles,
  createLargeFiles,
  MemoryDocumentStore,
  type AnswerRemark,
  type AskEvent,
  type AskLimits,
  type AskOptions,
  type AskResult,
  type ChatMessage,
  type ChatTurn,
  type Evidence,
  type HistoryOptions,
  type LargeFilesOptions,
  type LargeFilesStats,
  type NoticeCode,
  type RemarksMode,
  type RetryOptions,
  type ToolOptions,
} from "llm-large-files";
import { fakeModel, says } from "llm-large-files/testing";
import { ALL_UNITS_ON, UNITS, type Units } from "../src/units.js";

type Notice = Extract<AskEvent, { type: "notice" }>;
type Retry = Extract<AskEvent, { type: "retry" }>;
type Text = Extract<AskEvent, { type: "text" }>;

describe("the fields of 0.99.17, declared once", () => {
  it("are all optional, of the types the decisions give (E1, E10, E16, E17, E18, E21-E23, E25)", () => {
    // Each line fails to compile when a field is missing or required.
    const history: Required<HistoryOptions> = { fullQuestions: 2, wholeReads: 2, unplanned: "forget" };
    const ask: Pick<Required<AskOptions>, "history" | "remarks" | "wholeReadConcurrency"> = { history, remarks: "hide", wholeReadConcurrency: 4 };
    const optional: Partial<AskOptions> = {};
    const limits: Pick<Required<AskLimits>, "answerWithinMs"> = { answerWithinMs: 4_000 };
    const tools: Pick<Required<ToolOptions>, "wholeReadConcurrency"> = { wholeReadConcurrency: 2 };
    const user: Required<ChatTurn> = { role: "user", text: "the file I just uploaded?", attachments: ["invoice-1"], usedDocumentIds: [] };
    const assistant: ChatTurn = { role: "assistant", text: "It is due on March 3.", usedDocumentIds: ["invoice-1"] };
    const remark: AnswerRemark = { requestId: "req_1", text: "I will check the totals again." };
    const result: Pick<Required<AskResult>, "usedDocumentIds" | "remarks"> = { usedDocumentIds: ["invoice-1"], remarks: [remark] };
    const evidence: Pick<Required<Evidence>, "skippedParts"> = { skippedParts: [[93, 137]] };
    const codes: NoticeCode[] = ["remark", "answer_retried"];
    const notice: Pick<Required<Notice>, "code" | "discardText" | "keepChars" | "requestId"> = { code: "answer_retried", discardText: true, keepChars: 47, requestId: "req_3" };
    const retry: Pick<Required<Retry>, "reason"> = { reason: "stream_cut" };
    const text: Pick<Required<Text>, "purpose"> = { purpose: "closing" };
    const library: Pick<Required<LargeFilesOptions>, "maxConcurrentModelRequests"> = { maxConcurrentModelRequests: 6 };
    const stats: Pick<Required<LargeFilesStats>, "modelRequests"> = { modelRequests: { active: 6, waiting: 2, waitedMs: 1_500 } };
    const retryOptions: Pick<Required<RetryOptions>, "rateLimitRetries" | "rateLimitBaseDelayMs"> = { rateLimitRetries: 4, rateLimitBaseDelayMs: 2_000 };
    const modes: RemarksMode[] = ["show", "hide"];
    const unplanned: Array<NonNullable<HistoryOptions["unplanned"]>> = ["forget", "keep", "send"];
    // @ts-expect-error a mode that is not one
    const wrong: HistoryOptions["unplanned"] = "drop";
    // @ts-expect-error remarks are shown or hidden
    const hidden: RemarksMode = "off";
    expect([ask, optional, limits, tools, user, assistant, result, evidence, codes, notice, retry, text, library, stats, retryOptions, modes, unplanned, wrong, hidden]).toHaveLength(19);
  });
});

/** The bytes of a two-question chat, its earlier turns marked with the fields of 0.99.17 or not. */
async function chatBytes(marked: boolean, units: Units): Promise<string> {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  const invoice = await files.ingest({ id: "invoice-1", name: "invoice.txt", bytes: new TextEncoder().encode("Invoice 7\nDue: March 3\nTotal: 1,200\n") });
  const salary = await files.ingest({ id: "salary-1", name: "salary.txt", bytes: new TextEncoder().encode("Dana earns 31,000.\n") });
  const messages: ChatMessage[] = [
    { role: "user", text: "What does Dana earn?", ...(marked ? { attachments: [salary.id] } : {}) },
    { role: "assistant", text: "Dana earns 31,000 (salary.txt L1).", ...(marked ? { usedDocumentIds: [salary.id] } : {}) },
    { role: "user", text: "And when is the file I just uploaded due?", ...(marked ? { attachments: [invoice.id] } : {}) },
  ];
  const model = fakeModel([says("March 3 (invoice.txt L2).")]);
  // salary.txt is not in this question: with u11 on, its answer would be withheld (E10).
  await askWithFiles({ files, model, documentIds: [invoice.id], messages, [UNITS]: units } as AskOptions);
  return JSON.stringify(model.requests);
}

describe("ChatTurn.attachments and ChatTurn.usedDocumentIds", () => {
  it("change no byte with u11 and u13 off: a chat that sets them sends what one without them sends", async () => {
    const off = { ...ALL_UNITS_ON, u11: false, u13: false };
    expect(await chatBytes(true, off)).toBe(await chatBytes(false, off));
    expect(await chatBytes(false, off)).toBe(await chatBytes(false, ALL_UNITS_ON));
  });
});
