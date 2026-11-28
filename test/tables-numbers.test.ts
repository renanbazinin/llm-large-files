// 0.99.15's numbers area (decisions 9, 33 and 38): number forms with direction marks and other
// minus signs (TOOLS-8), exact sums (LP-6), Excel's formats on the Columns line and in the cell
// (TXT-2), shared formulas and cached zeros (TXT-10), numbers stored as text, durations and percent
// cells. The workbooks are built here, as small as each case needs.
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { createLargeFiles, MemoryDocumentStore, type DocumentMeta } from "llm-large-files";
import { aggregateTable } from "../src/aggregate.js";
import { extractText } from "../src/extract.js";
import { columnsLineWithFormats, numberFormatOf, renderFormat, formattedCell, tallyFormat, type ColumnFormats } from "../src/number-formats.js";
import { SearchableDocument } from "../src/search.js";
import { comparesAsText, decimalsOf, MetricNumbers, NumberSum, numbersResultFields, parseNumber, readNumber, valueKey } from "../src/table-numbers.js";
import { toolResultSummary } from "../src/tools.js";
import type { DocumentFormat } from "../src/types.js";
import { excelDate, shiftFormula } from "../src/xlsx.js";

const LRM = "‎";
const RLM = "‏";
const ALM = "؜";
const doc = (format: DocumentFormat, text: string, meta: Partial<DocumentMeta> = {}) => new SearchableDocument({ meta: { id: "doc_a", name: `t.${format}`, format, ...meta } as never, text });
const csv = (lines: string[]) => doc("csv", `${lines.join("\n")}\n`);

