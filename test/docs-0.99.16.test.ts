// The reference docs of 0.99.16 against what the code does: the
// review of 0.99.16 found pages that still described 0.99.15 (F37, F47, F61-F65). Each test reads
// what the code gives, then checks that the page says it.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compactToolTurns, createLargeFiles, describeLocator, MemoryDocumentStore, stubResult, type CardContext, type ToolTurn } from "../src/index.js";
import { inlineInstruction } from "../src/plan.js";
import { READ_ROWS_DECLARATION } from "../src/read-tool.js";
import { wholeFileHint } from "../src/search-notes.js";
import { utf8 } from "./fake-model.js";
import { book, SALES_BOOK } from "./workbook-fixtures.js";
import { workbook } from "./xlsx-fixtures.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");
/** A text with each run of white space one space, as Markdown reads a wrapped line. */
const flat = (text: string) => text.replace(/\s+/g, " ");
const between = (text: string, from: string, to: string) => {
  const start = text.indexOf(from);
  expect(start, `"${from}" is in the page`).toBeGreaterThanOrEqual(0);
  const end = text.indexOf(to, start + from.length);
  return text.slice(start, end === -1 ? undefined : end);
};
const cell = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
const xcell = (row: number, ...values: Array<string | number>) => `<row r="${row}">${values.map((value, at) => `<c r="${String.fromCharCode(65 + at)}${row}"${typeof value === "string" ? ` t="inlineStr"><is><t>${value}</t></is></c>` : `><v>${value}</v></c>`}`).join("")}</row>`;

const security = read("docs/security.md");
const changelog = read("CHANGELOG.md");
const tools = read("docs/reference/tools.md");
const ask = read("docs/reference/ask.md");

describe("F37: a workbook card's first_lines, as security.md tells them", () => {
  it("are rows without N|, and the Cards section and the CHANGELOG say so", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const rows = Array.from({ length: 300 }, (_, i) => `<row r="${i + 1}">${cell(`A${i + 1}`, i === 0 ? "Region" : `East ${i}`)}${cell(`B${i + 1}`, i === 0 ? "Amount" : `0${12345678 + i}`)}</row>`).join("");
    const meta = await files.ingest({ name: "sales.xlsx", bytes: await workbook(rows) });
    const seen: CardContext[] = [];
    await files.prepare([meta.id], { tokens: 0, bytes: 0 }, { onCard: (context) => void seen.push(context) });
    const lines = String(seen[0]!.result.first_lines).split("\n");
    expect(lines.some((line) => /^\d+\| /.test(line))).toBe(false);
    expect(lines.slice(0, 3)).toEqual(["## Sheet 1: Data", "Columns: | A | B |", "Row 1: | Region | Amount |"]);

    const cards = between(security, "### Cards\n", "### Quotes and previews");
    expect(cards).toContain("for a workbook, its rows as `\"Row R: | … |\"` lines");
    const breaking = between(changelog, "- **Breaking for hooks: cards go through `onToolResult`**", "- **Breaking for hooks: `onToolResult` gets");
    expect(breaking).toContain("a workbook's `first_lines` are its rows without \"N|\"");
  });
});

describe("F47: security.md names the text-bearing fields 0.99.16 adds to tool results", () => {
  it("a heading and a header cell reach the model through section and table_headers", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
    const md = ["# Agreement", "", "## CANARY-HEADING Payments", ...Array.from({ length: 30 }, (_, i) => `Clause ${i + 1}: the fee is ${i} shekels.`)].join("\n");
    const meta = await files.ingest({ name: "contract.md", bytes: utf8(md) });
    const csv = ["CANARY-HEADER-ITEM,amount", ...Array.from({ length: 60 }, (_, i) => `sale ${i + 1},${i + 1}`)].join("\n");
    const csvMeta = await files.ingest({ name: "sales.csv", bytes: utf8(csv) });
    const set = files.tools([meta, csvMeta]);
    const result = await set.execute("read_document", { document_id: meta.id, start_line: 10, end_line: 12 });
    const csvResult = await set.execute("read_document", { document_id: csvMeta.id, start_line: 20, end_line: 22 });
    expect(result.section).toContain("CANARY-HEADING");
    expect(JSON.stringify(csvResult.table_headers)).toContain("CANARY-HEADER-ITEM");
  });

  it("the hook section lists them for a hook that masks named fields", () => {
    const hook = between(security, "- **It fails closed.**", "### Cards\n");
    const bullet = between(hook, "- **New fields quote the document (0.99.17).**", "\n- **");
    for (const field of ["section", "table_headers", "page_label", "page_labels", "rows_with_terms", "sheet", "sections_shown", "rows_shown", "note"]) {
      expect(bullet, field).toContain("`" + field);
    }
  });
});

