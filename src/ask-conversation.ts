// The conversation of a question (`askWithFiles`) as it is sent, and the room its tool results
// have: what each model gets of it, how much still fits in a request, and how older results are
// made stand-ins when a request would not fit. One of the units `ask()` was split into in
// 0.99.17 (src/ask.ts): the code is the one that stood there.
import type { Carried, QuestionPlan } from "./ask-plan.js";
import { scaleOf } from "./ask-plan.js";
import type { AnswerText } from "./ask-text.js";
import { stubResult } from "./evidence.js";
import { pointerTo, unpointed } from "./history.js";
import { modelErrorOf, type ModelAdapter, type ModelMessage, type ModelRequest, type ModelToolRound, type ToolCall } from "./model.js";
import { REQUEST_BYTES_MARGIN } from "./plan.js";
import { isRound } from "./request-meter.js";
import { shrinkOrder } from "./room.js";
import { stepLine } from "./tools.js";
import type { ToolResult } from "./types.js";

/**
 * Characters of a tool result for each token of room, when the call names no document of the
 * question. Since 0.10.0 a call that names one takes its document's own (`charactersPerToken`).
 */
export const CHARACTERS_PER_TOKEN = 2;

/** Bytes a character of a tool result may take in the request. */
const BYTES_PER_CHARACTER = 3;

/**
 * The conversation of one question: the turns asked, and the tool rounds as the models last had
 * them. `messages` is the plan's own list, changed in place. `step` tells a step of the question.
 */
