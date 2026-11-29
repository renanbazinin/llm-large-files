// Planning one model request: which documents go into it whole, which become cards that the
// tools read, and the text of each. `files.prepare()` runs it. Moved out of library.ts in 0.10.0:
// the library hands it what it needs of the store and of the documents kept in memory
// (`PrepareContext`), and the options of the call as they were given. With no option new in 0.10.0,
// its blocks and its instruction are those of 0.9.
import type { AccessRules, Caller } from "./access.js";
import type { CardHook } from "./ask.js";
import { cardThroughHook, CARDS_REDACTED, checkedCardHook } from "./card-hook.js";
import type { AccessOptions, PrepareOptions } from "./library.js";
import {
  canBeReadWhole,
  cardParts,
  CARD_LINES,
  CARD_HEAD_CHARACTERS,
  CARD_STEPS,
  documentToolsInstruction,
  inlineSize,
  inlineText,
  isToolable,
  planDocuments,
  REQUEST_BYTES_MARGIN,
  renderCard,
  type CardParts,
  renderInline,
  type WholeRead,
} from "./plan.js";
import { visualFile } from "./native.js";
import { declarationsFor } from "./tools.js";
import { CardsTooLargeError } from "./errors.js";
import { DocumentGoneError } from "./ranged.js";
import type { DocumentSource } from "./search.js";
import { estimateTokens, jsonBytes } from "./text.js";
import type { Budget, DocumentMeta, NativeDocumentsPlan, PreparedContext } from "./types.js";
import { unitsOf, type Units } from "./units.js";

/**
 * The mark of a `PreparedContext` that this package's `prepare` made (since 0.10.0): its blocks
 * have numbered lines when `numberInline` asks for them. `askWithFiles` numbers the citations of
 * the files sent whole only for a context with the mark. A `LargeFiles` of your own that returns
 * the result of this package's `prepare`, or a copy of it made with spread, keeps it; one of 0.9
 * has none, and its blocks are sent as they are. A registered symbol, so that another copy of the
 * package knows it too. It is not part of the public types.
 */
export const PREPARED_HERE = Symbol.for("llm-large-files.prepared");

/** Whether `prepared` was made by this package's `prepare` (`PREPARED_HERE`). */
export const preparedHere = (prepared: PreparedContext): boolean => (prepared as Marked)[PREPARED_HERE] === true;

/** A `PreparedContext` with the mark of this package's `prepare`. */
type Marked = PreparedContext & { [PREPARED_HERE]?: true };

/** What planning a request needs of the library that asks for it. */
export type PrepareContext = {
  /**
   * The caller of this call, from the options it was given: its owner and scope, checked against
   * `rules`. Throws a TypeError for options the library does not accept.
   */
  callerOf(access: AccessOptions | undefined): Caller;
  /** The document, when `caller` may use it: one of another owner or scope is missing, not forbidden. */
  metaFor(id: string, caller: Caller): Promise<DocumentMeta | undefined>;
  /** A document ready to read and search, for `caller`. `known` is metadata just read from the store and checked. */
  load(id: string, caller: Caller, known?: DocumentMeta): Promise<DocumentSource | undefined>;
  /** Whether `document`, which a call of `caller` has just read, is still the one the store describes. */
  stillOpened(document: DocumentSource, caller: Caller): Promise<boolean>;
  /** The budget of one request: the library's, with `overrides` in place of its fields. */
  budgetFor(overrides?: Partial<Budget>): Budget;
  /** Whether `view_pages` can show the pages of a document: a PDF whose original is kept, and can be read. */
  viewableMeta(meta: DocumentMeta): boolean;
  /**
   * Whether the original of a document is kept and can be read, whatever its format: a file that may
   * be sent as it is (`nativeDocuments`). Left out: none can. New in 0.99.9.
   */
  originalReadable?(meta: DocumentMeta): boolean;
  /** What the library requires of every call (`requireOwner`, `requireScope`). */
  rules: AccessRules;
};

type Size = { tokens: number; bytes: number };

/**
 * How the text of a document sent whole is given (`numberInline`, `inlineTables`), the files
 * that may go as they are (`nativeDocuments`, since 0.99.9), and the prompt units of the question
 * (the internal `UNITS` option, src/units.ts, since 0.99.16).
 */
