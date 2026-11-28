// The forms an exact search finds (src/search-forms.ts, new in 0.99.15): Hebrew prefixes in a
// whole-word search (TOOLS-6, decisions 6 and 36) and the written forms of a number (TOOLS-12).
// The lease (test/fixtures/hebrew-lease.txt) is the fixture of specs/04-tables: 54 lines, חוזה on
// 20 of them in 14 forms.
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLargeFiles, FileDocumentStore, MemoryDocumentStore, toolResultSummary, type DocumentMeta, type LargeFiles, type ToolResult } from "../src/index.js";
import { grep, SearchableDocument } from "../src/search.js";
import { HebrewNeedle, NumberNeedle } from "../src/search-forms.js";
import { utf8 } from "./fake-model.js";

const LEASE = readFileSync(new URL("./fixtures/hebrew-lease.txt", import.meta.url), "utf8");
const HOZE_LINES = [2, 3, 4, 5, 6, 7, 8, 10, 13, 20, 36, 37, 38, 39, 44, 47, 48, 51, 52, 53];
const RLM = String.fromCharCode(0x200f);
const LRM = String.fromCharCode(0x200e);
const NBSP = String.fromCharCode(0xa0);
const NARROW_NBSP = String.fromCharCode(0x202f);
const GERSHAYIM = String.fromCharCode(0x5f4);
const LEFT_QUOTE = String.fromCharCode(0x201c);
const RIGHT_QUOTE = String.fromCharCode(0x201d);

let directory: string | undefined;
afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

type Form = { form: string; lines: number[]; line_count?: number; counted?: false };
const linesOf = (result: ToolResult) => ((result.matches ?? []) as Array<{ line: number }>).map((match) => match.line);
const formsOf = (result: ToolResult) => (result.forms ?? []) as Form[];
const formNames = (result: ToolResult) => formsOf(result).map((form) => form.form);
const doc = (text: string) => new SearchableDocument({ meta: { id: "doc_t", name: "t.txt" } as never, text });

/** The same file in memory, and read by range from a folder in small pieces: the results must agree. */
async function bothWays(name: string, text: string): Promise<Array<{ files: LargeFiles; meta: DocumentMeta; how: string }>> {
  const memory = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  directory = await mkdtemp(path.join(tmpdir(), "llf-search-forms-"));
  const ranged = createLargeFiles({ requireOwner: false, store: new FileDocumentStore(directory), budget: { inlineTokens: 10 }, wholeDocumentBytes: 0, scanChunkBytes: 1_024 });
  return [
    { files: memory, meta: await memory.ingest({ name, bytes: utf8(text) }), how: "in memory" },
    { files: ranged, meta: await ranged.ingest({ name, bytes: utf8(text) }), how: "by range" },
  ];
}

/** A search of one file held in memory. */
async function searcher(name: string, text: string) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const meta = await files.ingest({ name, bytes: utf8(text) });
  const tools = files.tools([meta]);
  return (args: Record<string, unknown>) => tools.execute("search_document", { document_id: meta.id, mode: "exact", max_results: 100, ...args });
}