export function conversation(plan: QuestionPlan, carried: Carried | undefined, step: AnswerText["step"]) {
  const { messages, meter, toolModel, canPoint, canShrink, kept, budget, pageTokens, replyTokens, historyText } = plan;
  /** The step of a question whose older tool results were shortened to make room. */
  const resultsShortened = stepLine(plan.texts.notice({ code: "results_shortened" }));
  // A model turn in its provider's own form goes back only to the adapter it came from. Any other
  // model gets the tool calls alone: a thought signature belongs to the model that wrote it, and
  // an explorer's thoughts and remarks are not what the files say.
  const rawOwner = new WeakMap<ModelToolRound, ModelAdapter>();
  const plain = new WeakMap<ModelToolRound, ModelToolRound>();
  const callsOnly = (round: ModelToolRound): ModelToolRound => {
    let known = plain.get(round);
    if (!known) {
      known = { role: "tools", calls: round.calls, answers: round.answers };
      plain.set(round, known);
    }
    return known;
  };
  /**
   * Turns that hold a note for the model that explores, kept in the conversation because that model
   * may not have it rewritten (see `notedMessages`), with the turn as it was before the note, or
   * undefined for a turn that is only the note. The other model never gets them.
   */
  const notes = new Map<ModelMessage, ModelMessage | undefined>();
  const viewFor = (adapter: ModelAdapter, list: ModelMessage[] = messages): ModelMessage[] => list.flatMap((message): ModelMessage[] => {
    if (adapter !== toolModel && notes.has(message)) {
      const before = notes.get(message);
      return before ? [before] : [];
    }
    return [isRound(message) && message.raw !== undefined && rawOwner.get(message) !== adapter ? callsOnly(message) : message];
  });

  const asked = messages.length;
  /**
   * E2 (decision 91, since 0.99.17): the history part of a request, in the library's estimate: the
   * turns and rounds before the question asked, as they are now (after the history policy, and
   * after any shortening).
   */
  const historyTokens = (): number => historyText + meter.rounds(messages.slice(0, asked)).tokens;

  // Pages the model looks at stay in the request until the question is answered, so they are
  // counted twice: as bytes against the request limit, and as tokens against half of what the
  // budget keeps free for tool results and the answer.
  const { maxRequestBytes, reservedTokens } = budget;
  const bytesKeptFree = Math.max(REQUEST_BYTES_MARGIN, Math.floor(maxRequestBytes / 10));
  let pagesLeft = Math.floor(reservedTokens / 2 / pageTokens);
  // The results of the text tools may fill the context window up to half of what is kept free (the
  // other half is the answer's), and the request up to a small margin. A provider that refuses a
  // request as too large, and names its window, makes it smaller.
  let tokenLimit = budget.contextTokens - Math.floor(reservedTokens / 2);
  const byteLimit = maxRequestBytes - Math.max(32_768, Math.floor(maxRequestBytes / 50));
  /**
   * The tokens of tool results that still fit, with a model turn that is about to be answered, for
   * calls whose results take `rates` tokens a character: within the token limit, and within the
   * bytes of the request for the call that takes the fewest tokens a character.
   */
  const room = (pending: ModelToolRound, rates: number[]): number => {
    const now = meter.current([...messages, pending]);
    const fewest = rates.length > 0 ? Math.min(...rates) : 1 / CHARACTERS_PER_TOKEN;
    return Math.floor(Math.min(tokenLimit - now.tokens, (byteLimit - now.bytes) / BYTES_PER_CHARACTER * fewest));
  };
  /**
   * Makes room (E5, since 0.99.17): results are replaced by short stand-ins that say which lines or
   * pages they showed, in an order, one result at a time: the reads a later read covers, then the
   * oldest results, until `fits`; then, while `lastFits` is given and false, the whole reads the
   * history policy keeps. `keepLast` leaves the last round as it is, and the results its pointers
   * point to. True when anything was shortened.
   */
  const shortenInOrder = (fits: () => boolean, lastFits?: () => boolean, keepLast = false): boolean => {
    const rounds = messages.flatMap((message, index) => (isRound(message) ? [index] : []));
    const before = keepLast ? rounds.at(-1) ?? 0 : messages.length;
    const order = shrinkOrder(messages, before, kept());
    const spared = keepLast ? pointedFrom(rounds.at(-1)) : new Set<ToolResult>();
    const free = order.free.filter((spot) => !spared.has((messages[spot.message] as ModelToolRound).answers[spot.answer]!.result));
    const { guarded } = order;
    let changed = false;
    const shorten = (spots: typeof free, until: () => boolean) => {
      for (const { message: index, answer: position } of spots) {
        if (until()) return;
        const round = messages[index] as ModelToolRound;
        const answer = round.answers[position]!;
        const stub = stubResult(answer.call, answer.result, (answer.files?.length ?? 0) > 0);
        if (!stub) continue;
        const smaller: ModelToolRound = { ...round, answers: round.answers.map((each, at) => (at === position ? { call: answer.call, result: stub } : each)) };
        const owner = rawOwner.get(round);
        if (owner) rawOwner.set(smaller, owner);
        messages[index] = smaller;
        changed = true;
      }
    };
    shorten(free, fits);
    if (lastFits) shorten(guarded, lastFits);
    if (changed) unpoint();
    return changed;
  };
  /** The earlier results the pointers of the round at `index` point to: a kept round still uses them. */
  const pointedFrom = (index: number | undefined): Set<ToolResult> => {
    const used = new Set<ToolResult>();
    const round = index === undefined ? undefined : messages[index];
    if (!round || !isRound(round)) return used;
    for (const pointer of round.answers) {
      if (pointer.result.already_shown !== true) continue;
      messages.slice(0, index).forEach((message, at) => {
        if (!isRound(message)) return;
        for (const answer of message.answers) if (pointerTo(pointer.call, answer, at < asked)) used.add(answer.result);
      });
    }
    return used;
  };

  /**
   * The pointer rule (`unpointed`, src/history.ts since 0.99.17): a pointer whose result is no
   * longer shown in full becomes a stand-in that says so. The rounds it changes take the place of
   * the old ones, with their provider.
   */
  function unpoint(): void {
    unpointed(messages, canPoint, asked).forEach((message, index) => {
      const before = messages[index]!;
      if (message === before) return;
      const owner = rawOwner.get(before as ModelToolRound);
      if (owner) rawOwner.set(message as ModelToolRound, owner);
      messages[index] = message;
    });
  }
  // Rounds of earlier questions are stored as the model last had them: a pointer may have lost its result there.
  unpoint();

  /**
   * After the provider refused `sent` as larger than the model takes: the meter learns what the
   * provider counted, the window it named, and old tool results are shortened until the request
   * fits by the meter's new count. True when anything was shortened, so that sending it again can
   * work. A model whose conversation may only grow (Claude) has nothing shortened.
   */
  const makeRoom = (adapter: ModelAdapter, sent: ModelRequest, error: unknown): boolean => {
    const refused: { limitTokens?: number; requestedTokens?: number } = modelErrorOf(error) ?? {};
    const own = scaleOf(adapter);
    meter.overflowed(meter.estimate(sent.messages).tokens, refused.requestedTokens !== undefined ? refused.requestedTokens / own : undefined);
    if (refused.limitTokens !== undefined) {
      tokenLimit = Math.min(tokenLimit, Math.floor(refused.limitTokens / own) - replyTokens - Math.floor(reservedTokens / 2));
    }
    if (!canShrink) return false;
    const fits = () => meter.current(messages).tokens <= tokenLimit;
    // Until it fits, the kept whole reads only to fit; and something at least: the provider
    // refused what the estimate let through. A last round of this question (what the refused
    // request carried, which the model has not seen) is left while anything else can be shortened,
    // and shortened last of all.
    const before = meter.current(messages).tokens;
    const smaller = () => meter.current(messages).tokens < before;
    const enough = () => smaller() && fits();
    const unseen = messages.findLastIndex(isRound) >= asked;
    const kept = shortenInOrder(enough, enough, unseen);
    return enough() || !unseen ? kept : shortenInOrder(enough, enough) || kept;
  };
  /**
   * Before the first request of the question: when the stored rounds of earlier questions make it
   * larger than the room it has in tokens, their results are shortened as they would be after the
   * provider refused it (`makeRoom`, which counts tokens too), and it is sent shortened, instead of
   * sent to be refused. The rounds are those of earlier questions: nothing of this question has
   * been sent, and a stored round has no thinking in it, so this is done for a model whose
   * conversation may only grow (Claude) too. A question planned again shortens them again, and
   * does not say so twice: its first try's steps already do.
   */
  let firstSent = false;
  const preflight = () => {
    if (firstSent) return;
    firstSent = true;
    const fits = () => meter.current(messages).tokens <= tokenLimit;
    // Only until it fits, the kept whole reads last.
    const shortened = !fits() && shortenInOrder(fits, fits);
    if (shortened && !carried?.steps.includes(resultsShortened)) step(resultsShortened, "results_shortened");
  };
  /** The conversation with a note at its end: in the last user turn, or in one of its own after a tool round. */
  const withNote = (list: ModelMessage[], note: string): ModelMessage[] => {
    const last = list.at(-1);
    // The turn's files (0.99.9) stay with it.
    if (last && !isRound(last) && last.role === "user") return [...list.slice(0, -1), { ...last, parts: [...last.parts, { text: note }] }];
    return [...list, { role: "user", parts: [{ text: note }] }];
  };
  /**
   * The tool request with a note at its end. The note is not kept in the conversation, so that the
   * start of the later requests is the one the provider's cache holds. A model that explores whose
   * conversation may only grow (Claude ties its thinking to the turns it was written after) keeps
   * it: what it thinks next follows the note. The answering model, when it is another, never gets it.
   */
  const notedMessages = (note: string): (() => ModelMessage[]) => {
    if (!toolModel.capabilities.appendOnly) return () => withNote(viewFor(toolModel), note);
    const last = messages.at(-1);
    if (last && !isRound(last) && last.role === "user") {
      const noted: ModelMessage = { ...last, parts: [...last.parts, { text: note }] };
      notes.set(noted, notes.has(last) ? notes.get(last) : last);
      messages[messages.length - 1] = noted;
    } else {
      const noted: ModelMessage = { role: "user", parts: [{ text: note }] };
      notes.set(noted, undefined);
      messages.push(noted);
    }
    return () => viewFor(toolModel);
  };
  /**
   * A pointer for a call whose result is already in the conversation, in full: an earlier result
   * (of this question or of one before it) holds what this one would return. The files do not
   * change, so running it again would only take room.
   */
  const shownBefore = (call: ToolCall): ToolResult | undefined => {
    if (!canPoint) return undefined;
    for (let at = messages.length - 1; at >= 0; at--) {
      const message = messages[at]!;
      if (!isRound(message)) continue;
      // The rounds before `asked` are those of earlier questions, which an older version may have written.
      for (const answer of message.answers) {
        const pointer = pointerTo(call, answer, at < asked);
        if (pointer) return pointer;
      }
    }
    return undefined;
  };

  return {
    messages,
    rawOwner,
    viewFor,
    asked,
    historyTokens,
    room,
    shortenInOrder,
    makeRoom,
    preflight,
    notedMessages,
    shownBefore,
    maxRequestBytes,
    bytesKeptFree,
    /** The pages a look at pages may still show in this question. */
    get pagesLeft() {
      return pagesLeft;
    },
    /** A look showed `pages` pages. */
    tookPages(pages: number) {
      pagesLeft -= pages;
    },
  };
}

/** The conversation of a question, as its other units use it. */
export type Conversation = ReturnType<typeof conversation>;