type Shape = { numbered: boolean; tables: boolean; native?: NativeDocumentsPlan; units: Units; card?: { hook: CardHook; signal: AbortSignal } };

/**
 * The prompt text of a document, and, for one sent whole, whether the tools can count its tables,
 * the size of its numbered text with 200 bytes for its frame (`numberInline`), and, with
 * `nativeDocuments`, whether its pages show what its text cannot and it has no table to count;
 * for a card, whether its hook changed it (`onCard`, since 0.99.16).
 */
type Rendered = { text: string; toolable: boolean; size?: Size; visual?: boolean; redacted?: true; card?: CardSource };

/** What a card is written from, once its hook had its say: so that it can be written shorter (u9, E4) without asking the hook again. */
type CardSource = { meta: DocumentMeta; parts: CardParts; viewable: boolean; wholeRead: WholeRead };

/**
 * What a document contributes to the prompt: its text, or its card. Undefined when it is gone
 * by now. A copy found to disagree with the store is opened again once.
 */
async function block(context: PrepareContext, id: string, meta: DocumentMeta, caller: Caller, whole: boolean, viewable: boolean, wholeRead: WholeRead, shape: Shape): Promise<Rendered | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const document = await context.load(id, caller, attempt === 0 ? meta : undefined);
    if (!document) return undefined;
    let rendered: Rendered | undefined;
    let parts: CardParts | undefined;
    try {
      if (whole) {
        const text = await document.readText();
        // Numbered, or for a workbook with u2 on, its rows without "N|" (decision 57).
        const numbered = shape.numbered ? inlineText(document.meta, text, shape.units) : undefined;
        // A table the tools count has its document_id in its frame: the tools take it.
        const toolable = shape.tables && isToolable(document.meta.format, text);
        rendered = {
          text: renderInline(document.meta, numbered ?? text, toolable, shape.units),
          toolable,
          ...(numbered !== undefined ? { size: { tokens: estimateTokens(numbered), bytes: jsonBytes(numbered) + 200 } } : {}),
          // Never a file with a table the tools count: it is counted from its text.
          ...(shape.native ? { visual: visualFile(document.meta, text) && !isToolable(document.meta.format, text) } : {}),
        };
      } else {
        parts = cardParts(document.meta, await document.readLines(1, CARD_LINES), shape.units);
      }
    } catch (error) {
      // The text is gone while its metadata is still there (removed outside the library): the
      // same as missing. It was a plain Error, which failed the whole question.
      if (error instanceof DocumentGoneError) return undefined;
      if (document.broken) continue;
      // Deleted between the look-up and the read: the same as missing.
      if (!await context.metaFor(id, caller)) return undefined;
      throw error;
    }
    if (parts) {
      const plain = renderCard(document.meta, parts, viewable, wholeRead, shape.units);
      rendered = { text: plain, toolable: false, card: { meta: document.meta, parts, viewable, wholeRead } };
      // The card's parts go through the application's hook (CARD-HOOK, since 0.99.16). What it
      // throws fails the call. A card it changed marks its document redacted for its sources.
      if (shape.card) {
        const hooked = await cardThroughHook(shape.card.hook, document.meta, parts, shape.units, { ...(caller.owner !== undefined ? { owner: caller.owner } : {}), ...(caller.scope !== undefined ? { scope: caller.scope } : {}), signal: shape.card.signal });
        const text = hooked.verdict ? renderCard(document.meta, hooked.parts, viewable, wholeRead, shape.units) : plain;
        rendered = { text, toolable: false, ...(text !== plain ? { redacted: true as const } : {}), card: { meta: document.meta, parts: hooked.parts, viewable, wholeRead } };
      }
    }
    return await context.stillOpened(document, caller) ? rendered : undefined;
  }
  return undefined;
}

/** `nativeDocuments` checked: undefined, or a plan of formats with numbers above 0 (0.99.9). */
function nativePlanOf(given: unknown): NativeDocumentsPlan | undefined {
  if (given === undefined) return undefined;
  const { formats, maxFileBytes, maxPages, pageTokens } = (given ?? {}) as Partial<Record<keyof NativeDocumentsPlan, unknown>>;
  const above0 = (value: unknown) => typeof value === "number" && value > 0;
  if (!Array.isArray(formats) || !above0(maxFileBytes) || !above0(maxPages) || !above0(pageTokens)) {
    throw new TypeError(`PrepareOptions.nativeDocuments must be { formats, maxFileBytes, maxPages, pageTokens } with numbers above 0 (got ${JSON.stringify(given) ?? typeof given}).`);
  }
  return given as NativeDocumentsPlan;
}

