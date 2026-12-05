// How large a request of a question is (`askWithFiles`), in the library's estimate of tokens and
// in bytes: its turns of text, its tool rounds, its files and the pages it was shown. It stood in
// src/ask.ts until `ask()` was split into units (0.99.17); the code is the one that stood there.
import type { ModelMessage, ModelToolRound } from "./model.js";
import { estimateTokens, jsonBytes } from "./text.js";
import type { ToolFile, ToolResult } from "./types.js";

export type Size = { tokens: number; bytes: number };

export const isRound = (message: ModelMessage): message is ModelToolRound => message.role === "tools";
/** The bytes a file takes in a request: base64, and what frames it. */
export const fileBytes = (file: ToolFile): number => Math.ceil(file.bytes.length / 3) * 4 + 512;

/** How many pages a `view_pages` result showed: its `pages` is "12" or "12-14". */
export function pagesShown(result: ToolResult): number {
  const [first, last] = String(result.pages ?? "").split("-").map(Number);
  return Number.isFinite(first) ? (Number.isFinite(last) ? last! - first! + 1 : 1) : 0;
}

/** The size of the turns of text, and of the system instruction, with a margin for what frames them. */
export function textSize(messages: ModelMessage[], system: string | undefined): Size {
  let tokens = estimateTokens(system ?? "") + 2_000;
  let bytes = jsonBytes(system ?? "") + 8_000;
  for (const message of messages) {
    if (isRound(message)) continue;
    for (const part of message.parts) {
      if (typeof part.text === "string") {
        tokens += estimateTokens(part.text);
        // A part in the provider's own form is sent whole: its text, and what is next to it (a
        // thought signature), or the call that the text stands for.
        bytes += part.native === undefined ? jsonBytes(part.text) : Math.max(jsonBytes(part.text), (JSON.stringify(part.native) ?? "").length);
      } else {
        const size = (JSON.stringify(part.native) ?? "").length;
        bytes += size;
        // Media: about 258 tokens per image or PDF page; ~4 tokens/KB is a cautious stand-in.
        tokens += Math.ceil(size / 256);
      }
    }
    // Files of the turn (0.99.9): their base64, and the same stand-in for their tokens.
    for (const file of message.files ?? []) {
      const size = Math.ceil(file.bytes.length / 3) * 4;
      bytes += size + 512;
      tokens += Math.ceil(size / 256);
    }
  }
  return { tokens, bytes };
}

/** Keeps count of how large the request is, in the library's estimate of tokens and in bytes. */
export class RequestMeter {
  /** Everything that does not change during the question: the conversation as asked, the documents, the tool list. */
  fixed: Size = { tokens: 0, bytes: 0 };
  private readonly sizes = new WeakMap<ModelToolRound, Size>();
  private readonly results = new WeakMap<ToolResult, Size>();
  /** How much larger the provider counted the last request than the estimate did. Never below 1. */
  private factor = 1;
  /** The least `factor` may be for the rest of the question: what a request refused as too large showed. */
  private floor = 1;

  constructor(private readonly pageTokens: number) {}

  private round(round: ModelToolRound): Size {
    const known = this.sizes.get(round);
    if (known) return known;
    let tokens = 0;
    let bytes = round.raw === undefined ? 0 : (JSON.stringify(round.raw) ?? "").length;
    for (const call of round.calls) {
      const sent = `${call.name}${JSON.stringify(call.args)}`;
      tokens += estimateTokens(sent) + 8;
      if (round.raw === undefined) bytes += Buffer.byteLength(sent) + 64;
    }
    for (const answer of round.answers) {
      // A result's own size is kept: a round shortened one result at a time counts the others once.
      let own = this.results.get(answer.result);
      if (!own) {
        const sent = JSON.stringify(answer.result);
        own = { tokens: estimateTokens(sent) + 8, bytes: Buffer.byteLength(sent) + 96 };
        this.results.set(answer.result, own);
      }
      tokens += own.tokens;
      bytes += own.bytes;
      for (const file of answer.files ?? []) bytes += Math.ceil(file.bytes.length / 3) * 4 + 512;
      if (answer.files?.length) tokens += pagesShown(answer.result) * this.pageTokens;
    }
    const size = { tokens, bytes };
    this.sizes.set(round, size);
    return size;
  }

  /** The size of the tool rounds among these messages. */
  rounds(messages: ModelMessage[]): Size {
    const sum = { tokens: 0, bytes: 0 };
    for (const message of messages) {
      if (!isRound(message)) continue;
      const size = this.round(message);
      sum.tokens += size.tokens;
      sum.bytes += size.bytes;
    }
    return sum;
  }

  /** The estimate for a request with these messages, as it is. */
  estimate(messages: ModelMessage[]): Size {
    const rounds = this.rounds(messages);
    return { tokens: this.fixed.tokens + rounds.tokens, bytes: this.fixed.bytes + rounds.bytes };
  }

  /** `tokens` of the estimate raised as `current` raises them (E2, since 0.99.17). */
  scaled(tokens: number): number {
    return Math.ceil(tokens * this.factor);
  }

  /** The same, raised by what the provider's own count of an earlier request showed. */
  current(messages: ModelMessage[]): Size {
    const size = this.estimate(messages);
    return { tokens: Math.ceil(size.tokens * this.factor), bytes: size.bytes };
  }

  /**
   * Takes note of what the provider counted for a request that was estimated at `estimated` tokens.
   * A report raises the estimate up to twice; it never lowers it below what a refusal showed.
   */
  observe(estimated: number, counted: number | undefined): void {
    if (!(estimated > 0 && typeof counted === "number" && counted > 0)) return;
    this.factor = Math.max(this.floor, Math.min(2, Math.max(1, counted / estimated)));
  }

  /**
   * Takes note of a request the provider refused as too large: it counted `counted` tokens (in the
   * library's tokens by the model's scale) of one estimated at `estimated`, or, when it did not say,
   * a quarter more than the estimate. Unlike `observe`, nothing caps it at twice the estimate: the
   * refusal is the provider's word that the estimate was too low, and it holds for the rest of the
   * question: a later report does not take it back.
   */
  overflowed(estimated: number, counted: number | undefined): void {
    const ratio = estimated > 0 && typeof counted === "number" && counted > 0 ? counted / estimated : this.factor * 1.25;
    this.factor = Math.min(8, Math.max(this.factor, ratio));
    this.floor = this.factor;
  }
}