const S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/** A workbook of one sheet "Data" with this sheet XML, these number formats (styles from 1) and these workbook properties. */
async function book(sheetData: string, options: { formats?: Array<number | string>; calcPr?: string; strings?: string[] } = {}): Promise<Uint8Array> {
  const zip = new JSZip();
  const formats = options.formats ?? [];
  const custom = formats.flatMap((format, index) => (typeof format === "string" ? [`<numFmt numFmtId="${164 + index}" formatCode="${format.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"/>`] : []));
  const xfs = formats.map((format, index) => `<xf numFmtId="${typeof format === "string" ? 164 + index : format}"/>`);
  zip.file("xl/workbook.xml", `<workbook ${S}><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets>${options.calcPr ?? ""}</workbook>`);
  zip.file("xl/_rels/workbook.xml.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);
  zip.file("xl/worksheets/sheet1.xml", `<worksheet ${S}><sheetData>${sheetData}</sheetData></worksheet>`);
  if (formats.length) zip.file("xl/styles.xml", `<styleSheet ${S}><numFmts>${custom.join("")}</numFmts><cellXfs><xf numFmtId="0"/>${xfs.join("")}</cellXfs></styleSheet>`);
  if (options.strings) zip.file("xl/sharedStrings.xml", `<sst ${S}>${options.strings.map((text) => `<si><t>${text}</t></si>`).join("")}</sst>`);
  return zip.generateAsync({ type: "uint8array" });
}
const text = (value: string, ref: string) => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
const num = (value: number | string, ref: string, style = 0) => `<c r="${ref}"${style ? ` s="${style}"` : ""}><v>${value}</v></c>`;
const xlsxText = async (bytes: Uint8Array) => extractText(bytes, { name: "w.xlsx", mimeType: "", format: "xlsx" });

describe("parseNumber (TOOLS-8)", () => {
  it("ignores direction marks anywhere, as ICU does", () => {
    expect(parseNumber(`${LRM}-100`)).toBe(-100);
    expect(parseNumber(`${RLM}-100${RLM}`)).toBe(-100);
    expect(parseNumber(`-100${LRM}`)).toBe(-100);
    expect(parseNumber(`${ALM}-100`)).toBe(-100);
    expect(parseNumber(`${RLM}300${RLM}`)).toBe(300);
    expect(parseNumber("‫-50‬")).toBe(-50);
    expect(parseNumber("⁦-70⁩")).toBe(-70);
    expect(parseNumber(`1,2${LRM}34.5`)).toBe(1234.5);
  });

  it("reads every Hebrew and Swedish form Node's Intl writes, currency included", () => {
    const cases: Array<[string, Intl.NumberFormatOptions, number]> = [
      ["he-IL", {}, -1234.5],
      ["he-IL", {}, 1234.5],
      ["he-IL", { style: "currency", currency: "ILS" }, -1234.5],
      ["he-IL", { style: "currency", currency: "ILS" }, 1234.5],
      ["he-IL", { style: "currency", currency: "USD" }, -99.99],
      ["sv-SE", {}, -1234.5],
      ["ar", { useGrouping: false }, -1234.5],
      ["en-US", { style: "currency", currency: "USD", currencySign: "accounting" }, -1234.5],
    ];
    for (const [locale, options, value] of cases) {
      const written = new Intl.NumberFormat(locale, { ...options, numberingSystem: "latn" }).format(value);
      expect(parseNumber(written), `${locale} ${JSON.stringify(written)}`).toBe(value);
    }
    // The shape itself, as ICU 78 writes a Hebrew credit: RLM LRM -1,234.50 NBSP RLM ₪.
    expect(readNumber(`${RLM}${LRM}-1,234.50 ${RLM}₪`)).toEqual({ value: -1234.5, decimals: 2, currency: "₪" });
  });

  it("reads CLDR's lenient minus signs, and not the em dash", () => {
    for (const minus of ["−", "‐", "‑", "‒", "–", "﹣", "－", "⁻", "₋", "➖"]) expect(parseNumber(`${minus}200`), minus.codePointAt(0)!.toString(16)).toBe(-200);
    // CLDR has no em dash; a table writes "—" for nothing (decision 38).
    expect(parseNumber("—100")).toBeUndefined();
    expect(parseNumber("—")).toBeUndefined();
  });

  it("reads a minus after the number, after its currency sign is taken off, once", () => {
    expect(parseNumber("1,234.50-")).toBe(-1234.5);
    expect(parseNumber("100-")).toBe(-100);
    expect(parseNumber("1,234.50- ₪")).toBe(-1234.5);
    expect(parseNumber("₪1,234.50-")).toBe(-1234.5);
    // A minus after the currency sign after the number, as some exports write it (review fixes, 0.99.15).
    expect(parseNumber("1,234.50 ₪-")).toBe(-1234.5);
    expect(parseNumber("1,234.50 ₪--")).toBeUndefined();
    // Brackets and a minus say the same thing: never +100.
    expect(parseNumber("(100-)")).toBe(-100);
    expect(parseNumber("-100-")).toBeUndefined();
    expect(parseNumber("--100")).toBeUndefined();
  });

  it("keeps what is not a number undefined", () => {
    for (const value of ["052-1234567", "2026-03-14", "-", "5-3", "052 123 4567", "5–3", "2026–03–14", "a-", "1-2-"]) expect(parseNumber(value), value).toBeUndefined();
    expect(parseNumber("(1,234.50)")).toBe(-1234.5);
    expect(parseNumber("₪1,200.50")).toBe(1200.5);
    expect(parseNumber("12.5%")).toBe(12.5);
    expect(parseNumber("1 234")).toBe(1234);
  });

  it("gives the decimals as written and the currency", () => {
    expect(readNumber("1.234,50")).toEqual({ value: 1234.5, decimals: 2 });
    expect(readNumber("12,5")).toEqual({ value: 12.5, decimals: 1 });
    expect(readNumber("1.5e3")).toEqual({ value: 1500, decimals: 0 });
    expect(readNumber("1.2e-5")).toEqual({ value: 0.000012, decimals: 6 });
    expect(readNumber("12.5%")).toEqual({ value: 12.5, decimals: 1 });
    expect(readNumber('1,200.50 ש"ח')).toEqual({ value: 1200.5, decimals: 2, currency: "₪" });
    expect(readNumber("USD 12")).toEqual({ value: 12, decimals: 0, currency: "$" });
    expect(decimalsOf("n/a")).toBeUndefined();
  });

  it("reads the Hebrew words for a shekel, before or after the number, as ₪ (verification fixes, 0.99.15)", () => {
    for (const written of ["1,200 שקל", "שקל 1,200", "1,200 שקלים", "שקלים 1,200", "1,200 ש\"ח", "ש״ח 1,200", "‏1,200 שקלים‏", "-1,200 שקל"]) {
      expect(readNumber(written), written).toEqual({ value: written.startsWith("-") ? -1200 : 1200, decimals: 0, currency: "₪" });
    }
    expect(readNumber("1,200 שקלי")).toBeUndefined();
  });

  it("groups and compares values without their direction marks", () => {
    expect(valueKey(`${RLM}שולם`)).toBe(valueKey("שולם"));
    expect(valueKey(`שולם${LRM}`)).toBe(valueKey("שולם"));
    // = and != compare as text only when a side starts with a zero before a digit.
    expect(comparesAsText("012345678", "12345678")).toBe(true);
    expect(comparesAsText("12345678", "000123")).toBe(true);
    expect(comparesAsText(`${LRM}-012`, "12")).toBe(true);
    expect(comparesAsText("0.5", "0.50")).toBe(false);
    expect(comparesAsText("0", "0")).toBe(false);
  });
});

describe("aggregate_table on number forms (TOOLS-8)", () => {
  it("sums a ledger of credits written with marks, U+2212 and a trailing minus", async () => {
    const ledger = csv(["תאריך,תיאור,סכום", `2026-01-01,זיכוי,${LRM}-100`, "2026-01-02,זיכוי,−200", '2026-01-03,זיכוי,"1,234.50-"', "2026-01-04,חיוב,500", `2026-01-05,חיוב,${RLM}300${RLM}`]);
    const result = await aggregateTable(ledger, { metrics: ["sum:סכום"] });
    expect(result.groups[0]!.values["sum:סכום"]).toBe(-734.5);
    expect(result.notNumbers).toEqual({});
    expect((await aggregateTable(ledger, { metrics: ["count"], filters: [{ column: "סכום", op: "<", value: "0" }] })).rowsMatched).toBe(3);
  });

  it("sums RTL negative currencies as Intl writes them, and reports a sum that mixes currencies", async () => {
    const he = (value: number, currency: string) => new Intl.NumberFormat("he-IL", { style: "currency", currency }).format(value);
    const table = csv(["פריט,סכום", `א,"${he(-1234.5, "ILS")}"`, `ב,"${he(500, "ILS")}"`, `ג,"${he(-100, "USD")}"`]);
    const result = await aggregateTable(table, { metrics: ["sum:סכום"] });
    expect(result.groups[0]!.values["sum:סכום"]).toBe(-834.5);
    const fields = numbersResultFields(result.numbers);
    expect(fields.currencies).toEqual({ "₪": 2, $: 1 });
    expect(fields.currencies_note).toMatch(/^sum:סכום added amounts in more than one currency/);
    // One currency: nothing said.
    const one = await aggregateTable(csv(["a,b", "x,₪1", "y,2 ₪"]), { metrics: ["sum:b"] });
    expect(numbersResultFields(one.numbers).currencies).toBeUndefined();
    // Under a filter that keeps one currency's rows, it is exact per row.
    const kept = await aggregateTable(table, { metrics: ["sum:סכום"], filters: [{ column: "פריט", op: "!=", value: "ג" }] });
    expect(numbersResultFields(kept.numbers).currencies).toBeUndefined();
  });

  it("groups and filters a status with direction marks as one value", async () => {
    const status = csv(["סטטוס,סכום", "שולם,100", `${RLM}שולם,200`, `שולם${LRM},300`, "פתוח,50"]);
    const grouped = await aggregateTable(status, { metrics: ["sum:סכום"], groupBy: ["סטטוס"] });
    expect(Object.fromEntries(grouped.groups.map((group) => [group.key["סטטוס"], group.values["sum:סכום"]]))).toEqual({ שולם: 600, פתוח: 50 });
    expect((await aggregateTable(status, { metrics: ["count"], filters: [{ column: "סטטוס", op: "=", value: "שולם" }] })).rowsMatched).toBe(3);
  });

  it("compares identifiers with a leading zero as text for = and !=", async () => {
    const ids = csv(["ת.ז.,שם", "012345678,דנה", "12345678,אבי", "000123,רון", "123,גל"]);
    const matched = async (op: "=" | "!=", value: string) => (await aggregateTable(ids, { metrics: ["count"], filters: [{ column: "ת.ז.", op, value }] })).rowsMatched;
    expect(await matched("=", "12345678")).toBe(1);
    expect(await matched("=", "012345678")).toBe(1);
    expect(await matched("=", "123")).toBe(1);
    expect(await matched("!=", "012345678")).toBe(3);
    // A number with a zero before its point is a number: 0.5 = 0.50.
    expect((await aggregateTable(csv(["a", "0.5", "0.50", "1"]), { metrics: ["count"], filters: [{ column: "a", op: "=", value: "0.5" }] })).rowsMatched).toBe(2);
  });

  it("gives samples of the cells that are not numbers, and the cells a filter could not compare", async () => {
    const table = csv(["פריט,כמות", "א,10", "ב,n/a", "ג,20", "ד,—", "ה,5"]);
    const summed = await aggregateTable(table, { metrics: ["sum:כמות"] });
    expect([summed.groups[0]!.values["sum:כמות"], summed.notNumbers]).toEqual([35, { "sum:כמות": 2 }]);
    expect(numbersResultFields(summed.numbers).values_not_numbers_samples).toEqual({ "sum:כמות": [{ line: 3, value: "n/a" }, { line: 5, value: "—" }] });
    const filtered = await aggregateTable(table, { metrics: ["count"], filters: [{ column: "כמות", op: ">", value: "8" }] });
    expect(filtered.rowsMatched).toBe(2);
    expect(numbersResultFields(filtered.numbers).values_not_compared).toEqual({ כמות: { count: 2, samples: [{ line: 3, value: "n/a" }, { line: 5, value: "—" }] } });
    // An empty cell is not a value left out.
    const empty = await aggregateTable(csv(["a,b", "x,", "y,3"]), { metrics: ["count"], filters: [{ column: "b", op: ">", value: "1" }] });
    expect(empty.numbers).toBeUndefined();
  });

  it("says which cells are times or formulas, and reads percent cells in percent points", async () => {
    const table = csv(["a,hours,share", "x,36:00,12.5%", "y,6:30,7.25%", "z,=E3*3,50%"]);
    const result = await aggregateTable(table, { metrics: ["sum:hours", "avg:share"] });
    expect(result.groups[0]!.values).toEqual({ "sum:hours": null, "avg:share": 23.25 });
    const fields = numbersResultFields(result.numbers);
    expect(fields.values_not_numbers_kinds).toBe('Of the cells that are not numbers, 1 is a formula the file holds no value of (written "=…"): Excel would calculate it, this tool cannot; 2 are times or elapsed times (36:00 is 36 hours), not added as numbers.');
    expect(fields.percent_note).toBe("Cells written with % were read in percent points (12.5% is 12.5): avg:share.");
  });

  it("keeps document text out of the step summary", () => {
    const result = { rows_matched: 3, numbers_stored_as_text: { "sum:a": { count: 1, samples: [{ line: 2, value: "secret 12" }] } }, values_not_numbers_samples: { "sum:a": [{ line: 3, value: "secret" }] } };
    expect(toolResultSummary("Aggregate t.csv", result)).toBe(" — 3 rows");
  });
});

describe("exact sums and averages (LP-6)", () => {
  it("sums 5,000 two-decimal amounts to the cent, and averages to 2 more decimals", async () => {
    const values = Array.from({ length: 5000 }, (_, index) => ((index * 37) % 1000) + 0.05 + (index % 7) * 0.1);
    const result = await aggregateTable(csv(["id,amount", ...values.map((value, index) => `${index},${value.toFixed(2)}`)]), { metrics: ["sum:amount", "avg:amount"] });
    expect(result.groups[0]!.values).toEqual({ "sum:amount": 2499249.5, "avg:amount": 499.8499 });
  });

  it("keeps avg(1, 2) at 1.5, and rounds the mean half away from zero", () => {
    const mean = (cells: string[]) => {
      const sum = new NumberSum();
      for (const cell of cells) sum.add(parseNumber(cell)!, cell);
      return [sum.sum(), sum.average()];
    };
    expect(mean(["1", "2"])).toEqual([3, 1.5]);
    expect(mean(["1", "2", "2"])).toEqual([5, 1.67]);
    expect(mean(["0.1", "0.2", "0.2"])).toEqual([0.5, 0.167]);
    expect(mean(["-1", "-2", "-2"])).toEqual([-5, -1.67]);
    expect(mean(["0.1", "0.2"])).toEqual([0.3, 0.15]);
    // The mean is capped at 15 significant digits.
    expect(mean(["123456789012.345", "1"])).toEqual([123456789013.345, 61728394506.6725]);
    // Mixed decimals: the sum keeps the most.
    expect(mean(["0.1", "0.2", "1000000.125", "465469.05", "80715.95"])[0]).toBe(1546185.425);
  });

  it("is exact on 300,000 random amounts up to 1e8, where a float sum is cents off", () => {
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const sum = new NumberSum();
    let cents = 0n;
    let naive = 0;
    for (let index = 0; index < 300_000; index++) {
      const units = Math.round(random() * 1e10) * (random() < 0.2 ? -1 : 1);
      const cell = (units / 100).toFixed(2);
      cents += BigInt(units);
      naive += Number(cell);
      sum.add(Number(cell), cell);
    }
    const exact = Number(`${cents < 0n ? "-" : ""}${(cents < 0n ? -cents : cents).toString().replace(/(\d{2})$/, ".$1")}`);
    expect(sum.sum()).toBe(exact);
    // What 0.99.14 gave, for the record: rounded to cents, a plain float sum is not exact here.
    expect(Number(naive.toFixed(2)) === exact && Number(naive.toPrecision(15)) === exact).toBe(false);
  });

  it("falls back to a compensated sum past 2^53 of the smallest unit, still rounded to the decimals", () => {
    const sum = new NumberSum();
    for (const cell of ["90071992547409.91", "0.01", "-90071992547409.91"]) sum.add(parseNumber(cell)!, cell);
    expect(sum.sum()).toBe(0.01);
  });
});

describe("Excel's number formats (TXT-2, decision 33)", () => {
  const render = (code: string, value: number) => renderFormat(numberFormatOf(164, code)!, value);

  it("renders a safe part of the format language", () => {
    expect(render('#,##0,,"M"', 25300000)).toBe("25M");
    expect(render("#,##0,,", 25300000)).toBe("25");
    expect(render("#,##0,,,", 2530000000)).toBe("3");
    expect(render("[$₪-40D] #,##0.00", 1200.5)).toBe("₪ 1,200.50");
    expect(render("#,##0.00 [$₪-40D]", -1200.5)).toBe("-1,200.50 ₪");
    expect(render("[$$-409]#,##0.00", 1200.5)).toBe("$1,200.50");
    // The BCP-47 tags newer Excel writes, and a calendar after a comma (verification fixes, 0.99.15).
    expect(render("[$₪-he-IL] #,##0.00", 1200.5)).toBe("₪ 1,200.50");
    expect(render("#,##0.00 [$₪-he-IL]", -1200.5)).toBe("-1,200.50 ₪");
    expect(render("[$$-en-US]#,##0.00", 1200.5)).toBe("$1,200.50");
    expect(render("[$€-de-DE] #,##0.00", 3)).toBe("€ 3.00");
    expect(render("[$₪-he-IL,8]#,##0.00", 3)).toBe("₪3.00");
    expect(render("[$-he-IL]#,##0.00", 1200.5)).toBe("1,200.50");
    expect(render("[$-zh-Hant-TW]#,##0", 12)).toBe("12");
    expect(render("#,##0.00;(#,##0.00)", -1234.5)).toBe("(1,234.50)");
    expect(render("#,##0;#,##0", -500)).toBe("500");
    expect(render("000000000", 1234)).toBe("000001234");
    expect(render("0##-#######", 521234567)).toBe("052-1234567");
    expect(render("0.00%", 0.125)).toBe("12.50%");
    expect(render("0.0", 1.25)).toBe("1.3");
    expect(render("0.00", 1.005)).toBe("1.01");
    expect(render("#.##", 0.5)).toBe(".5");
    expect(render('0 "kg"', 12)).toBe("12 kg");
    expect(render('_-* #,##0.00 [$₪-40D]_-;-* #,##0.00 [$₪-40D]_-;_-* "-"?? [$₪-40D]_-', 0)?.replace(/\s+/g, " ")).toBe("- ₪");
    expect(render(";;;", 5)).toBe("");
  });

  it("refuses what it cannot render faithfully", () => {
    for (const code of ['[>=1000000]0.0,,"M";0', "# ?/?", "0.00E+00", "@", "[h]:mm", "0.0 [Blue2"]) {
      const format = numberFormatOf(164, code);
      expect(format === undefined || renderFormat(format, 1234.5) === undefined, code).toBe(true);
    }
    expect(numberFormatOf(164, '[>=1000000]0.0,,"M";0')?.shown).toBe(true);
  });

  it("names only the formats that change what a person sees", () => {
    const shown = (code: string, id = 164) => numberFormatOf(id, id >= 164 ? code : undefined)?.shown;
    for (const code of ["0", "0.00", "#,##0", "#,##0.00", "#,##0.00;(#,##0.00)", "#,##0;[Red]-#,##0", "General", "#,##0.00_);[Red]\\(#,##0.00\\)"]) expect(shown(code), code).toBe(false);
    for (const code of ['#,##0,,"M"', "[$₪-40D] #,##0.00", "000000000", "0.0%", "#,##0;#,##0", ";;;", '0 "kg"', "0.00E+00"]) expect(shown(code), code).toBe(true);
    // The built-in table: 37-40 and 41, 43 are plain; 5-8, 42 and 44 are a currency of the reader's settings.
    for (const id of [1, 2, 3, 4, 37, 38, 39, 40, 41, 43]) expect(shown("", id), String(id)).toBe(false);
    for (const id of [5, 6, 7, 8, 42, 44, 9, 10, 11]) expect(shown("", id), String(id)).toBe(true);
    expect(numberFormatOf(39, undefined)?.code).toBe("#,##0.00;(#,##0.00)");
  });

  it("writes an identifier as shown and a currency sign with the raw number", () => {
    const cell = (code: string, value: number) => formattedCell(numberFormatOf(164, code), value, String(value));
    expect(cell("000000000", 12345678)).toBe("012345678");
    expect(cell("0##-#######", 521234567)).toBe("052-1234567");
    expect(cell("000000000", 12.5)).toBe("12.5");
    expect(cell("[$₪-40D] #,##0.00", 1200.5)).toBe("₪1200.5");
    expect(cell("[$₪-40D] #,##0.00", -1200.5)).toBe("-₪1200.5");
    expect(cell("#,##0.00 [$₪-40D]", 1200.5)).toBe("1200.5 ₪");
    expect(cell("[$₪-he-IL] #,##0.00", 1200.5)).toBe("₪1200.5");
    expect(cell("[$₪-he-IL] #,##0.00", -300)).toBe("-₪300");
    expect(numberFormatOf(164, "[$-he-IL]#,##0.00")?.shown).toBe(false);
    expect(cell('"$"#,##0.00', 3)).toBe("$3");
    // A sign parseNumber does not read is not written: the cell stays a number.
    expect(cell("[$CHF] #,##0.00", 3)).toBe("3");
    expect(formattedCell(numberFormatOf(7, undefined), 3, "3")).toBe("3");
    for (const written of ["₪1200.5", "-₪1200.5", "1200.5 ₪", "$3"]) expect(parseNumber(written)).toBeDefined();
  });

  it("puts the formats on the Columns line, mixed formats with their rows, cut before a stored line would split", () => {
    const tally = (entries: Array<[string | number, number, number?]>): ColumnFormats => {
      const formats: ColumnFormats = new Map();
      for (const [code, count, value = 1] of entries) for (let index = 0; index < count; index++) tallyFormat(formats, typeof code === "number" ? numberFormatOf(code, undefined) : numberFormatOf(164 + code.length, code), value);
      return formats;
    };
    expect(columnsLineWithFormats("Columns: | A | B | C |", new Map([["B", tally([['#,##0,,"M"', 3]])], ["C", tally([["#,##0.00", 3]])]]))).toBe('Columns: | A | B: #,##0,,"M" (e.g. 12345678 shown 12M) | C |');
    expect(columnsLineWithFormats("Columns: | A | B |", new Map([["B", tally([["[$₪-40D] #,##0.00", 2], ["[$$-409]#,##0.00", 1], [0, 1]])]]))).toBe("Columns: | A | B: mixed: [$₪-40D] #,##0.00 (e.g. ₪1234.5678 shown ₪ 1,234.57) in 2 rows; [$$-409]#,##0.00 (e.g. $1234.5678 shown $1,234.57) in 1 row; General in 1 row |");
    // A sign-less negative section: the negative example shows what Excel hides.
    expect(columnsLineWithFormats("Columns: | A |", new Map([["A", tally([["#,##0;#,##0", 2, -5]])]]))).toBe("Columns: | A: #,##0;#,##0 (e.g. 1234.5678 shown 1,235; -1234.5678 shown 1,235) |");
    expect(columnsLineWithFormats("Columns: A to BZ", new Map([["BA", tally([["0.0%", 1]])]]))).toBe("Columns: A to BZ | BA: 0.0% (e.g. 12.3456% shown 12.3%) |");
    const wide = new Map(Array.from({ length: 52 }, (_, index) => [`C${index}`, tally([[`#,##0.00 "unit number ${index}"`, 1]])]));
    const line = columnsLineWithFormats(`Columns: | ${[...wide.keys()].join(" | ")} |`, wide);
    expect(line.length).toBeLessThanOrEqual(1800);
    expect(line).not.toContain("e.g.");
  });
});

describe("workbooks (TXT-2, TXT-10, numbers stored as text)", () => {
  it("writes the formats on the Columns line, an identifier as shown, a currency with the raw number", async () => {
    const sheet = [
      `<row r="1">${text("Region", "A1")}${text("Revenue", "B1")}${text("ID", "C1")}${text("Price", "D1")}${text("Plain", "E1")}</row>`,
      `<row r="2">${text("North", "A2")}${num(25300000, "B2", 1)}${num(12345678, "C2", 2)}${num(1200.5, "D2", 3)}${num(1200.567, "E2", 4)}</row>`,
    ].join("");
    const { text: written } = await xlsxText(await book(sheet, { formats: ['#,##0,,"M"', "000000000", "[$₪-40D] #,##0.00", "#,##0.00"] }));
    expect(written.split("\n")).toEqual([
      "## Sheet 1: Data",
      'Columns: | A | B: #,##0,,"M" (e.g. 12345678 shown 12M) | C: 000000000 (an identifier, written as shown) | D: [$₪-40D] #,##0.00 (e.g. ₪1234.5678 shown ₪ 1,234.57) | E |',
      "Row 1: | Region | Revenue | ID | Price | Plain |",
      "Row 2: | North | 25300000 | 012345678 | ₪1200.5 | 1200.567 |",
    ]);
  });

  it("writes no format for a workbook without styles, as 0.99.14 did", async () => {
    const { text: written } = await xlsxText(await book(`<row r="1">${num(5, "A1")}${num(0.1, "B1")}</row>`));
    expect(written).toBe("## Sheet 1: Data\nColumns: | A | B |\nRow 1: | 5 | 0.1 |");
  });

  it("expands a shared formula into its other cells when they hold no value (TXT-10)", async () => {
    const sheet = [
      `<row r="1">${text("Base", "A1")}${text("Triple", "B1")}</row>`,
      `<row r="2">${num(10, "A2")}<c r="B2"><f t="shared" ref="B2:B4" si="0">A2*3+$A$2</f></c></row>`,
      `<row r="3">${num(20, "A3")}<c r="B3"><f t="shared" si="0"/></c></row>`,
      `<row r="4">${num(30, "A4")}<c r="B4"><f t="shared" si="0"/></c></row>`,
      `<row r="5">${num(40, "A5")}<c r="B5"><f t="shared" si="0"/><v>130</v></c></row>`,
    ].join("");
    const { text: written } = await xlsxText(await book(sheet));
    expect(written.split("\n").slice(3)).toEqual(["Row 2: | 10 | =A2*3+$A$2 |", "Row 3: | 20 | =A3*3+$A$2 |", "Row 4: | 30 | =A4*3+$A$2 |", "Row 5: | 40 | 130 |"]);
    const result = await aggregateTable(doc("xlsx", written), { metrics: ["sum:Triple"] });
    expect(result.notNumbers).toEqual({ "sum:Triple": 3 });
    expect(numbersResultFields(result.numbers).values_not_numbers_kinds).toMatch(/^Of the cells that are not numbers, 3 are formulas the file holds no value of/);
  });

  it("moves a shared formula's references, keeping what is fixed and what is quoted", () => {
    expect(shiftFormula("SUM(A2:B2)*$C$1+C$1+$D2", 2, 1)).toBe("SUM(B4:C4)*$C$1+D$1+$D4");
    expect(shiftFormula('IF(A2="A2",LOG10(A2),Sheet2!B2)', 1, 0)).toBe('IF(A3="A2",LOG10(A3),Sheet2!B3)');
    expect(shiftFormula("'Q1'!A1+Q1!A1", 1, 0)).toBe("'Q1'!A2+Q1!A2");
    expect(shiftFormula("A2", -5, 0)).toBe("#REF!");
  });

  it("lists the cached zeros of formulas in a workbook that asks to be calculated, and leaves them out", async () => {
    const sheet = [
      `<row r="1">${text("Item", "A1")}${text("Amount", "B1")}</row>`,
      `<row r="2">${text("a", "A2")}${num(100, "B2")}</row>`,
      `<row r="3">${text("b", "A3")}<c r="B3"><f>B2*2</f><v>0</v></c></row>`,
      `<row r="4">${text("c", "A4")}${num(0, "B4")}</row>`,
      `<row r="5">${text("d", "A5")}<c r="B5"><f>B2*3</f><v>300</v></c></row>`,
    ].join("");
    const calculated = await xlsxText(await book(sheet, { calcPr: '<calcPr calcId="0" fullCalcOnLoad="1"/>' }));
    expect(calculated.formulaZeros).toEqual({ cells: [[5, 1]], total: 1 });
    // A workbook Excel calculated keeps its zeros.
    expect((await xlsxText(await book(sheet, { calcPr: '<calcPr calcId="191029"/>' }))).formulaZeros).toBeUndefined();
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const meta = await files.ingest({ name: "x.xlsx", bytes: await book(sheet, { calcPr: '<calcPr fullCalcOnLoad="1"/>' }) });
    expect(meta.formulaZeros).toEqual({ cells: [[5, 1]], total: 1 });
    const result = await files.tools([meta]).execute("aggregate_table", { document_id: meta.id, metrics: ["sum:Amount", "count", "min:Amount"] });
    // The row of the smallest amount (TOOLS-5) is the real 0 of line 6, not the cached zero left out.
    expect(result.groups).toEqual([{ "sum:Amount": 400, count: 4, "min:Amount": 0, lines: [4, 5, 6], extreme_lines: { "min:Amount": [6] }, extreme_rows: { "min:Amount": [4] }, row_numbers: [2, 3, 4] }]);
    expect(result.formula_zeros_left_out).toEqual({ "sum:Amount": 1, "min:Amount": 1 });
    expect(result.formula_zeros_note).toMatch(/^This workbook asks Excel to calculate its formulas when it is opened/);
  });

  it("leaves out the cached zeros of every cell of an array formula, not only its first (XlsxWriter's shape, guardrail 4)", async () => {
    // XlsxWriter writes the result only to the first cell of an array formula, zeros in the rest,
    // and fullCalcOnLoad by default. The other cells hold a bare <v>0</v>, with no <f> of their own.
    const sheet = [
      `<row r="1">${text("Item", "A1")}${text("Amount", "B1")}</row>`,
      `<row r="2">${text("a", "A2")}<c r="B2"><f t="array" ref="B2:B4">A2:A4&amp;""</f><v>0</v></c></row>`,
      `<row r="3">${text("b", "A3")}${num(0, "B3")}</row>`,
      `<row r="4">${text("c", "A4")}${num(0, "B4")}</row>`,
      `<row r="5">${text("d", "A5")}${num(10, "B5")}</row>`,
      `<row r="6">${text("e", "A6")}${num(20, "B6")}</row>`,
      `<row r="7">${text("f", "A7")}${num(0, "B7")}</row>`,
    ].join("");
    const calculated = await xlsxText(await book(sheet, { calcPr: '<calcPr calcId="124519" fullCalcOnLoad="1"/>' }));
    expect(calculated.formulaZeros).toEqual({ cells: [[4, 1, 6]], total: 3 });
    // A workbook Excel calculated keeps its zeros, those of an array formula too.
    expect((await xlsxText(await book(sheet, { calcPr: '<calcPr calcId="191029"/>' }))).formulaZeros).toBeUndefined();
    // A dynamic-array spill has the same shape, with cm="1" on its first cell.
    const spill = sheet.replace('<c r="B2"><f t="array" ref="B2:B4">A2:A4&amp;""</f>', '<c r="B2" cm="1"><f t="array" ref="B2:B4">_xlfn.SEQUENCE(3)</f>');
    expect((await xlsxText(await book(spill, { calcPr: '<calcPr fullCalcOnLoad="1"/>' }))).formulaZeros).toEqual({ cells: [[4, 1, 6]], total: 3 });
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const meta = await files.ingest({ name: "x.xlsx", bytes: await book(sheet, { calcPr: '<calcPr fullCalcOnLoad="1"/>' }) });
    const result = await files.tools([meta]).execute("aggregate_table", { document_id: meta.id, metrics: ["sum:Amount", "count", "avg:Amount", "min:Amount"] });
    // The real 0 of row 7, past the array's range, is kept: it is the smallest amount.
    expect(result.groups).toEqual([{ "sum:Amount": 30, count: 6, "avg:Amount": 10, "min:Amount": 0, lines: [4, 5, 6], extreme_lines: { "min:Amount": [9] }, extreme_rows: { "min:Amount": [7] }, row_numbers: [2, 3, 4] }]);
    expect(result.formula_zeros_left_out).toEqual({ "sum:Amount": 3, "avg:Amount": 3, "min:Amount": 3 });
  });

  it("writes the cached zeros of a date-formatted array formula as its formula, in every cell of its range", async () => {
    const sheet = [
      `<row r="1">${text("Ordered", "A1")}${text("Due", "B1")}</row>`,
      `<row r="2">${num(46_000, "A2", 1)}<c r="B2" s="1"><f t="array" ref="B2:C3">A2:A3+30</f><v>0</v></c>${num(0, "C2", 1)}</row>`,
      `<row r="3">${num(46_001, "A3", 1)}${num(0, "B3", 1)}${num(0, "C3", 1)}</row>`,
      `<row r="4">${num(46_002, "A4", 1)}${num(0, "B4", 1)}</row>`,
    ].join("");
    const { text: written } = await xlsxText(await book(sheet, { formats: [14], calcPr: '<calcPr fullCalcOnLoad="1"/>' }));
    expect(written.split("\n").slice(3)).toEqual(["Row 2: | 2025-12-09 | =A2:A3+30 | =A2:A3+30 |", "Row 3: | 2025-12-10 | =A2:A3+30 | =A2:A3+30 |", "Row 4: | 2025-12-11 | 1900-01-00 |"]);
  });

  it("leaves numbers stored as text out of the sum, as Excel's SUM does, and always says so (decision 38)", async () => {
    const sheet = [
      `<row r="1">${text("Item", "A1")}${text("Amount", "B1")}</row>`,
      `<row r="2">${text("a", "A2")}${num(100, "B2")}</row>`,
      `<row r="3">${text("b", "A3")}${text("1,234.50", "B3")}</row>`,
      `<row r="4">${text("c", "A4")}<c r="B4" t="s"><v>0</v></c></row>`,
      `<row r="5">${text("d", "A5")}<c r="B5" t="str"><f>"10.00"</f><v>10.00</v></c></row>`,
      `<row r="6">${text("e", "A6")}${text("n/a", "B6")}</row>`,
    ].join("");
    const bytes = await book(sheet, { strings: ["00123"] });
    // One run down column B (review fixes: a text column costs one entry, 0.99.15).
    expect((await xlsxText(bytes)).textNumberCells).toEqual({ cells: [[5, 1, 7]], total: 3 });
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const meta = await files.ingest({ name: "x.xlsx", bytes });
    const result = await files.tools([meta]).execute("aggregate_table", { document_id: meta.id, metrics: ["sum:Amount"] });
    expect(result.groups).toEqual([{ "sum:Amount": 100, rows: 5, lines: [4, 5, 6], row_numbers: [2, 3, 4] }]);
    expect(result.numbers_stored_as_text).toEqual({ "sum:Amount": { count: 3, samples: [{ line: 5, value: "1,234.50" }, { line: 6, value: "00123" }, { line: 7, value: "10.00" }] } });
    expect(result.numbers_stored_as_text_note).toMatch(/^3 cells hold numbers that the workbook stores as text\. Excel's SUM leaves such cells out/);
    expect(result.values_not_numbers).toEqual({ "sum:Amount": 1 });
  });

  it("never gives a silent 0 for an amount column stored all as text", async () => {
    const rows = Array.from({ length: 4 }, (_, index) => `<row r="${index + 2}">${text(`r${index}`, `A${index + 2}`)}${text(String((index + 1) * 250), `B${index + 2}`)}</row>`).join("");
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore() });
    const meta = await files.ingest({ name: "t.xlsx", bytes: await book(`<row r="1">${text("Name", "A1")}${text("Amount", "B1")}</row>${rows}`) });
    const result = await files.tools([meta]).execute("aggregate_table", { document_id: meta.id, metrics: ["sum:Amount", "avg:Amount"] });
    expect(result.groups).toEqual([{ "sum:Amount": null, "avg:Amount": null, rows: 4, lines: [4, 5, 6], row_numbers: [2, 3, 4] }]);
    expect(result.numbers_stored_as_text).toMatchObject({ "sum:Amount": { count: 4 }, "avg:Amount": { count: 4 } });
    // Four cells, each read by two metrics: the note counts the cells (verification fixes, 0.99.15).
    expect(String(result.numbers_stored_as_text_note)).toMatch(/^4 cells hold numbers/);
    // The same text in a CSV file, which has no types, is summed.
    expect((await aggregateTable(csv(["Name,Amount", "a,250", "b,500"]), { metrics: ["sum:Amount"] })).groups[0]!.values["sum:Amount"]).toBe(750);
  });

  it("says when the text-stored numbers were too many to list", () => {
    const numbers = new MetricNumbers({ textNumberCells: { cells: [[3, 1]], total: 5000 } } as DocumentMeta);
    expect(numbers.read("12", 3, 1, "sum:a", "sum")).toBeNull();
    expect(numbers.read("12", 9, 1, "sum:a", "sum")).toBe(12);
    expect(numbersResultFields(numbers.report()).unlisted_text_numbers_note).toBe("This workbook stores more numbers as text than were listed when it was read (4,999 more cells): those cells could not be told apart, and were counted as numbers. Say so in your answer: Excel's SUM leaves them out.");
  });

  it("reports [h]:mm durations as not numbers, with samples, and does not sum them", async () => {
    const sheet = `<row r="1">${text("Task", "A1")}${text("Time", "B1")}</row><row r="2">${text("a", "A2")}${num(1.5, "B2", 1)}</row><row r="3">${text("b", "A3")}${num(0.25, "B3", 1)}</row>`;
    const { text: written } = await xlsxText(await book(sheet, { formats: ["[h]:mm"] }));
    expect(written.split("\n").slice(1)).toEqual(["Columns: | A | B |", "Row 1: | Task | Time |", "Row 2: | a | 36:00 |", "Row 3: | b | 6:00 |"]);
    const result = await aggregateTable(doc("xlsx", written), { metrics: ["sum:Time"] });
    expect(result.groups[0]!.values["sum:Time"]).toBeNull();
    expect(numbersResultFields(result.numbers)).toMatchObject({ values_not_numbers_samples: { "sum:Time": [{ line: 4, value: "36:00" }, { line: 5, value: "6:00" }] }, values_not_numbers_kinds: expect.stringContaining("2 are times or elapsed times") });
  });

  it("writes percent cells in percent points, and names their format", async () => {
    const sheet = `<row r="1">${text("Share", "A1")}</row><row r="2">${num(0.125, "A2", 1)}</row><row r="3">${num(0.0725, "A3", 1)}</row>`;
    const { text: written } = await xlsxText(await book(sheet, { formats: [10] }));
    expect(written.split("\n").slice(1)).toEqual(["Columns: | A: 0.00% (e.g. 12.3456% shown 12.35%) |", "Row 1: | Share |", "Row 2: | 12.5% |", "Row 3: | 7.25% |"]);
    expect((await aggregateTable(doc("xlsx", written), { metrics: ["avg:Share"] })).groups[0]!.values["avg:Share"]).toBe(9.875);
  });

  it("writes Excel's serial 60 as the 29 February 1900 it shows", () => {
    expect(excelDate(59, "date")).toBe("1900-02-28");
    expect(excelDate(60, "date")).toBe("1900-02-29");
    expect(excelDate(60.5, "date")).toBe("1900-02-29 12:00");
    expect(excelDate(61, "date")).toBe("1900-03-01");
    expect(excelDate(60, "date", true)).toBe("1904-03-01");
  });
});