/** The options of 0.10.0 that shape the text, `nativeDocuments` of 0.99.9, and the units of 0.99.16, checked. */
function shapeOf(options: PrepareOptions | undefined): Shape {
  const numbered: unknown = options?.numberInline;
  if (numbered !== undefined && typeof numbered !== "boolean") throw new TypeError(`PrepareOptions.numberInline must be true or false (got ${typeof numbered}).`);
  const tables: unknown = options?.inlineTables;
  if (tables !== undefined && tables !== "tools" && tables !== "text") throw new TypeError(`PrepareOptions.inlineTables must be "tools" or "text" (got ${JSON.stringify(tables) ?? String(tables)}).`);
  const native = nativePlanOf(options?.nativeDocuments);
  const hook = checkedCardHook(options?.onCard);
  // The hook's signal: the call's, or one that never aborts.
  const card = hook ? { hook, signal: options?.signal ?? new AbortController().signal } : undefined;
  return { numbered: numbered === true, tables: tables === "tools", ...(native ? { native } : {}), units: unitsOf(options), ...(card ? { card } : {}) };
}

/**
 * u9 (E4): the size of the tool guide and the declarations of a question with these documents
 * searched: the guide as written for them, the declarations of every tool they may get. Before the
 * plan, every document is counted as searched: a size no plan of them passes.
 */
function toolsSize(documents: DocumentMeta[], viewable: DocumentMeta[], wholeReads: boolean, units: Units): Size {
  const guide = documentToolsInstruction(documents, viewable, wholeReads, units);
  const names = ["search_document", "read_document", "get_document_overview", "aggregate_table", ...(wholeReads ? ["analyze_whole_document" as const] : []), ...(viewable.length > 0 ? ["view_pages" as const] : [])] as const;
  const declared = JSON.stringify(declarationsFor([...names]));
  return { tokens: estimateTokens(guide) + estimateTokens(declared), bytes: jsonBytes(guide) + declared.length };
}

/**
 * u9 (E4): the size of the card of `meta` before its first lines are read, for planning: the card
 * without them, and its first lines from the document's own characters a line (at most a card's
 * 300 characters a line, with their numbers). The card hook can only make it smaller.
 */
function cardEstimate(meta: DocumentMeta, viewable: boolean, wholeRead: WholeRead, units: Units): Size {
  const card = renderCard(meta, { head: "", outline: meta.outline, ...(meta.logProfile ? { logProfile: meta.logProfile } : {}), ...(meta.tableProfile ? { tableProfile: meta.tableProfile } : {}) }, viewable, wholeRead, units);
  const lines = Math.min(CARD_LINES, Math.max(0, meta.lines));
  const perLine = Math.min(CARD_HEAD_CHARACTERS, meta.lines > 0 ? meta.characters / meta.lines : 0) + 10;
  const perToken = meta.estimatedTokens > 0 ? Math.min(4, Math.max(0.8, meta.characters / meta.estimatedTokens)) : 2;
  return { tokens: estimateTokens(card) + Math.ceil((lines * perLine) / perToken), bytes: jsonBytes(card) + Math.ceil(lines * perLine * 3) };
}

const sum = (sizes: Iterable<Size>): Size => {
  const total = { tokens: 0, bytes: 0 };
  for (const size of sizes) {
    total.tokens += size.tokens;
    total.bytes += size.bytes;
  }
  return total;
};

/** How many times planning is made again when the request it planned does not fit. */
const MOST_EXTRA_PLANS = 6;

/**
 * How many documents of a request are looked up, or read, at once (since 0.99.13): one after
 * another, 20 files took 40 store round trips before the first model request.
 */
const READS_AT_ONCE = 8;

/**
 * `read` for each index from 0 to `count`, `READS_AT_ONCE` at a time, with the results in index
 * order, whatever order they come in: what is planned, and so the request, is the same as when they
 * were read one after another. A read that throws starts no other: the reads under way are waited
 * for, and the error of the first document that failed is thrown, the one that failed the reads one
 * after another.
 */
