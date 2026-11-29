// DX-3, the attachments line (0.99.17, E17, unit u13): a user turn that says which files came with
// it (`ChatTurn.attachments`) gets one text part before the user's words, `[Attached with this
// message: "invoice.txt"]`, the name JSON-quoted. The documents' text stays where it was; the system
// text and the other turns are byte for byte what they were, until a file is removed: then the
// marked turn says it is no longer available (one prefix miss from that turn on). A second file of
// the same name in the question adds the document_id to the older turn's line: one miss too.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskOptions, type ChatMessage } from "llm-large-files";
import { fakeModel, says, utf8 } from "llm-large-files/testing";
import { ALL_UNITS_ON, UNITS, type Units } from "../src/units.js";

async function library() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  const contract = await files.ingest({ id: "contract-1", name: "contract.txt", bytes: utf8("Clause 1. The supplier delivers.\n") });
  const invoice = await files.ingest({ id: "invoice-1", name: "invoice.txt", bytes: utf8("Invoice 77: total 1,200 ILS.\n") });
  return { files, contract, invoice };
}

async function ask(files: Awaited<ReturnType<typeof library>>["files"], documentIds: string[], messages: ChatMessage[], units: Units = ALL_UNITS_ON, more: Partial<AskOptions> = {}) {
  const model = fakeModel([says("ok")]);
  await askWithFiles({ files, model, documentIds, messages, ...more, [UNITS]: units } as AskOptions);
  return model.requests[0]!;
}

const chat = (marked: boolean, invoiceId = "invoice-1"): ChatMessage[] => [
  { role: "user", text: "מה כתוב בחוזה?" },
  { role: "assistant", text: "החוזה עוסק באספקה." },
  { role: "user", text: "סכם לי את הקובץ שהעליתי עכשיו", ...(marked ? { attachments: [invoiceId] } : {}) },
];