describe("Hebrew prefixes in a whole-word search (TOOLS-6)", () => {
  it("finds חוזה with every prefix of the grammar, on 20 lines, and lists the forms", async () => {
    for (const { files, meta, how } of await bothWays("lease.txt", LEASE)) {
      const result = await files.tools([meta]).execute("search_document", { document_id: meta.id, query: "חוזה", mode: "exact", whole_word: true, max_results: 100 });
      expect(result.total_matching_lines, how).toBe(20);
      expect(linesOf(result), how).toEqual(HOZE_LINES);
      // Not the plural (החוזים, line 49) and not with a suffix (חוזהו, line 54).
      expect(formNames(result), how).toEqual(expect.arrayContaining(["החוזה", "בחוזה", "והחוזה", "ובחוזה", "וכשהחוזה", "ולכשהחוזה", "מהחוזה", "לחוזה", "שבחוזה", "כשהחוזה", "שחוזה", "לכשחוזה", "כחוזה", "חוזה"]));
      expect(formNames(result), how).not.toContain("החוזים");
      expect(result.exact_form_lines, how).toBe(2);
      expect(result.lines_with_all_forms, how).toBe(20);
      // Every form of a word of four letters counts.
      expect(formsOf(result).some((form) => form.counted === false), how).toBe(false);
      expect(result.forms_note, how).toBeUndefined();
      expect(formsOf(result).find((form) => form.form === "החוזה")?.lines, how).toEqual([2, 4, 10, 13, 20]);
    }
  });

  it("lists the prefixed forms of a word of two letters, and counts them only with include_prefixed (decision 6)", async () => {
    const search = await searcher("lease.txt", LEASE);
    const cases = [
      { word: "עד", total: 4, all: 11, forms: ["ועד", "בעד", "מעד", "לעד", "שעד"] },
      { word: "כל", total: 6, all: 14, forms: ["בכל", "לכל", "מכל", "שכל", "וכל"] },
      { word: "אם", total: 4, all: 9, forms: ["ואם", "שאם", "האם"] },
      // שים (line 17, "שים לב") is a form of ים by the grammar: an opt-in count accepts it.
      { word: "ים", total: 0, all: 4, forms: ["מהים", "הים", "בים", "לים"] },
    ];
    for (const { word, total, all, forms } of cases) {
      const result = await search({ query: word, whole_word: true });
      expect(result.total_matching_lines, word).toBe(total);
      expect(result.lines_with_all_forms, word).toBe(all);
      expect(formNames(result), word).toEqual(expect.arrayContaining(forms));
      for (const form of formsOf(result)) expect(form.counted, `${word}: ${form.form}`).toBe(form.form === word ? undefined : false);
      expect(result.forms_note, word).toMatch(/counted: false/);
      // Counted only on request (include_prefixed, accepted since 0.99.15 and not declared yet).
      const included = await search({ query: word, whole_word: true, include_prefixed: true });
      expect(included.total_matching_lines, word).toBe(all);
      expect(formsOf(included).some((form) => form.counted === false), word).toBe(false);
    }
  });

  it("leaves out of a word of three letters a form whose prefix ends in a bare מ, not one in מה (decision 36)", async () => {
    const search = await searcher("lease.txt", LEASE);
    const sefer = await search({ query: "ספר", whole_word: true });
    expect(sefer.total_matching_lines).toBe(1);
    expect(linesOf(sefer)).toEqual([44]);
    expect(sefer.exact_form_lines).toBe(1);
    expect(sefer.lines_with_all_forms).toBe(2);
    expect(formsOf(sefer).filter((form) => /^ו?מספר$/.test(form.form))).toEqual([{ form: "מספר", lines: [18], counted: false }, { form: "ומספר", lines: [18], counted: false }]);
    expect((await search({ query: "ספר", whole_word: true, include_prefixed: true })).total_matching_lines).toBe(2);
    // מה is written out ("from the"), and counts; so do the other prefixes of a word of three letters.
    const home = await searcher("home.txt", "יצא מהבית בבוקר\nהגיע מבית הספר\nחזר לבית\nבית חדש\n");
    const bayit = await home({ query: "בית", whole_word: true });
    expect(linesOf(bayit)).toEqual([1, 3, 4]);
    expect(formsOf(bayit).find((form) => form.form === "מבית")).toEqual({ form: "מבית", lines: [2], counted: false });
    // A word of four letters keeps every form (מחלקה is listed, and counts).
    const department = await (await searcher("d.txt", "חלקה ראשונה\nמחלקה שנייה\n"))({ query: "חלקה", whole_word: true });
    expect(department.total_matching_lines).toBe(2);
  });

  it("is not fooled by letters that are no prefix: המושכר holds no שכר, המכתב no כתב", async () => {
    const search = await searcher("lease.txt", LEASE);
    expect(linesOf(await search({ query: "שכר", whole_word: true }))).toEqual([27]);
    expect(linesOf(await search({ query: "כתב", whole_word: true }))).toEqual([22, 33, 47]);
    // Rare stacks of כ and מב/מל are left out of the grammar (G1): כבחוזה is no form of חוזה.
    const stacks = await searcher("s.txt", "כבחוזה\nמבחוזה\nמשהחוזה נחתם\nשכשהחוזה יסתיים\nושלכשהחוזה\n");
    expect(linesOf(await stacks({ query: "חוזה", whole_word: true }))).toEqual([3, 4, 5]);
  });

  it("reads a quote after the prefix (ה\"חוזה, ב״חוזה, ה“חוזה”) and the doubled waw (הוועד)", async () => {
    const text = [`ה"חוזה בתוקף`, `ב${GERSHAYIM}חוזה זה`, `ה${LEFT_QUOTE}חוזה${RIGHT_QUOTE} נחתם`, `"חוזה" בלבד`, `השכירות"חוזה`].join("\n");
    const quoted = await (await searcher("q.txt", text))({ query: "חוזה", whole_word: true });
    expect(linesOf(quoted)).toEqual([1, 2, 3, 4, 5]);
    expect(formNames(quoted)).toEqual(expect.arrayContaining([`ה"חוזה`, `ב${GERSHAYIM}חוזה`, `ה${LEFT_QUOTE}חוזה`, "חוזה"]));
    // A bare word in quotes is the word as asked for; after a word that is no prefix, too, as before.
    expect(quoted.exact_form_lines).toBe(2);
    // A word of two letters in quotes after a prefix is a prefixed form: listed, not counted.
    const short = await (await searcher("s.txt", `ה"עד נכנס\nעד מחר\n`))({ query: "עד", whole_word: true });
    expect(linesOf(short)).toEqual([2]);
    expect(formsOf(short).find((form) => form.form === `ה"עד`)?.counted).toBe(false);
    // ועד after a prefix is written with two waws.
    const committee = await (await searcher("v.txt", "הוועד התכנס\nלוועד יש תקציב\nועד הבית\nהוועדה המקומית\n"))({ query: "ועד", whole_word: true });
    expect(linesOf(committee)).toEqual([1, 2, 3]);
    expect(formNames(committee)).toEqual(expect.arrayContaining(["הוועד", "לוועד", "ועד"]));
  });

  it("reads prefix letters with points, and an acronym's prefixed forms count", async () => {
    const pointed = await (await searcher("p.txt", "בְּחוזה זה\nחוזה\n"))({ query: "חוזה", whole_word: true });
    expect(linesOf(pointed)).toEqual([1, 2]);
    const shekel = await (await searcher("n.txt", `סך 500 ש"ח\nשולם בש"ח\nוהש"ח\n`))({ query: `ש"ח`, whole_word: true });
    expect(linesOf(shekel)).toEqual([1, 2, 3]);
    expect(formsOf(shekel).some((form) => form.counted === false)).toBe(false);
  });

  it("finds the bare word alone with allow_prefixes: false, as before 0.99.15, with no forms", async () => {
    const search = await searcher("lease.txt", LEASE);
    const bare = await search({ query: "חוזה", whole_word: true, allow_prefixes: false });
    expect(linesOf(bare)).toEqual([47, 48]);
    expect(bare.forms).toBeUndefined();
    expect(bare.exact_form_lines).toBeUndefined();
    expect((await search({ query: "עד", whole_word: true, allow_prefixes: false })).total_matching_lines).toBe(4);
  });

  it("leaves regex \\b, keyword search and Latin whole words as they were", async () => {
    const search = await searcher("lease.txt", LEASE);
    const regex = async (query: string) => linesOf(await search({ query, mode: "regex" }));
    expect(await regex(String.raw`\bחוזה\b`)).toEqual([47, 48]);
    expect(await regex(String.raw`\bעד\b`)).toEqual([3, 16, 35, 43]);
    expect(await regex(String.raw`\bים\b`)).toEqual([]);
    expect(await regex(String.raw`\b(?:ו|ה|ב|ל|מ|ש|כ)+חוזה\b`)).toEqual([2, 3, 4, 5, 6, 7, 8, 10, 13, 20, 36, 37, 38, 39, 44, 51, 52, 53]);
    expect((await search({ query: String.raw`\bחוזה\b`, mode: "regex" })).forms).toBeUndefined();
    const keywords = await search({ query: "חוזה", mode: "keywords", max_results: 10 });
    expect((keywords.passages as Array<{ lines: string }>).map((passage) => passage.lines)).toEqual(["29-54", "1-28"]);
    const english = await (await searcher("e.txt", "The contract was signed.\nTwo contracts.\nsubcontract\ncontract-based\nContract_42\n"))({ query: "contract", whole_word: true });
    expect(linesOf(english)).toEqual([1, 4]);
    expect(english.forms).toBeUndefined();
  });

  it("gives a plain exact search of a Hebrew word the words it counted, with its count as it was", async () => {
    const search = await searcher("lease.txt", LEASE);
    const plain = await search({ query: "חוזה" });
    // Plain exact counts the word inside longer words too, as before: 21 lines, חוזהו among them.
    expect(plain.total_matching_lines).toBe(21);
    expect(formNames(plain)).toEqual(expect.arrayContaining(["החוזה", "לחוזה", "חוזהו", "חוזה"]));
    expect(formsOf(plain).reduce((sum, form) => sum + (form.line_count ?? form.lines.length), 0)).toBe(21);
    expect(plain.exact_form_lines).toBeUndefined();
    // No form with a prefix was counted: no forms.
    const suffixOnly = await (await searcher("k.txt", "קנס של 100\nקנסות נוספים\n"))({ query: "קנס" });
    expect(suffixOnly.total_matching_lines).toBe(2);
    expect(suffixOnly.forms).toBeUndefined();
    // group_by shows what was counted by group already: no forms there.
    expect((await search({ query: "חוזה", group_by: "shape" })).forms).toBeUndefined();
  });

  it("caps the forms listed and the lines of each, and counts within from_line and to_line", async () => {
    const prefixes = ["ה", "ב", "ל", "כ", "מה", "ו", "וה", "וב", "ול", "וכ", "ש", "שה", "שב", "של", "כש", "כשה", "לכש", "מש", "וש", "ושה", "ושב", "ושל", "וכש"];
    const lines = [...prefixes.map((prefix) => `${prefix}חוזה`), ...Array.from({ length: 15 }, () => "החוזה")];
    const many = await (await searcher("m.txt", lines.join("\n")))({ query: "חוזה", whole_word: true });
    expect(many.total_matching_lines).toBe(lines.length);
    expect(formsOf(many)).toHaveLength(20);
    expect(many.forms_not_listed).toBe(prefixes.length - 20);
    const article = formsOf(many).find((form) => form.form === "החוזה")!;
    expect(article.lines).toHaveLength(10);
    expect(article.line_count).toBe(16);
    const ranged = await (await searcher("lease.txt", LEASE))({ query: "עד", whole_word: true, from_line: 10, to_line: 20 });
    expect(ranged.total_matching_lines).toBe(1);
    expect(ranged.lines_with_all_forms).toBe(3);
    expect(formsOf(ranged).flatMap((form) => form.lines).every((line) => line >= 10 && line <= 20)).toBe(true);
  });

  it("keeps the forms out of the step, which says counts only (principle 9)", async () => {
    const search = await searcher("lease.txt", LEASE);
    const result = await search({ query: "עד", whole_word: true });
    const without = { ...result };
    for (const key of ["forms", "exact_form_lines", "lines_with_all_forms", "forms_note"]) delete without[key];
    expect(toolResultSummary("Search", result)).toBe(toolResultSummary("Search", without));
    expect(toolResultSummary("Search", result)).not.toMatch(/ועד|בעד/);
  });

  it("knows the length rules of a needle", () => {
    expect(HebrewNeedle.of("עד")?.counts("ו")).toBe(false);
    expect(HebrewNeedle.of("עד", true)?.counts("ו")).toBe(true);
    expect(HebrewNeedle.of("ספר")?.counts("ומ")).toBe(false);
    expect(HebrewNeedle.of("ספר")?.counts("מה")).toBe(true);
    expect(HebrewNeedle.of("ספר")?.counts("ה")).toBe(true);
    expect(HebrewNeedle.of("חוזה")?.counts("מ")).toBe(true);
    expect(HebrewNeedle.of("contract")).toBeUndefined();
    expect(HebrewNeedle.of("חוזה\nחדש")).toBeUndefined();
  });
});