async function inOrder<T>(count: number, read: (index: number) => Promise<T>): Promise<T[]> {
  const results = new Array<T>(count);
  const errors = new Map<number, unknown>();
  let next = 0;
  const worker = async () => {
    while (next < count && errors.size === 0) {
      const index = next++;
      try {
        results[index] = await read(index);
      } catch (error) {
        errors.set(index, error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(READS_AT_ONCE, count) }, worker));
  if (errors.size > 0) throw errors.get(Math.min(...errors.keys()));
  return results;
}

/**
 * A plan and what goes with it. With `nativeDocuments`, also what choosing the files sent as they
 * are needs, which the result leaves out: the documents sent whole that are visual, the size of the
 * cards, and whether the instruction names a whole-file read.
 */
type Planned = Omit<PreparedContext, "missing"> & { visual?: Set<string>; cards?: Size; wholeReads?: boolean; redactedCards?: string[] };

/**
 * Plans one model request (`LargeFiles.prepare`): which documents go in whole and which become
 * searchable cards. `base` is the size of everything else in the request. `options` is what the
 * caller gave `prepare`, passed on whole.
 *
 * The options new in 0.10.0: `numberInline` numbers the lines of the documents sent whole, and
 * plans them by that size; `inlineTables: "tools"` lists in `toolable` those whose tables the tools
 * can count. Without them, the blocks, the instruction and the plan are those of 0.9. The result
 * always has the mark of this package (`PREPARED_HERE`).
 */
export async function prepareDocuments(context: PrepareContext, ids: string[], base: { tokens: number; bytes: number }, options?: PrepareOptions): Promise<PreparedContext> {
  const caller = context.callerOf(options);
  const budget = context.budgetFor(options?.budget);
  const analysis = options?.wholeDocumentAnalysis !== false;
  const shape = shapeOf(options);
  const unique = [...new Set(ids)];
  let documents: DocumentMeta[] = [];
  const missing: string[] = [];
  // A document of another owner or scope is reported as missing, not as forbidden, and is not
  // read at all. Looked up a few at a time since 0.99.13, and taken in the order asked for.
  const looked = await inOrder(unique.length, (index) => context.metaFor(unique[index]!, caller));
  for (const [index, meta] of looked.entries()) {
    if (meta) documents.push(meta);
    else missing.push(unique[index]!);
  }
  // Pages can be shown for a PDF whose file is kept, whether its text is in the prompt or searched.
  const viewableOf = () => (options?.viewPages ? documents.filter((meta) => context.viewableMeta(meta)) : []);
  // With `numberInline`, the blocks read so far, by kind and ID: a plan made again reads each
  // block once. Without it, the reads of 0.9.
  const read = shape.numbered ? new Map<string, Rendered>() : undefined;
  const render = async (meta: DocumentMeta, whole: boolean, viewable: boolean): Promise<Rendered | undefined> => {
    const key = `${whole ? "whole" : "card"} ${meta.id}`;
    const known = read?.get(key);
    if (known) return known;
    const wholeRead = !analysis ? "not_offered" : canBeReadWhole(meta, budget) ? "offered" : "too_large";
    const rendered = await block(context, meta.id, meta, caller, whole, viewable, wholeRead, shape);
    if (rendered) read?.set(key, rendered);
    return rendered;
  };
  // What the request may hold of the documents.
  const limit: Size = {
    tokens: budget.contextTokens - budget.reservedTokens - base.tokens,
    bytes: budget.maxRequestBytes - REQUEST_BYTES_MARGIN - base.bytes,
  };
  // With `numberInline`, the size of the numbered text of each document read whole so far.
  const measured = new Map<string, Size>();
  /** How far a plan is over the room it has: 0 when it fits. */
  const excessOf = (planned: Planned): number => {
    const whole = { tokens: planned.plan.inlineTokens, bytes: planned.plan.inlineBytes };
    const tokens = Math.max(0, whole.tokens - limit.tokens, whole.tokens - budget.inlineTokens);
    const bytes = Math.max(0, whole.bytes - limit.bytes);
    return tokens / Math.max(1, budget.contextTokens) + bytes / Math.max(1, budget.maxRequestBytes);
  };
  /**
   * The files sent as they are (`nativeDocuments`): the documents sent whole that may go, in plan
   * order, each while its pages and its bytes fit in what the plan leaves of the room. They are left
   * out of `viewable`, and the instruction is written again without them.
   */
  const withNative = (planned: Planned, native: NativeDocumentsPlan): Planned & { native: DocumentMeta[] } => {
    const cards = planned.cards ?? { tokens: 0, bytes: 0 };
    const room = { tokens: limit.tokens - planned.plan.inlineTokens - cards.tokens, bytes: limit.bytes - planned.plan.inlineBytes - cards.bytes };
    const taken: DocumentMeta[] = [];
    for (const meta of planned.plan.inline) {
      const eligible = native.formats.includes(meta.format as NativeDocumentsPlan["formats"][number]) && planned.visual?.has(meta.id) === true
        && context.originalReadable?.(meta) === true && meta.bytes <= native.maxFileBytes
        && typeof meta.pages === "number" && meta.pages >= 1 && meta.pages <= native.maxPages;
      if (!eligible) continue;
      const size = { tokens: meta.pages! * native.pageTokens, bytes: Math.ceil(meta.bytes / 3) * 4 + 512 };
      if (size.tokens > room.tokens || size.bytes > room.bytes) continue;
      room.tokens -= size.tokens;
      room.bytes -= size.bytes;
      taken.push(meta);
    }
    if (taken.length === 0) return { ...planned, native: taken };
    const sent = new Set(taken.map((meta) => meta.id));
    const viewable = planned.viewable.filter((meta) => !sent.has(meta.id));
    return { ...planned, viewable, instruction: documentToolsInstruction(planned.plan.searchable, viewable, planned.wholeReads === true, shape.units, planned.plan.inline), native: taken };
  };
  const finish = (given: Planned): Marked => {
    const { plan, blocks, instruction, viewable, toolable, native, redactedCards } = shape.native ? withNative(given, shape.native) : given;
    return {
      plan,
      blocks,
      instruction,
      missing,
      viewable,
      ...(toolable ? { toolable } : {}),
      ...(native ? { native } : {}),
      // The cards a hook changed (CARD-HOOK, since 0.99.16), for the sources of the question.
      ...(redactedCards && redactedCards.length > 0 ? { [CARDS_REDACTED]: redactedCards } : {}),
      [PREPARED_HERE]: true,
    };
  };
  let extraPlans = 0;
  let best: { planned: Planned; excess: number } | undefined;
  // u9 (E4, since 0.99.17): the cards, the tool guide and the declarations are counted in the plan.
  const cardsCounted = shape.numbered && shape.units.u9;
  // Planning needs only the metadata. The text is read for the documents sent whole, and the
  // first lines for the others. One that is gone by then is missing, and the plan is made again.
  for (;;) {
    const tools = cardsCounted ? toolsSize(documents, viewableOf(), analysis, shape.units) : undefined;
    const plan = planDocuments(documents, budget, tools ? { tokens: base.tokens + tools.tokens, bytes: base.bytes + tools.bytes } : base, {
      numbered: shape.numbered,
      ...(measured.size > 0 ? { measured } : {}),
      ...(cardsCounted ? { cardSizes: new Map(documents.map((meta) => [meta.id, cardEstimate(meta, viewableOf().includes(meta), !analysis ? "not_offered" : canBeReadWhole(meta, budget) ? "offered" : "too_large", shape.units)])) } : {}),
    });
    const inline = new Set(plan.inline.map((meta) => meta.id));
    const viewable = viewableOf();
    const shown = new Set(viewable.map((meta) => meta.id));
    const blocks = new Map<string, string>();
    const toolableIds = new Set<string>();
    const visual = new Set<string>();
    const cards: Size = { tokens: 0, bytes: 0 };
    const gone: string[] = [];
    const redactedCards: string[] = [];
    // The blocks are read a few at a time since 0.99.13, and taken in the order of the documents.
    const renders = await inOrder(documents.length, (index) => render(documents[index]!, inline.has(documents[index]!.id), shown.has(documents[index]!.id)));
    for (const [index, meta] of documents.entries()) {
      const whole = inline.has(meta.id);
      const rendered = renders[index];
      if (rendered === undefined) {
        gone.push(meta.id);
        continue;
      }
      blocks.set(meta.id, rendered.text);
      if (whole && rendered.toolable) toolableIds.add(meta.id);
      if (whole && rendered.size) measured.set(meta.id, rendered.size);
      if (whole && rendered.visual) visual.add(meta.id);
      if (!whole && rendered.redacted) redactedCards.push(meta.id);
      if (!whole && shape.native) {
        cards.tokens += estimateTokens(rendered.text);
        cards.bytes += jsonBytes(rendered.text);
      }
    }
    if (gone.length > 0) {
      missing.push(...gone);
      documents = documents.filter((meta) => !gone.includes(meta.id));
      best = undefined;
      continue;
    }
    // A whole-document read is named only when the tools have it, and one of the files is
    // small enough for it.
    const wholeReads = analysis && plan.searchable.some((meta) => canBeReadWhole(meta, budget));
    // u9 (E4): cards that do not fit with the rest of the request are written shorter, in steps,
    // from what their hook returned (it is not asked again); even the shortest that do not fit the
    // request at all are an error, before any request is sent.
    if (cardsCounted) {
      const instruction = documentToolsInstruction(plan.searchable, viewable, wholeReads, shape.units, plan.inline);
      const whole = shape.numbered ? sum(plan.inline.map((meta) => inlineSize(meta, true, measured.get(meta.id)))) : { tokens: plan.inlineTokens, bytes: plan.inlineBytes };
      const fixed = base.tokens + whole.tokens + estimateTokens(instruction) + toolsSize(plan.searchable, viewable, wholeReads, shape.units).tokens;
      const searched = plan.searchable.flatMap((meta) => {
        const card = renders[documents.indexOf(meta)]?.card;
        return card ? [{ id: meta.id, card }] : [];
      });
      const cardsTokens = () => searched.reduce((total, { id }) => total + estimateTokens(blocks.get(id) ?? ""), 0);
      const room = budget.contextTokens - budget.reservedTokens;
      for (const caps of CARD_STEPS.slice(1)) {
        if (fixed + cardsTokens() <= room) break;
        for (const { id, card } of searched) blocks.set(id, renderCard(card.meta, card.parts, card.viewable, card.wholeRead, shape.units, caps));
      }
      // Only the cards' doing: a request too large without them (stored rounds, a system text) is
      // left to the question's own shortening, and to the provider, as before.
      const most = budget.contextTokens - Math.floor(budget.reservedTokens / 2);
      if (fixed <= most && fixed + cardsTokens() > most) {
        const count = (value: number) => Math.round(value).toLocaleString("en-US");
        throw new CardsTooLargeError(`${searched.length.toLocaleString("en-US")} files' cards need about ${count(cardsTokens())} tokens even at their shortest, and the request has room for ${count(most - fixed)}: ask about fewer files at once.`);
      }
      if (shape.native) {
        cards.tokens = cardsTokens();
        cards.bytes = searched.reduce((total, { id }) => total + jsonBytes(blocks.get(id) ?? ""), 0);
      }
    }
    const toolable = shape.tables ? plan.inline.filter((meta) => toolableIds.has(meta.id)) : undefined;
    // The numbered text is counted as it was measured, where that is larger than its estimate.
    const counted = shape.numbered ? sum(plan.inline.map((meta) => inlineSize(meta, true, measured.get(meta.id)))) : undefined;
    const planned: Planned = {
      plan: counted ? { ...plan, inlineTokens: counted.tokens, inlineBytes: counted.bytes } : plan,
      blocks,
      instruction: documentToolsInstruction(plan.searchable, viewable, wholeReads, shape.units, plan.inline),
      viewable,
      ...(toolable ? { toolable } : {}),
      ...(shape.native ? { visual, cards, wholeReads } : {}),
      ...(redactedCards.length > 0 ? { redactedCards } : {}),
    };
    // Without `numberInline`, the plan of 0.9: the cards are the caller's to count.
    if (!shape.numbered) return finish(planned);
    // A plan that does not fit is made again with the numbered text as measured. A plan made
    // again that is no nearer to fitting is not used, and the nearest is.
    const excess = excessOf(planned);
    if (excess === 0) return finish(planned);
    if (best && excess >= best.excess) return finish(best.planned);
    best = { planned, excess };
    if (extraPlans >= MOST_EXTRA_PLANS) return finish(planned);
    extraPlans++;
  }
}