describe("the attachments line (E17, u13)", () => {
  it("goes before the user's words in the marked turn only, and changes nothing else", async () => {
    const { files, contract, invoice } = await library();
    const ids = [contract.id, invoice.id];
    const marked = await ask(files, ids, chat(true));
    const plain = await ask(files, ids, chat(false));
    expect(marked.messages.at(-1)).toEqual({ role: "user", parts: [{ text: '[Attached with this message: "invoice.txt"]' }, { text: "סכם לי את הקובץ שהעליתי עכשיו" }] });
    expect(marked.system).toBe(plain.system);
    expect(JSON.stringify(marked.messages.slice(0, -1))).toBe(JSON.stringify(plain.messages.slice(0, -1)));
    // 43 characters, about 13 tokens.
    expect('[Attached with this message: "invoice.txt"]'.length).toBe(43);
  });

  it("is not there with u13 off", async () => {
    const { files, contract, invoice } = await library();
    const off = { ...ALL_UNITS_ON, u13: false };
    expect(JSON.stringify(await ask(files, [contract.id, invoice.id], chat(true), off))).toBe(JSON.stringify(await ask(files, [contract.id, invoice.id], chat(false), off)));
  });

  it("sits after the documents in the first turn, before the user's words; after them when the documents go last", async () => {
    const { files, invoice } = await library();
    const first: ChatMessage[] = [{ role: "user", text: "What is the total?", attachments: [invoice.id] }];
    const request = await ask(files, [invoice.id], first);
    const parts = (request.messages[0] as { parts: Array<{ text: string }> }).parts;
    expect(parts.map((part) => part.text.slice(0, 20))).toEqual([parts[0]!.text.slice(0, 20), '[Attached with this ', "What is the total?"]);
    expect(parts[0]!.text).toContain("Invoice 77");
    const last = await ask(files, [invoice.id], first, ALL_UNITS_ON, { documentPlacement: "last" });
    const lastParts = (last.messages[0] as { parts: Array<{ text: string }> }).parts;
    expect(lastParts[0]!.text).toBe('[Attached with this message: "invoice.txt"]');
    expect(lastParts[1]!.text).toBe("What is the total?");
  });

  it("names a file no longer planned as no longer available, JSON-quotes names, and adds the ID when two files share a name", async () => {
    const { files, contract, invoice } = await library();
    const twin = await files.ingest({ id: "invoice-2", name: "invoice.txt", bytes: utf8("Invoice 78: total 900 ILS.\n") });
    const odd = await files.ingest({ id: "odd-1", name: 'a"b.txt', bytes: utf8("x\n") });
    const messages: ChatMessage[] = [
      { role: "user", text: "Read these", attachments: [invoice.id, twin.id, odd.id] },
      { role: "assistant", text: "Done." },
      { role: "user", text: "And this one?", attachments: ["salary-1"] },
      { role: "tools", version: 1, calls: [{ id: "c1", name: "read_document", args: { document_id: "salary-1", start_line: 1 }, result: { error: "gone" } }] },
      { role: "assistant", text: "It is gone." },
      { role: "user", text: "Now?" },
    ];
    const request = await ask(files, [contract.id, invoice.id, twin.id, odd.id], messages);
    const sent = JSON.stringify(request.messages);
    expect(sent).toContain(JSON.stringify('[Attached with this message: "invoice.txt" (document_id "invoice-1"), "invoice.txt" (document_id "invoice-2"), "a\\"b.txt"]'));
    expect(sent).toContain(JSON.stringify("[Attached with this message: a file that is no longer available]"));
    // A name the history gives.
    const named: ChatMessage[] = [
      { role: "user", text: "Salary?", attachments: ["salary-1"] },
      { role: "tools", version: 1, calls: [{ id: "c1", name: "read_document", args: { document_id: "salary-1", start_line: 1 }, result: { document: "salary.txt", lines: "1-1", total_lines: 1, text: "1| x" } }] },
      { role: "assistant", text: "x" },
      { role: "user", text: "Now?" },
    ];
    expect(JSON.stringify((await ask(files, [contract.id], named)).messages)).toContain(JSON.stringify('[Attached with this message: "salary.txt", no longer available]'));
  });
});

describe("a second file of the same name (G24)", () => {
  it("adds the first file's document_id to an older turn's line, and changes nothing else in it", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const inv1 = await files.ingest({ id: "inv-1", name: "invoice.txt", bytes: utf8("Invoice 77: total 1,200 ILS.\n") });
    const send = async (documentIds: string[], messages: ChatMessage[]) => {
      const model = fakeModel([says("ok")]);
      await askWithFiles({ files, model, documentIds, messages, documentPlacement: "last", [UNITS]: ALL_UNITS_ON } as AskOptions);
      return model.requests[0]!;
    };
    const turn1: ChatMessage = { role: "user", text: "What is the total?", attachments: [inv1.id] };
    const q2 = await send([inv1.id], [turn1, { role: "assistant", text: "1,200 ILS." }, { role: "user", text: "Thanks. Due date?" }]);
    const inv2 = await files.ingest({ id: "inv-2", name: "invoice.txt", bytes: utf8("Invoice 78: total 900 ILS.\n") });
    const q3 = await send([inv1.id, inv2.id], [turn1, { role: "assistant", text: "1,200 ILS." }, { role: "user", text: "Thanks. Due date?" }, { role: "assistant", text: "Not stated." }, { role: "user", text: "And this one?", attachments: [inv2.id] }]);
    const firstLine = (request: typeof q2) => (request.messages[0] as { parts: Array<{ text: string }> }).parts.find((part) => part.text.startsWith("[Attached"))!.text;
    expect(firstLine(q2)).toBe('[Attached with this message: "invoice.txt"]');
    expect(firstLine(q3)).toBe('[Attached with this message: "invoice.txt" (document_id "inv-1")]');
  });
});