describe("F61: numberInline docs and a workbook sent whole", () => {
  it("prepare sends a workbook as unnumbered rows in a frame that counts sheets, and asks for rows", async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 100_000 } });
    const wb = await files.ingest({ id: "sales", name: "sales.xlsx", bytes: await book(SALES_BOOK) });
    const prepared = await files.prepare([wb.id], { tokens: 0, bytes: 0 }, { numberInline: true });
    const block = prepared.blocks.get(wb.id)!.split("\n");
    expect(block[0]).toMatch(/"sales\.xlsx" \(xlsx, 3 sheets; it ends only/);
    expect(block.slice(1, 4)).toEqual(["## Sheet 1: Sales", "Columns: | A | B | C |", "Row 1: | Region | Amount | Notes |"]);
    const rowsLine = inlineInstruction({ plan: { ...prepared.plan, searchable: [] } }, true);
    expect(rowsLine).toBe("Cite the Row number shown, like (sales.xlsx, Sales, Row 8).");

    const library = read("docs/reference/library.md");
    const row = library.split("\n").find((line) => line.startsWith("| `numberInline` |"))!;
    expect(row).toContain(rowsLine);
    expect(row).toContain("`Row R: \\| … \\|`");
    const mixed = inlineInstruction({ plan: { ...prepared.plan, inline: [wb, { ...wb, id: "notes", format: "text" }], searchable: [] } }, true);
    expect(row).toContain(mixed);
    const frame = between(library, "A document sent whole sits between these two lines", "- `<mark>`");
    expect(frame).toContain("<sheets>");
    expect(frame).toContain("`Row R: | … |`");
    const guide = flat(between(read("docs/guides/own-adapter-and-loop.md"), "`numberInline: true` numbers the lines", "- `inlineTables: \"tools\"`"));
    expect(guide).toContain(rowsLine);
    expect(guide).toContain(mixed);
    const how = flat(between(read("docs/how-it-works.md"), "Every line of a file sent whole carries its number", "- **Tables that the tools still count**"));
    expect(how).toContain("`Row 8: | … |`");
    expect(how).toContain(rowsLine);
  });
});

