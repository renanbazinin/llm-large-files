// The number formats of a workbook, as the XLSX extractor uses them since 0.99.15 (TXT-2, decisions
// 9 and 33). A cell keeps its raw number, so that every sum is right; what a format adds is told
// apart from it:
// - an identifier mask (zero padding "000000000", a phone "0##-#######") is written in the cell as
//   Excel shows it ("012345678", "052-1234567"), as it is an identifier, not an amount;
// - a currency sign is written in the cell before or after the raw number ("₪1200.5", "1200.5 ₪"),
//   which `parseNumber` reads, so a sum still adds the number and knows the currency of each row;
// - the format itself, with one value as Excel shows it ("25300000 shown 25M"), is named on the
//   sheet's `Columns:` line, for the formats that change what a person sees: scaling, currency,
//   percent, masks, text, signs left out, hidden values, and codes too rich to render here.
// The renderer covers a safe part of Excel's format language and refuses the rest (conditions,
// fractions, exponents, dates), as docling's does: a code it cannot render is named without an
// example, never shown wrong.

/** Excel's built-in number formats that have a code of their own, by id (ECMA-376, 18.8.30). */
const BUILT_IN_CODES: Record<number, string> = {
  0: "General",
  1: "0",
  2: "0.00",
  3: "#,##0",
  4: "#,##0.00",
  9: "0%",
  10: "0.00%",
  11: "0.00E+00",
  12: "# ?/?",
  13: "# ??/??",
  37: "#,##0 ;(#,##0)",
  38: "#,##0 ;[Red](#,##0)",
  39: "#,##0.00;(#,##0.00)",
  40: "#,##0.00;[Red](#,##0.00)",
  41: '_(* #,##0_);_(* \\(#,##0\\);_(* "-"_);_(@_)',
  43: '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)',
  48: "##0.0E+0",
  49: "@",
};
/**
 * Built-in currency formats whose sign is the currency of the computer that opens the file: the
 * workbook holds no code for them, and "$" in an American Excel is "₪" in an Israeli one. Named on
 * the `Columns:` line, with no sign written in the cells.
 */
const LOCALE_CURRENCY = new Set([5, 6, 7, 8, 42, 44]);

/** The currency signs `parseNumber` reads, so a cell written with one is still a number. */
const CELL_SIGNS: Record<string, string> = { "₪": "₪", "$": "$", "€": "€", "£": "£", "¥": "¥", "₹": "₹", ILS: "₪", NIS: "₪", 'ש"ח': "₪", "ש״ח": "₪", "שקל": "₪", "שקלים": "₪", USD: "$", EUR: "€", GBP: "£" };
/** A currency sign written as a literal in a code ("$", "₪", or in quotes). */
const LITERAL_SIGNS = new Set(["₪", "$", "€", "£", "¥", "₹"]);
/** The colours a section may name: they change nothing of the text. */
const COLOURS = /^(?:black|blue|cyan|green|magenta|red|white|yellow|color\s*\d+)$/i;
/** The longest code read: Excel keeps 255 characters. */
const MAX_CODE = 255;

type Token =
  | { type: "digit"; char: "0" | "#" | "?" }
  | { type: "point" }
  | { type: "comma" }
  | { type: "percent" }
  | { type: "literal"; text: string; sign?: string }
  | { type: "general" };

type Section = {
  tokens: Token[];
  /** The section's currency sign, and whether it stands before the number. */
  sign?: { text: string; before: boolean };
  /** A minus or brackets of its own (a negative section that shows its sign). */
  showsSign: boolean;
  /** Text besides the number: not padding, a minus, brackets or a currency sign. */
  text: boolean;
  scaling: number;
  percent: boolean;
};

/** A number format, as the extractor uses it. */
export type NumberFormat = {
  id: number;
  /** The code, as the workbook writes it or as the built-in table gives it. */
  code: string;
  /** Built in, with no code in the workbook. */
  builtIn: boolean;
  /** Worth naming on the `Columns:` line: it changes what a person sees beyond grouping and decimals. */
  shown: boolean;
  /** An identifier: written in the cell as Excel shows it. */
  mask: boolean;
  /** A built-in currency format whose sign is the reader's own (5-8, 42, 44). */
  localeCurrency: boolean;
  /** The sections, when every one can be rendered; undefined when the code is too rich. */
  sections?: Section[];
};

