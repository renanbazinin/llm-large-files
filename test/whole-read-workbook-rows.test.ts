// Review round 1 of 0.99.16 (F27): the whole-read converter (u4) writes a workbook part's place as
// Hebrew row words ("שורות 44–88 בגיליון מכירות"); the next stage (a merge reply, the answer) must not
// read those row words again as file lines and turn them into "L44–88", which are lines of the file,
// not rows of the sheet.
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore, type GenerateText, type ToolOptions } from "../src/index.js";
import { ALL_UNITS_ON, UNITS } from "../src/units.js";
import { convertNoteCitations, type NoteScope } from "../src/note-citations.js";

const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const letter = (index: number) => String.fromCharCode(65 + index);
const cell = (value: string | number, ref: string) => (typeof value === "number" ? `<c r="${ref}"><v>${value}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`);
async function workbook(sheets: Array<{ name: string; rows: Array<Array<string | number>> }>): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`);
  zip.file("_rels/.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file("xl/workbook.xml", `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${R}"><sheets>${sheets.map((sheet, index) => `<sheet name="${sheet.name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("")}</sheets></workbook>`);
  zip.file("xl/_rels/workbook.xml.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, index) => `<Relationship Id="rId${index + 1}" Type="${R}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("")}</Relationships>`);
  sheets.forEach((sheet, index) => {
    zip.file(`xl/worksheets/sheet${index + 1}.xml`, `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheet.rows.map((row, r) => `<row r="${r + 1}">${row.map((value, c) => cell(value, `${letter(c)}${r + 1}`)).join("")}</row>`).join("")}</sheetData></worksheet>`);
  });
  return zip.generateAsync({ type: "uint8array" });
}

type Sent = { system: string; prompt: string };

describe("F27: the converter's own Hebrew row words, read again as file lines", () => {
  it("a whole read of a Hebrew workbook keeps the sheet's row words in the merge and the answer", async () => {
    const rows: Array<Array<string | number>> = [["לקוח", "סכום"], ...Array.from({ length: 400 }, (_, index) => [`לקוח מספר ${index + 1} בעיר תל אביב`, (index + 1) * 10])];
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10, mapChunkTokens: 1_500 } });
    const meta = await files.ingest({ name: "sales.xlsx", bytes: await workbook([{ name: "מכירות", rows }]) });
    const sent: Sent[] = [];
    const partOf = (prompt: string) => {
      const match = /^Document: sales\.xlsx, lines (\d+)-(\d+)/m.exec(prompt);
      return match ? { from: Number(match[1]), to: Number(match[2]) } : undefined;
    };
    const notesIn = (prompt: string) => /<notes>\n([\s\S]*?)\n<\/notes>/.exec(prompt)?.[1] ?? "";
    const generate: GenerateText = async ({ system, prompt }) => {
      sent.push({ system, prompt });
      const part = partOf(prompt);
      // A part's notes cite the whole part in Hebrew line words, as a model does.
      if (part) return `לקוחות גדולים (שורות ${part.from}–${part.to}).`;
      // A merge, and the answer, copy the notes they were sent: place words included.
      return notesIn(prompt).split("\n").filter((line) => !line.startsWith("###")).join("\n");
    };
    const tools = files.tools([meta], { generate, retry: { retries: 0 }, [UNITS]: ALL_UNITS_ON } as ToolOptions);
    const result = await tools.execute("analyze_whole_document", { document_id: meta.id, task: "מי הלקוחות הגדולים?" });
    const parts = sent.filter((one) => partOf(one.prompt)).length;
    const final = sent.find((one) => one.system.startsWith("You write a complete answer"))!;
    expect(parts).toBeGreaterThanOrEqual(3);
    // The part notes were turned into the sheet's row words.
    expect(notesIn(final.prompt)).toContain("(שורות 51–99 בגיליון מכירות)");
    // Rows of the sheet are not lines of the file: no row words may become an L citation.
    expect(String(result.answer)).not.toMatch(/L\d+(?:–\d+)? בגיליון/u);
    expect(String(result.answer)).toContain("(שורות 51–99 בגיליון מכירות)");
  });
});

describe("F27 (unit): converting the converter's own output again changes nothing", () => {
  it("a part's Hebrew row words, converted again against the union scope, stay row words", async () => {
    // Two parts of a workbook: file lines 53-101 are rows 51-99 of sheet מכירות.
    const scope: NoteScope = {
      parts: [{ from: 1, to: 52 }, { from: 53, to: 101 }],
      failed: [],
      lineCount: 403,
      words: (from, to) => (from === 53 && to === 101 ? "שורות 51–99 בגיליון מכירות" : "שורות 1–50 בגיליון מכירות"),
    };
    const once = await convertNoteCitations("לקוחות גדולים (שורות 53–101).", { ...scope, parts: [{ from: 53, to: 101 }] });
    expect(once.text).toBe("לקוחות גדולים (שורות 51–99 בגיליון מכירות).");
    const twice = await convertNoteCitations(once.text, scope);
    expect(twice.text).toBe(once.text);
    // Also with the scope saying the file's rows are a sheet's (as a whole read of a workbook does).
    expect((await convertNoteCitations(once.text, { ...scope, sheetRows: true })).text).toBe(once.text);
  });
});
