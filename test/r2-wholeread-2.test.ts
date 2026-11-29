import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore, type GenerateText, type ToolOptions } from "../src/index.js";
import { ALL_UNITS_ON, UNITS } from "../src/units.js";
import { utf8 } from "./fake-model.js";

describe("R2-wholeread-2: a part's place in words when its last line has no clause number", () => {
  it("never names a multi-clause part by its first clause alone", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10, mapChunkTokens: 1_500 } });
    const lines: string[] = [];
    for (let i = 1; i <= 90; i++) {
      lines.push(`${i}. The tenant pays a late fee of ${(i % 9) + 1}% under clause ${i} of this lease agreement.`);
      lines.push(`The fee is due within ${(i % 5) + 10} days of the notice the landlord sends for clause ${i}.`);
    }
    const meta = await files.ingest({ name: "lease.md", bytes: utf8(lines.join("\n")) });
    const sent: { system: string; prompt: string }[] = [];
    const starts: number[] = [];
    const parts: { from: number; to: number }[] = [];
    const generate: GenerateText = async ({ system, prompt }) => {
      sent.push({ system, prompt });
      const m = /^Document: lease\.md, lines (\d+)-(\d+)/.exec(prompt);
      if (m) {
        const part = { from: Number(m[1]), to: Number(m[2]) };
        if (!starts.includes(part.from)) { starts.push(part.from); parts.push(part); }
        starts.sort((a, b) => a - b);
        if (starts.indexOf(part.from) === 2) throw new Error("boom");
        return `Fees here (L${part.from}-${part.to}).`;
      }
      if (system.startsWith("You merge")) return "Merged notes.";
      return "The answer.";
    };
    const tools = files.tools([meta], { generate, retry: { retries: 0 }, [UNITS]: ALL_UNITS_ON } as ToolOptions);
    const result = await tools.execute("analyze_whole_document", { document_id: meta.id, task: "List the late fees." });
    const final = sent.find((r) => r.system.startsWith("You write a complete answer"))?.prompt ?? sent.at(-1)!.prompt;
    const singles = [...final.matchAll(/\(clause (\d+)\)|could not be read: clause (\d+)\b/gu)].map((x) => x[0]);
    expect(singles).toEqual([]);
    expect(String(result.note)).not.toMatch(/\(clause \d+\)/u);
  });
});
