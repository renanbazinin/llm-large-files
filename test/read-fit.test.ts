// u8 (E7, decision 96): read_document fits the most lines that fit (a binary search, not steps of
// 0.7), and, when the application gave no `toolResultCharacters`, askWithFiles lets a read's cap
// grow to an eighth of the room left, in characters, at most 64,000. A given budget keeps its cap.
// MAX_READ_LINES and the declaration stay byte for byte. With u8 off, the reads of the 0.99.16 build.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskOptions, type ModelRequest, type ToolResult } from "llm-large-files";
import { MAX_READ_LINES, READ_DECLARATION } from "../src/read-tool.js";
import { UNITS, UNITS_0_99_16, type Units } from "../src/units.js";
import { calls, fakeModel, says, utf8 } from "./fake-model.js";

const words = ["השוכר", "המשכיר", "ישלם", "את", "דמי", "השכירות", "בתוך", "שבעה", "ימים", "מיום", "קבלת", "החשבונית", "ובלבד", "שהנכס", "יימסר", "במצב", "תקין", "כאמור", "בסעיף", "לעיל", "והצדדים", "מסכימים", "כי", "כל", "שינוי", "ייעשה", "בכתב"];
let seed = 7;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const line = (prefix: string, n: number) => {
  let out = `${prefix}.${n} `;
  while (out.length < 60 + rnd() * 60) out += `${words[Math.floor(rnd() * words.length)]} `;
  return `${out.trim()}.`;
};
const SECTION = 1_400;
const BEFORE = 300;
const lease = () => [
  ...Array.from({ length: BEFORE }, (_, i) => line("6", i)),
  "## 7. אחריות ותחזוקה", ...Array.from({ length: SECTION - 1 }, (_, i) => line("7", i + 1)),
  "## 8. סיום ההסכם", ...Array.from({ length: 300 }, (_, i) => line("8", i)),
].join("\n");

/** The section read from its first line, 600 lines a call, following next_start_line to its end. */
async function readSection(units?: Units, budget?: AskOptions["budget"]) {
  seed = 7;
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
  const meta = await files.ingest({ id: "lease", name: "חוזה שכירות.md", bytes: utf8(lease()) });
  const last = BEFORE + SECTION;
  const results: ToolResult[] = [];
  const model = fakeModel([(request: ModelRequest, index: number) => {
    const rounds = request.messages.filter((message) => message.role === "tools");
    const previous = rounds.at(-1)?.answers[0]?.result;
    if (previous) results.push(previous);
    const next = previous === undefined ? BEFORE + 1 : Number(previous.next_start_line);
    if (request.toolChoice === "none" || !Number.isFinite(next) || next > last) return says("Done.");
    return calls([{ id: `r${index}`, name: "read_document", args: { document_id: meta.id, start_line: next, end_line: next + MAX_READ_LINES - 1 } }]);
  }]);
  await askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "מה אומר סעיף 7?" }], budget: { inlineTokens: 2_000, ...budget }, limits: { toolTurns: 20 }, ...(units ? { [UNITS]: units } : {}) } as AskOptions);
  return results.map((result) => {
    const [from, to] = String(result.lines).split("-").map(Number);
    return { shown: to! - from! + 1, characters: JSON.stringify(result).length, result };
  });
}

describe("read_document sized to the room left (u8, E7)", () => {
  it("reads the 1,400-line Hebrew section in at most 3 calls on 1M (7 with u8 off)", async () => {
    const on = await readSection();
    const off = await readSection(UNITS_0_99_16);
    expect(off.length).toBe(7);
    expect(on.length).toBeLessThanOrEqual(3);
    for (const read of on) expect(read.characters).toBeLessThanOrEqual(64_000);
  });

  it("keeps a given toolResultCharacters as the cap, and fits the most lines in it", async () => {
    const on = await readSection(undefined, { toolResultCharacters: 24_000 });
    const off = await readSection(UNITS_0_99_16, { toolResultCharacters: 24_000 });
    for (const read of on) expect(read.characters).toBeLessThanOrEqual(24_000);
    // The exact fit shows more lines a call than steps of 0.7: 6 calls instead of 7.
    expect(off.length).toBe(7);
    expect(on.length).toBe(6);
    expect(on[0]!.shown).toBeGreaterThan(off[0]!.shown);
    // One line more would not have fitted: the exact fit leaves less than a line's room.
    expect(24_000 - 500 - on[0]!.characters).toBeLessThan(400);
  });

  it("leaves the declaration and MAX_READ_LINES as they were", () => {
    expect(MAX_READ_LINES).toBe(600);
    expect(READ_DECLARATION.description).toBe("Read a range of lines from a large attached file, with line numbers. Up to 600 lines per call; long results are cut and tell you where to continue.");
  });
});