// The written forms of 12,500, one a line.
const NUMBERS = [
  "Rent is 12,500 a month.", // 1
  "Invoice PAY-12500 was paid.", // 2
  "Deposit ₪12,500.00 received.", // 3
  "Total 12500 due.", // 4
  "Account 412500 closed.", // 5
  "Phone 03-1250012.", // 6
  "Late fee 12,500.50 charged.", // 7
  `שכר דירה 12,500 ש"ח לחודש.`, // 8
  `סכום: ${new Intl.NumberFormat("he-IL", { style: "currency", currency: "ILS" }).format(12500)}`, // 9: RLM, NBSP
  "Budget 12,500,000 approved.", // 10
  "שולם ב12,500 במזומן.", // 11
  "Ambiguous 12.500 here.", // 12
  "German 12.500,00 €", // 13
  `Credits ${LRM}-12,500 ₪ and 12,500- and (12,500)`, // 14
  `French 12${NARROW_NBSP}500 and Swiss 12'500`, // 15
  "Date 1.5.2026 and nothing else", // 16
].join("\n");

describe("a number in its written forms (TOOLS-12)", () => {
  it("matches the value only under whole_word: 12,500 no longer matches 12,500,000 or 12,500.50", async () => {
    for (const { files, meta, how } of await bothWays("n.txt", NUMBERS)) {
      const result = await files.tools([meta]).execute("search_document", { document_id: meta.id, query: "12,500", mode: "exact", whole_word: true, max_results: 50 });
      expect(linesOf(result), how).toEqual([1, 2, 3, 4, 8, 9, 11, 13, 14, 15]);
      expect(formNames(result), how).toEqual(expect.arrayContaining(["12,500", "12500", "₪12,500.00", `12,500 ש"ח`, "12,500.00 ₪", "ב12,500", "12.500,00 €", "-12,500 ₪", "12 500"]));
      // A hyphen after a word is no minus sign.
      expect(formNames(result), how).not.toContain("-12500");
    }
  });

  it("keeps the substring hits of plain exact, and adds the value's forms, with a complete count", async () => {
    const search = await searcher("n.txt", NUMBERS);
    const plain = await search({ query: "12500", max_results: 50 });
    expect(linesOf(plain)).toEqual([1, 2, 3, 4, 5, 6, 8, 9, 11, 13, 14, 15]);
    // The substring hits count, but are no forms of the value (review fixes, 0.99.15): 412500 is not 12,500.
    expect(formNames(plain)).toEqual(expect.arrayContaining(["12,500"]));
    expect(formNames(plain)).not.toEqual(expect.arrayContaining(["412500"]));
    expect(formNames(plain)).not.toEqual(expect.arrayContaining(["1250012"]));
    expect(plain.note).toBeUndefined();
    // "₪12,500.00" finds the he-IL form, with its direction marks and no-break space.
    expect(linesOf(await search({ query: "₪12,500.00", whole_word: true, max_results: 50 }))).toContain(9);
    expect(linesOf(await search({ query: `${RLM}12,500.00${NBSP}${RLM}₪`, whole_word: true, max_results: 50 }))).toEqual([1, 2, 3, 4, 8, 9, 11, 13, 14, 15]);
  });

  it("reads an ambiguous 12.500 as parseNumber does (12.5), and a date part by part", async () => {
    const search = await searcher("n.txt", NUMBERS);
    const half = await search({ query: "12.5", whole_word: true });
    expect(linesOf(half)).toEqual([12]);
    expect(formNames(half)).toEqual(["12.500"]);
    expect(linesOf(await search({ query: "2026", whole_word: true }))).toEqual([16]);
  });

  it("reads a CSV file cell by cell: 12 and 500 in two cells are not 12,500", async () => {
    const csv = "Invoice,Qty,Unit,Status\nINV-1,12,500,paid\nINV-2,1,\"12,500\",open\nINV-3,2,12500,paid\n";
    for (const { files, meta, how } of await bothWays("inv.csv", csv)) {
      const search = (args: Record<string, unknown>) => files.tools([meta]).execute("search_document", { document_id: meta.id, mode: "exact", ...args });
      expect(linesOf(await search({ query: "12,500", whole_word: true })), how).toEqual([3, 4]);
      expect(linesOf(await search({ query: "12500" })), how).toEqual([3, 4]);
      // Plain exact keeps its substring hits: the text "12,500" is on line 2.
      expect(linesOf(await search({ query: "12,500" })), how).toEqual([2, 3, 4]);
    }
    const semicolons = await (await searcher("s.csv", "a;b;c\n1;12;500\n2;12500;x\n"))({ query: "12500", whole_word: true });
    expect(linesOf(semicolons)).toEqual([3]);
  });

  it("reports forms only when the number was found written another way", async () => {
    const orders = ["Order,Region,Status,Amount", ...Array.from({ length: 30 }, (_, index) => `${41860 + index},South,paid,${(index * 7.3).toFixed(2)}`)].join("\n");
    const result = await (await searcher("orders.csv", orders))({ query: "41877" });
    expect(result.total_matching_lines).toBe(1);
    expect(result.forms).toBeUndefined();
    expect(Object.keys(result)).toEqual(["document", "mode", "total_matching_lines", "table_headers", "matches"]);
  });

  it("finds the raw number a workbook holds (12500) for 12,500, and an identifier with a leading zero as text only", async () => {
    // A workbook's cells are raw numbers (decision 9), text-stored numbers as they were typed.
    const sheet = ["## Sheet 1: Rent", "Columns: A, B", "Row 1: | Month | Amount |", "Row 2: | Jan | 12500 |", "Row 3: | Feb | 12500.00 |", "Row 4: | Mar | 012500 |"].join("\n");
    const search = await searcher("rent.txt", sheet);
    expect(linesOf(await search({ query: "12,500", whole_word: true }))).toEqual([4, 5]);
    expect(linesOf(await search({ query: "12,500" }))).toEqual([4, 5]);
    // Plain exact keeps its substring hit of the identifier, as before.
    expect(linesOf(await search({ query: "12500" }))).toEqual([4, 5, 6]);
    expect(linesOf(await search({ query: "012500", whole_word: true }))).toEqual([6]);
  });

  it("leaves a needle that is not a number as it was", () => {
    expect(NumberNeedle.of("PAY-5031")).toBeUndefined();
    expect(NumberNeedle.of("1234,")).toBeUndefined();
    expect(NumberNeedle.of("03-1250012")).toBeUndefined();
    expect(NumberNeedle.of("12%")).toBeUndefined();
    expect(NumberNeedle.of("012500")).toBeUndefined();
    expect(NumberNeedle.of("0.5")?.anchor).toBe("5");
    expect(NumberNeedle.of("0")).toBeUndefined();
    expect(NumberNeedle.of("12,500")?.anchor).toBe("500");
    expect(NumberNeedle.of("0.25")?.anchor).toBe("25");
    expect(NumberNeedle.of("-₪ 7")?.anchor).toBe("7");
  });

  it("states its cost: each line with the anchor is read once, so a plain exact count stays whole without a time limit", () => {
    // 60,000 lines that each hold the anchor 500 several times, only some the number 12,500.
    const lines = Array.from({ length: 60_000 }, (_, index) => (index % 3 === 0 ? "500 1500 2500 12,500 paid" : "500 1500 2500 open"));
    const document = doc(lines.join("\n"));
    const result = grep(document, "12500", { maxResults: 5, contextLines: 0 });
    expect(result.stoppedEarly).toBe(false);
    expect(result.totalMatchingLines).toBe(20_000);
    // Whole word has the time limit of a whole-word search, and finds the same lines here.
    expect(grep(document, "12500", { maxResults: 5, contextLines: 0, wholeWord: true }).totalMatchingLines).toBe(20_000);
  });
});
