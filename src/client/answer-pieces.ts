// An answer cut into what a page draws: its text, and a chip where each citation stood
// (0.99.19). A page wrote this cut by hand from `anchor.at`, and got it wrong at the edges: two
// chips at one place, a chip past the end of text that is still streaming, a token whose
// `citation` event has not come yet. Browser-safe: types, and the two token characters.
import { TOKEN_CLOSE, TOKEN_OPEN } from "../citation-tokens.js";
import type { CitationAnchor, CitedSource } from "../sources.js";

/**
 * A chip of an answer: where it goes in the shown text, and the sources it opens, in the order the
 * model cited them. `RunView.citations` holds these while a question runs, and `citationsOf` makes
 * them from a result. New in 0.99.19.
 */
export type AnswerCitation = { anchor: CitationAnchor; sources: CitedSource[] };

/**
 * A piece of an answer, in order: text as it is, or a chip by its number in the answer
 * (`CitationAnchor.label`, 1 for the first). `citation` is absent only for a token whose chip is
 * not known yet: while an answer streams with `citationMarkers: "token"`, the text of a line comes
 * before the `citation` events of its chips. Draw the number, and the card when it comes.
 * New in 0.99.19.
 */
export type AnswerPiece = { text: string } | { label: number; citation?: AnswerCitation };

/**
 * The chips of a stored answer: each anchor of a result with the sources it opens, as
 * `RunView.citations` has them. For a chat opened again from what the server kept
 * (`result.anchors` and `result.sources`), with their quotes or without. A source key that the
 * result does not hold is left out of its chip. New in 0.99.19.
 */
export function citationsOf(result: { anchors?: readonly CitationAnchor[] | undefined; sources?: ReadonlyArray<CitedSource | Omit<CitedSource, "quote">> | undefined }): AnswerCitation[] {
  const sources = new Map((result?.sources ?? []).map((source) => [source.key, source as CitedSource]));
  return (result?.anchors ?? []).map((anchor) => ({ anchor, sources: anchor.sources.flatMap((key) => (sources.has(key) ? [sources.get(key)!] : [])) }));
}

/**
 * The shown text of an answer (`AskResult.text`, `RunView.text`) cut at its chips, for a page
 * that shows the text as it is: `citationMarkers: "remove"`, and no Markdown. Chips at one place
 * keep their order, and a chip past the end of the text so far goes at its end. A page that
 * renders Markdown asks with `"token"` and uses `tokenPieces`: text cut here in the middle of a
 * list or of bold text no longer renders. New in 0.99.19.
 */
export function answerPieces(text: string, citations: readonly AnswerCitation[]): AnswerPiece[] {
  const shown = typeof text === "string" ? text : "";
  const sorted = [...(citations ?? [])].map((citation, order) => ({ citation, order })).sort((left, right) => left.citation.anchor.at - right.citation.anchor.at || left.order - right.order);
  const pieces: AnswerPiece[] = [];
  let from = 0;
  for (const { citation } of sorted) {
    const at = Math.max(from, Math.min(shown.length, Math.trunc(citation.anchor.at)));
    if (at > from) pieces.push({ text: shown.slice(from, at) });
    pieces.push({ label: citation.anchor.label, citation });
    from = at;
  }
  if (from < shown.length) pieces.push({ text: shown.slice(from) });
  return pieces;
}

/** A token of `citationMarkers: "token"`: the label between U+27E6 and U+27E7. */
const TOKEN = new RegExp(`${TOKEN_OPEN}(\\d{1,6})${TOKEN_CLOSE}`, "gu");

/**
 * A text that holds tokens ("הקנס 30 ש״ח⟦1⟧.") cut at them, for a page that renders Markdown:
 * ask with `citationMarkers: "token"` (or put the tokens in with `insertCitationTokens`), render
 * the Markdown, and pass each piece of rendered text through this, so that a chip stands where
 * its token was. A token of a chip that `citations` does not hold gives a piece with its label
 * and no `citation`. New in 0.99.19.
 */
export function tokenPieces(text: string, citations: readonly AnswerCitation[] = []): AnswerPiece[] {
  const shown = typeof text === "string" ? text : "";
  const byLabel = new Map((citations ?? []).map((citation) => [citation.anchor.label, citation]));
  const pieces: AnswerPiece[] = [];
  let from = 0;
  for (const found of shown.matchAll(TOKEN)) {
    if (found.index > from) pieces.push({ text: shown.slice(from, found.index) });
    const label = Number(found[1]);
    const citation = byLabel.get(label);
    pieces.push({ label, ...(citation ? { citation } : {}) });
    from = found.index + found[0].length;
  }
  if (from < shown.length) pieces.push({ text: shown.slice(from) });
  return pieces;
}