/** The code of a built-in format id, or undefined (a date, a time, or an id with no fixed code). */
export const builtInCode = (id: number): string | undefined => BUILT_IN_CODES[id];

/** The sections of a code, split at the semicolons outside quotes, escapes and brackets. */
function splitSections(code: string): string[] {
  const sections: string[] = [];
  let current = "";
  for (let at = 0; at < code.length; at++) {
    const char = code[at]!;
    if (char === '"') {
      const end = code.indexOf('"', at + 1);
      const stop = end === -1 ? code.length : end + 1;
      current += code.slice(at, stop);
      at = stop - 1;
    } else if (char === "\\" || char === "_" || char === "*") {
      current += code.slice(at, at + 2);
      at++;
    } else if (char === "[") {
      const end = code.indexOf("]", at + 1);
      const stop = end === -1 ? code.length : end + 1;
      current += code.slice(at, stop);
      at = stop - 1;
    } else if (char === ";") {
      sections.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  sections.push(current);
  return sections;
}

/** The sign a literal stands for, when it is a currency `parseNumber` reads. */
const signOf = (text: string): string | undefined => CELL_SIGNS[text.trim()] ?? CELL_SIGNS[text.trim().toUpperCase()];

/** The tokens of one section, or undefined when it holds what the renderer does not render. */
function tokensOf(section: string): Token[] | undefined {
  const tokens: Token[] = [];
  for (let at = 0; at < section.length; at++) {
    const char = section[at]!;
    if (char === '"') {
      const end = section.indexOf('"', at + 1);
      if (end === -1) return undefined;
      const text = section.slice(at + 1, end);
      tokens.push({ type: "literal", text, ...(signOf(text) ? { sign: text } : {}) });
      at = end;
    } else if (char === "\\") {
      const text = section[at + 1] ?? "";
      tokens.push({ type: "literal", text, ...(LITERAL_SIGNS.has(text) ? { sign: text } : {}) });
      at++;
    } else if (char === "_" || char === "*") {
      // Padding and fill: as wide as a character, or the rest of the cell. Nothing in text.
      at++;
    } else if (char === "[") {
      const end = section.indexOf("]", at + 1);
      if (end === -1) return undefined;
      const body = section.slice(at + 1, end);
      at = end;
      if (COLOURS.test(body)) continue;
      // A currency or a locale, as an LCID or a BCP-47 tag, with a calendar after a comma: [$₪-40D]
      // and [$₪-he-IL] are ₪, [$-409] and [$-he-IL,8] are nothing. A private-use tag too: Excel's
      // euro formats write [$€-x-euro1] and [$€-x-euro2].
      const currency = /^\$([^-]*)(?:-(?:[0-9A-Fa-f]+|[A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*|[Xx](?:-[A-Za-z0-9]+)+))?(?:,[0-9A-Fa-f]+)?$/.exec(body);
      if (!currency) return undefined;
      if (currency[1]) tokens.push({ type: "literal", text: currency[1], ...(signOf(currency[1]) ? { sign: currency[1] } : {}) });
    } else if (char === "0" || char === "#" || char === "?") {
      tokens.push({ type: "digit", char });
    } else if (char === ".") {
      tokens.push({ type: "point" });
    } else if (char === ",") {
      tokens.push({ type: "comma" });
    } else if (char === "%") {
      tokens.push({ type: "percent" });
    } else if (/^general/i.test(section.slice(at))) {
      tokens.push({ type: "general" });
      at += 6;
    } else if (/[A-Za-z@/]/.test(char)) {
      // A date or time code, an exponent, a fraction, a text placeholder: not rendered here.
      return undefined;
    } else {
      tokens.push({ type: "literal", text: char, ...(LITERAL_SIGNS.has(char) ? { sign: char } : {}) });
    }
  }
  return tokens;
}

/** A section, read: its tokens and what they show. */
function sectionOf(code: string): Section | undefined {
  const tokens = tokensOf(code);
  if (!tokens) return undefined;
  const digits = tokens.flatMap((token, index) => (token.type === "digit" ? [index] : []));
  const first = digits[0] ?? -1;
  const point = tokens.findIndex((token) => token.type === "point");
  // Commas right after the last digit of the integer part, or after the last digit of all (the
  // decimals of "#,##0.0,,"M""), divide by 1,000 each.
  let scaling = 0;
  const lastInteger = digits.filter((index) => point === -1 || index < point).at(-1);
  if (lastInteger !== undefined) for (let index = lastInteger + 1; index < tokens.length && tokens[index]!.type === "comma"; index++) scaling++;
  const lastDigit = digits.at(-1);
  if (lastDigit !== undefined && lastDigit !== lastInteger) for (let index = lastDigit + 1; index < tokens.length && tokens[index]!.type === "comma"; index++) scaling++;
  let sign: Section["sign"];
  let showsSign = false;
  let text = false;
  for (const [index, token] of tokens.entries()) {
    if (token.type !== "literal") continue;
    if (token.sign && !sign) sign = { text: token.text, before: first === -1 || index < first };
    else if (/^[-(]$/.test(token.text) || token.text.trim() === "-") showsSign = true;
    else if (!/^[\s)]*$/.test(token.text) && !token.sign) text = true;
  }
  return { tokens, ...(sign ? { sign } : {}), showsSign, text, scaling, percent: tokens.some((token) => token.type === "percent") };
}

/**
 * Whether a section's code is an identifier mask: digits and literals only, zero padded (two "0"
 * or more before any "#" or "?": 00000) or with a literal between digits that is no space nor
 * apostrophe (000-00-0000), and no text after the last digit. "# ##0", "# ##0" руб."" and
 * "00" min"" are amounts, grouped or with a unit: their numbers stay numbers.
 */
function isMask(section: Section): boolean {
  const { tokens } = section;
  if (tokens.some((token) => token.type === "point" || token.type === "comma" || token.type === "percent" || token.type === "general")) return false;
  const digits = tokens.flatMap((token, index) => (token.type === "digit" ? [index] : []));
  if (digits.length < 2 || section.sign) return false;
  const last = digits.at(-1)!;
  if (tokens.some((token, index) => index > last && token.type === "literal" && !/^[\s)]*$/.test(token.text))) return false;
  let padding = 0;
  for (const index of digits) {
    if ((tokens[index] as { char: string }).char !== "0") break;
    padding++;
  }
  const between = tokens.some((token, index) => token.type === "literal" && index > digits[0]! && index < last && !/^[\s'’]*$/.test(token.text));
  return padding >= 2 || between;
}

/** The tokens of a section as text, to compare two sections. */
const tokensKey = (tokens: Token[]): string => JSON.stringify(tokens.map((token) => (token.type === "digit" ? token.char : token.type === "literal" ? `"${token.text}` : token.type)));

/** Whether the other sections of a mask are the mask again, with a minus or not, or empty: "00000;-00000". */
const sameMask = (mask: Section, other: Section): boolean => {
  if (other.tokens.length === 0) return true;
  const key = tokensKey(mask.tokens);
  const first = other.tokens[0];
  return tokensKey(other.tokens) === key || (first?.type === "literal" && first.text === "-" && tokensKey(other.tokens.slice(1)) === key);
};

/** Reads a number format: its code (or the built-in table's), its sections, and what it shows. */
export function numberFormatOf(id: number, given: string | undefined): NumberFormat | undefined {
  const builtIn = given === undefined;
  const code = (given ?? BUILT_IN_CODES[id])?.slice(0, MAX_CODE);
  const localeCurrency = builtIn && LOCALE_CURRENCY.has(id);
  if (code === undefined) return localeCurrency ? { id, code: "", builtIn, shown: true, mask: false, localeCurrency } : undefined;
  if (/^general$/i.test(code.trim()) || code.trim() === "") return { id, code, builtIn, shown: false, mask: false, localeCurrency: false };
  const texts = splitSections(code);
  // Conditions ([>=1000000]) choose a section by the value: not rendered.
  const parsed = texts.some((text) => /\[[<>=]/.test(text)) ? undefined : texts.slice(0, 3).map(sectionOf);
  const sections = parsed && parsed.every((section) => section !== undefined) ? (parsed as Section[]) : undefined;
  if (!sections) return { id, code, builtIn, shown: true, mask: false, localeCurrency };
  const mask = isMask(sections[0]!) && sections.slice(1).every((section) => sameMask(sections[0]!, section));
  const hidden = texts.slice(0, 3).some((text) => text === "");
  // A negative section with no minus nor brackets shows -500 as 500.
  const signless = sections.length >= 2 && !sections[1]!.showsSign && sections[1]!.tokens.some((token) => token.type === "digit");
  const shown = localeCurrency || mask || hidden || signless || sections.some((section) => section.scaling > 0 || section.percent || section.sign !== undefined || section.text);
  return { id, code, builtIn, shown, mask, localeCurrency, sections };
}

/** The section of a format that shows a value, and whether it needs a minus of its own. */
function sectionFor(format: NumberFormat, value: number): { section: Section; minus: boolean } | undefined {
  const sections = format.sections;
  if (!sections || sections.length === 0) return undefined;
  if (value < 0) return sections.length >= 2 ? { section: sections[1]!, minus: false } : { section: sections[0]!, minus: true };
  if (value === 0 && sections.length >= 3) return { section: sections[2]!, minus: false };
  return { section: sections[0]!, minus: false };
}

/** A number as text, to 15 significant digits. */
const plain = (value: number): string => (Number.isInteger(value) && Math.abs(value) < 1e15 ? String(value) : String(Number.parseFloat(value.toPrecision(15))));

/** Digits with a comma between thousands. */
const grouped = (digits: string): string => digits.replace(/\B(?=(\d{3})+$)/g, ",");

/**
 * A value as Excel shows it with this format, or undefined when the renderer cannot say for sure
 * (a code too rich, a number too large).
 */
export function renderFormat(format: NumberFormat, value: number): string | undefined {
  if (!Number.isFinite(value)) return undefined;
  const chosen = sectionFor(format, value);
  if (!chosen) return undefined;
  const { section, minus } = chosen;
  const { tokens } = section;
  const digits = tokens.flatMap((token, index) => (token.type === "digit" ? [index] : []));
  if (digits.length === 0) {
    // No digit: the section shows its text alone (a "-" for zero), or a General number.
    const general = tokens.some((token) => token.type === "general");
    const text = tokens.map((token) => (token.type === "literal" ? token.text : token.type === "general" ? plain(Math.abs(value)) : token.type === "percent" ? "%" : "")).join("");
    return `${minus && general ? "-" : ""}${text}`;
  }
  const point = tokens.findIndex((token) => token.type === "point");
  const integerDigits = digits.filter((index) => point === -1 || index < point);
  const decimalDigits = digits.filter((index) => point !== -1 && index > point);
  const grouping = tokens.some((token, index) => token.type === "comma" && integerDigits.length > 0 && index > integerDigits[0]! && index < integerDigits.at(-1)!);
  const literalInside = tokens.some((token, index) => token.type === "literal" && integerDigits.length > 0 && index > integerDigits[0]! && index < integerDigits.at(-1)!);
  if (grouping && literalInside) return undefined;
  const scaled = Math.abs(value) * 100 ** tokens.filter((token) => token.type === "percent").length / 1000 ** section.scaling;
  const places = decimalDigits.length;
  const units = Math.round(Number((scaled * 10 ** places).toPrecision(15)));
  if (!Number.isSafeInteger(units)) return undefined;
  const text = String(units).padStart(places + 1, "0");
  let whole = places > 0 ? text.slice(0, -places) : text;
  let fraction = places > 0 ? text.slice(-places) : "";
  if (whole === "0" && !integerDigits.some((index) => (tokens[index] as { char: string }).char === "0")) whole = "";
  // The decimals: a "#" leaves out a trailing zero, a "?" makes it a space.
  const fractionChars = decimalDigits.map((index, at) => ({ char: (tokens[index] as { char: string }).char, digit: fraction[at]! }));
  for (let at = fractionChars.length - 1; at >= 0 && fractionChars[at]!.digit === "0"; at--) {
    const entry = fractionChars[at]!;
    if (entry.char === "#") entry.digit = "";
    else if (entry.char === "?") entry.digit = " ";
    else break;
  }
  fraction = fractionChars.map((entry) => entry.digit).join("");
  // The integer part: digits from the right into the placeholders; what is left goes before the first.
  const filled = new Map<number, string>();
  let rest = whole;
  for (let at = integerDigits.length - 1; at >= 0; at--) {
    const index = integerDigits[at]!;
    const char = (tokens[index] as { char: string }).char;
    if (rest.length > 0) {
      filled.set(index, at === 0 ? rest : rest.slice(-1));
      rest = at === 0 ? "" : rest.slice(0, -1);
    } else {
      filled.set(index, char === "0" ? "0" : char === "?" ? " " : "");
    }
  }
  const integerText = integerDigits.map((index) => filled.get(index) ?? "").join("");
  let out = "";
  let wroteInteger = false;
  for (const [index, token] of tokens.entries()) {
    if (token.type === "literal") out += token.text;
    else if (token.type === "percent") out += "%";
    // With no digit before the point (".00"), the whole part is written before it all the same.
    else if (token.type === "point") out += `${integerDigits.length === 0 ? whole : ""}.`;
    else if (token.type === "digit") {
      if (integerDigits.includes(index)) {
        if (grouping) {
          if (!wroteInteger) out += grouped(integerText.replace(/ /g, ""));
          wroteInteger = true;
        } else {
          out += filled.get(index) ?? "";
        }
      } else {
        out += fractionChars[decimalDigits.indexOf(index)]?.digit ?? "";
      }
    } else if (token.type === "general") {
      return undefined;
    }
  }
  return `${minus && units !== 0 ? "-" : ""}${out}`;
}

/**
 * A number cell's text with its format, since 0.99.15: an identifier mask as Excel shows it, a
 * currency sign (one `parseNumber` reads) before or after the raw number, or else the raw number.
 * `raw` is the number as the extractor writes it (15 significant digits).
 */
export function formattedCell(format: NumberFormat | undefined, value: number, raw: string): string {
  if (!format?.sections || format.localeCurrency) return raw;
  if (format.mask) {
    if (!Number.isSafeInteger(value) || value < 0) return raw;
    return renderFormat(format, value)?.trim() || raw;
  }
  const chosen = sectionFor(format, value);
  const sign = chosen?.section.sign;
  const cell = sign ? signOf(sign.text) : undefined;
  if (!sign || !cell) return raw;
  const negative = raw.startsWith("-");
  const number = negative ? raw.slice(1) : raw;
  return sign.before ? `${negative ? "-" : ""}${cell}${number}` : `${raw} ${cell}`;
}

/** What one column's number cells were formatted with: each format, how many cells, and whether one was negative. */
export type ColumnFormats = Map<number, FormatTally>;
type FormatTally = { format: NumberFormat | undefined; count: number; negative: boolean };

/** Adds one number cell of a column to its formats. */
export function tallyFormat(formats: ColumnFormats, format: NumberFormat | undefined, value: number): void {
  const id = format?.id ?? 0;
  let entry = formats.get(id);
  if (!entry) formats.set(id, (entry = { format, count: 0, negative: false }));
  entry.count++;
  if (value < 0) entry.negative = true;
}

/** A code as the `Columns:` line names it: a pipe escaped, white space on one line. */
const codeText = (code: string): string => code.replace(/\s+/g, " ").replace(/\|/g, "\\|");

/**
 * The value an example renders: made up, so that the `Columns:` line repeats no value of the sheet
 * (an exact search for a cell's number finds its row alone), and as large as the format's scaling
 * needs to show it: 1234.5678, or 12345678 for millions ("12M").
 */
function exampleValue(format: NumberFormat): number {
  const first = format.sections?.[0];
  if (first?.percent) return 0.123456;
  const scaling = first?.scaling ?? 0;
  return scaling > 0 ? 12.345678 * 1000 ** scaling : 1234.5678;
}

/** One format of a column as the `Columns:` line names it, with an example when it can render one. */
function describeFormat(entry: FormatTally, examples: boolean): string {
  const format = entry.format;
  if (!format || !format.shown) return format && format.code ? codeText(format.code) : "General";
  if (format.localeCurrency) return `built-in format ${format.id} (a currency; its sign is the reader's own)`;
  const code = codeText(format.code);
  if (format.mask) return `${code} (an identifier, written as shown)`;
  if (!examples || !format.sections) return code;
  const shown = (value: number) => {
    const text = renderFormat(format, value);
    if (text === undefined) return undefined;
    const percent = format.sections?.[0]?.percent;
    const cell = percent ? `${plain(value * 100)}%` : formattedCell(format, value, plain(value));
    return `${cell} shown ${text.trim() === "" ? "empty" : codeText(text.trim())}`;
  };
  const value = exampleValue(format);
  const parts = [shown(value), ...(entry.negative && (format.sections?.length ?? 0) >= 2 ? [shown(-value)] : [])].filter((part): part is string => part !== undefined);
  return parts.length ? `${code} (e.g. ${parts.join("; ")})` : code;
}

/** The formats of one column, as its entry on the `Columns:` line names them; undefined when none is worth naming. */
export function describeColumn(formats: ColumnFormats, examples = true): string | undefined {
  const entries = [...formats.values()];
  if (!entries.some((entry) => entry.format?.shown)) return undefined;
  if (entries.length === 1) return describeFormat(entries[0]!, examples);
  const rows = (count: number) => `${count.toLocaleString("en-US")} ${count === 1 ? "row" : "rows"}`;
  return `mixed: ${entries.sort((left, right) => right.count - left.count).map((entry) => `${describeFormat(entry, examples)} in ${rows(entry.count)}`).join("; ")}`;
}

/** The longest `Columns:` line written with formats: below the 2,000 characters a stored line is cut at. */
const MAX_COLUMNS_LINE = 1_800;

/**
 * A sheet's `Columns:` line with the formats of its columns: "Columns: | A | B: #,##0,,"M"
 * (25300000 shown 25M) | C |". A column that the line does not list (a line that gives a range) is
 * added at its end. Past `MAX_COLUMNS_LINE` characters, the examples are left out, then the
 * formats of the last columns. Unchanged when no column has a format worth naming.
 */
export function columnsLineWithFormats(line: string, columns: Map<string, ColumnFormats>): string {
  const described = (examples: boolean) => new Map([...columns].flatMap(([letter, formats]) => {
    const text = describeColumn(formats, examples);
    return text === undefined ? [] : [[letter, text] as const];
  }));
  for (const examples of [true, false]) {
    const notes = described(examples);
    if (notes.size === 0) return line;
    const listed = /^Columns: \| (.*) \|$/.exec(line);
    const letters = listed ? listed[1]!.split(" | ") : [];
    const named = new Set(letters);
    const cells = letters.map((letter) => (notes.has(letter) ? `${letter}: ${notes.get(letter)}` : letter));
    const extra = [...notes].filter(([letter]) => !named.has(letter)).map(([letter, text]) => `${letter}: ${text}`);
    let result = listed ? `Columns: | ${[...cells, ...extra].join(" | ")} |` : `${line} | ${extra.join(" | ")} |`;
    if (result.length <= MAX_COLUMNS_LINE) return result;
    if (examples) continue;
    // Still too long without examples: the formats of the last columns are left out.
    while (result.length > MAX_COLUMNS_LINE && notes.size > 0) {
      const lastLetter = [...notes.keys()].at(-1)!;
      notes.delete(lastLetter);
      const kept = letters.map((letter) => (notes.has(letter) ? `${letter}: ${notes.get(letter)}` : letter));
      const more = [...notes].filter(([letter]) => !named.has(letter)).map(([letter, text]) => `${letter}: ${text}`);
      result = listed ? `Columns: | ${[...kept, ...more].join(" | ")} |` : more.length ? `${line} | ${more.join(" | ")} |` : line;
    }
    return result.length <= MAX_COLUMNS_LINE ? result : line;
  }
  return line;
}