describe("F62: the stubResult table and compactToolTurns text", () => {
  const table = between(ask, "| Tool | The stand-in keeps |", "Guide: [your own adapter and loop]");
  const rowOf = (tool: string) => table.split("\n").find((line) => line.startsWith(`| \`${tool}\``))!;
  const pad = "x".repeat(900);
  const undocumented = (tool: string, stub: object | undefined) => Object.keys(stub ?? {}).filter((key) => !["document", "dropped", "note"].includes(key) && !rowOf(tool).includes(`\`${key}\``));

  it("read: pages, page_labels, section, rows", () => {
    const stub = stubResult({ id: "1", name: "read_document", args: { document_id: "d", start_line: 3, end_line: 4 } },
      { document: "r.pdf", lines: "3-4", pages: "2", page_labels: "ii", section: "Confidential Merger Terms", total_lines: 50, text: `3| ${pad}\n4| Row 7: | a |` });
    expect(Object.keys(stub!)).toEqual(expect.arrayContaining(["pages", "page_labels", "section", "rows"]));
    expect(undocumented("read_document", stub)).toEqual([]);
  });
  it("search: sections_shown holds heading text, and rows_shown, pages_shown", () => {
    const stub = stubResult({ id: "2", name: "search_document", args: { document_id: "d", query: "merger" } },
      { document: "c.txt", mode: "exact", total_matching_lines: 2, matches: [{ line: 10, section: "Confidential Merger Terms", text: pad }, { line: 40, section: "Payments", text: pad }] });
    expect(stub?.sections_shown).toEqual(["Confidential Merger Terms", "Payments"]);
    expect(undocumented("search_document", stub)).toEqual([]);
    expect(rowOf("search_document")).toContain("`rows_shown`");
    expect(rowOf("search_document")).toContain("`pages_shown`");
  });
  it("aggregate: sheet, header_row", () => {
    const stub = stubResult({ id: "3", name: "aggregate_table", args: { document_id: "d" } },
      { document: "s.xlsx", table: "Sheet 1: Ledger", sheet: "Ledger", header_row: 1, rows_matched: 5, total_groups: 1, groups: [{ key: "a", count: 5 }], top_rows: [pad] });
    expect(stub).toMatchObject({ sheet: "Ledger", header_row: 1 });
    expect(undocumented("aggregate_table", stub)).toEqual([]);
    const keeps = between(tools, "A\nresult dropped to make room keeps", "Its\ngroups keep their values");
    expect(keeps).toContain("`sheet`");
    expect(keeps).toContain("`header_row`");
  });
  it("compactToolTurns replaces a small workbook result with numbered lines, and the page says so", () => {
    const result = { document: "sales.xlsx", lines: "3-4", total_lines: 9, rows: "3| Row 1: | a |\n4| Row 2: | b |" };
    const odd: ToolTurn = { role: "tools", version: 1, calls: [{ id: "x1", name: "read_document", args: { document_id: "sales", start_line: 3, end_line: 4 }, result }] };
    const out = compactToolTurns([odd])[0]!.calls[0]!.result;
    expect(JSON.stringify(result).length).toBeLessThan(700);
    expect(out.dropped).toBe(true);
    const compact = between(ask, "### compactToolTurns(turns)", "### stubResult");
    expect(compact).toContain("whatever its size");
  });
});

describe("F63: tools.md result tables against default results", () => {
  function fieldsOf(after: string): Set<string> {
    const lines = tools.slice(tools.indexOf(after)).split("\n");
    const first = lines.findIndex((line) => line.startsWith("| Field |"));
    const fields = new Set<string>();
    for (const line of lines.slice(first + 2)) {
      if (!line.startsWith("|")) break;
      for (const found of (line.split("|")[1] ?? "").matchAll(/`([a-z_]+)(?:\[\]\.([a-z_]+))?`/g)) fields.add(found[2] ?? found[1]!);
    }
    return fields;
  }
  async function searchedWorkbook() {
    const files = createLargeFiles({ store: new MemoryDocumentStore(), requireOwner: false, budget: { inlineTokens: 3_000 } });
    const rows = Array.from({ length: 1_500 }, (_, index) => xcell(index + 2, `Item number ${index + 1} of the long list`, index * 3));
    const big = await files.ingest({ id: "sheet-2", name: "items.xlsx", bytes: await workbook(xcell(1, "Item", "Amount") + rows.join("")) });
    return { files, big };
  }

  it("aggregate_table: every key is in the Result table, and cite is described for searched workbooks", async () => {
    const { files, big } = await searchedWorkbook();
    const result = await files.tools([big]).execute("aggregate_table", { document_id: big.id, metrics: ["count", "max:Amount"] });
    const documented = fieldsOf("Result:\n\n| Field | Type | Meaning |");
    const groups = between(between(tools, "## `aggregate_table`", "### Total and subtotal rows"), "| `groups` | array |", "\n");
    const groupKeys = Object.keys((result.groups as Record<string, unknown>[])[0]!).filter((key) => !key.includes(":") && key !== "count");
    expect(Object.keys(result).filter((key) => !documented.has(key))).toEqual([]);
    expect(groupKeys.filter((key) => !groups.includes(`\`${key}\``))).toEqual([]);
    expect(String(result.cite)).toMatch(/^Cite the rows in your answer by sheet and Row number, like \(items\.xlsx, Data, Row 2/);
    const citeRow = tools.split("\n").find((line) => line.startsWith("| `cite` |"))!;
    expect(citeRow).toContain("Cite the rows in your answer by sheet and Row number");
    expect(citeRow).toContain("searched");
    expect(flat(tools)).toContain("Each group lists where its first rows are, to cite.");
  }, 60_000);

  it("read_document: the whole_file string quoted is the default one, and the declaration over a workbook is quoted", () => {
    expect(wholeFileHint(120, false)).toBe("Only 120 lines fit here. To read the whole file for a task that needs all of it, such as a full summary or a timeline, use analyze_whole_document.");
    const row = tools.split("\n").find((line) => line.startsWith("| `whole_file` |"))!;
    expect(row).toContain("To read the whole file for a task that needs all of it");
    expect(tools).toContain(READ_ROWS_DECLARATION.description);
  });

  it("read_document: every key of a read by rows, and of the other reads, is in the Field table", async () => {
    const { files, big } = await searchedWorkbook();
    const result = await files.tools([big]).execute("read_document", { document_id: big.id, sheet: "Data", start_row: 5, end_row: 10, start_line: 3 });
    const documented = fieldsOf("A read that shows every line asked for");
    expect(Object.keys(result).filter((key) => !documented.has(key))).toEqual([]);
    for (const field of ["page_labels", "continued_lines", "continued_note", "arguments_note", "section", "table_headers", "next_start_row"]) expect(documented.has(field), field).toBe(true);
    const past = between(tools, "**A start past the end**", "### Workbooks: rows, not lines");
    expect(past).toContain("give sheet and start_row");
  }, 60_000);

  it("search_document keywords: the passages' keys are in the Field table", async () => {
    const files = createLargeFiles({ store: new MemoryDocumentStore(), requireOwner: false, budget: { inlineTokens: 10 } });
    const md = ["# Agreement", "", "## Payments", "", "| Item | Amount |", "| --- | --- |", ...Array.from({ length: 40 }, (_, i) => `| late fee ${i} | ${i} |`), "", ...Array.from({ length: 40 }, (_, i) => `Clause ${i}: a late fee is paid.`)].join("\n");
    const meta = await files.ingest({ name: "contract.md", bytes: utf8(md) });
    const result = await files.tools([meta]).execute("search_document", { document_id: meta.id, query: "late fee", mode: "keywords" });
    const documented = fieldsOf("Results of `keywords`:");
    const passageKeys = new Set((result.passages as Record<string, unknown>[]).flatMap((passage) => Object.keys(passage)));
    expect(passageKeys.has("rows_with_terms")).toBe(true);
    expect(Object.keys(result).filter((key) => !documented.has(key))).toEqual([]);
    expect([...passageKeys].filter((key) => !documented.has(key))).toEqual([]);
    for (const field of ["section", "page_labels", "continued_lines", "continued_note", "rows_with_terms", "table_headers"]) expect(documented.has(field), field).toBe(true);
  }, 60_000);
});

describe("F64: the TS error codes of the 0.99.16 upgrade", () => {
  it("tsc gives TS2739 for DocumentMeta and Evidence, TS2741 for ExtractedText, as the pages say", () => {
    const dir = mkdtempSync(join(tmpdir(), "docs-ts-"));
    try {
      const source = join(dir, "case.ts");
      writeFileSync(source, [
        // With "/" on every system: a "\\" in an import is an escape.
        `import type { DocumentMeta, Evidence, ExtractedText } from ${JSON.stringify(join(root, "src/index.ts").replaceAll("\\", "/"))};`,
        `declare const m: Record<keyof Omit<DocumentMeta, "hasTable" | "pageLabels">, 1>;`,
        `export const a: Record<keyof DocumentMeta, 1> = m;`,
        `declare const e: Record<keyof Omit<Evidence, "failedParts">, 1>;`,
        `export const b: Record<keyof Evidence, 1> = e;`,
        `declare const x: Record<keyof Omit<ExtractedText, "pageLabels">, 1>;`,
        `export const c: Record<keyof ExtractedText, 1> = x;`,
        // From 0.99.15 to 0.99.17, as the changelog's one entry counts them: Evidence has two keys more.
        `declare const f: Record<keyof Omit<Evidence, "failedParts" | "skippedParts">, 1>;`,
        `export const d: Record<keyof Evidence, 1> = f;`,
      ].join("\n"));
      let out = "";
      try {
        // The compiler's own script, run by this Node: node_modules/.bin/tsc is a shell script, which Windows does not run.
        execFileSync(process.execPath, [createRequire(import.meta.url).resolve("typescript/bin/tsc"), "--noEmit", "--strict", "--target", "es2022", "--module", "nodenext", "--moduleResolution", "nodenext", "--skipLibCheck", "--allowImportingTsExtensions", source], { encoding: "utf8" });
      } catch (error) {
        out = String((error as { stdout?: unknown }).stdout);
      }
      const code = (line: number) => out.split("\n").find((text) => text.includes(`case.ts(${line},`))?.match(/TS\d+/)?.[0];
      expect([code(3), code(5), code(7), code(9)]).toEqual(["TS2739", "TS2741", "TS2741", "TS2739"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const upgrading = between(read("docs/upgrading-0.99.md"), "## From 0.99.15 to 0.99.17", "### Behavior to check in 0.99.17");
    const row = (text: string) => upgrading.split("\n").find((line) => line.startsWith(`| A \`Record<keyof ${text}, …>\``))!;
    expect(row("DocumentMeta")).toContain("| TS2739:");
    // The page has one step, from 0.99.15 to 0.99.17: there Evidence has two keys more, as line 9 above.
    expect(row("Evidence")).toContain("| TS2739:");
    expect(row("ExtractedText")).toContain("| TS2741:");
    expect(upgrading).not.toContain("TS2740");
    // The changelog has one entry for 0.99.16 and 0.99.17, read from 0.99.15: there Evidence has two keys more.
    const entry = between(changelog, "## 0.99.17", "### New: what you can add");
    expect(flat(entry)).toContain("A `Record<keyof DocumentMeta, …>` fails with TS2739, as does one of the other types with two keys more (`AskOptions`, `ChatTurn`, `AskResult`, `Evidence`), and one of a type with one key more (`AskLimits`, `CitedSource`, `ExtractedText`, `PrepareOptions`, `ToolResultContext`) with TS2741");
    expect(entry).not.toContain("TS2740");
  }, 300_000);
});

describe("F65: ask.md's API list, CitationHider and describeLocator", () => {
  it("lists CardContext in the import block and the contents", () => {
    expect(read("src/index.ts")).toMatch(/\bCardContext\b/);
    const imports = ask.slice(0, ask.indexOf("```", ask.indexOf("```ts") + 5));
    expect(imports).toContain("CardContext");
    expect(between(ask, "Contents:", "The rest of the main entry")).toContain("(#cardcontext)");
  });
  it("says sheets is a new option of CitationHider, whose constructor takes options", () => {
    const hider = between(ask, "### `CitationCheck`", "### Sources and chips");
    expect(hider).toContain("constructor(names?: Record<string, string>, content?: readonly string[], options?: CitationHiderOptions);");
    expect(hider).toContain("Since 0.99.17 `CitationHiderOptions` has `sheets`");
    expect(hider).not.toContain("takes a third argument");
  });
  it("gives describeLocator's page-label form", () => {
    expect(describeLocator({ kind: "page", page: 4, pageLabel: "iv" } as never, "en")).toBe("page iv (PDF page 4)");
    expect(between(ask, "#### describeLocator", "### `AnswerInfo`")).toContain("\"page iv (PDF page 4)\"");
  });
});
