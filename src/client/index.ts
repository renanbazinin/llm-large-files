// `llm-large-files/client`: what a page in the browser needs to show an answer and its sources,
// with no Node-only import, so it bundles for the browser. The server's parts (the library, the
// question loop) are not here. New in 0.99.14.
export { readEvents } from "./read-events.js";
export type { ReadEventsOptions } from "./read-events.js";
// The state of a running question, built from its events (0.99.18).
export { applyAskEvent, createRunView } from "./run-view.js";
export type { RunView, RunViewCall, RunViewNotice } from "./run-view.js";
export type { SseAskEvent, SseFinishResult, SsePartialResult } from "../event-visibility.js";
// An answer cut into text and chips, for a page that draws them (0.99.19).
export { answerPieces, citationsOf, tokenPieces } from "./answer-pieces.js";
export type { AnswerCitation, AnswerPiece } from "./answer-pieces.js";
// What a source's hover card says (0.99.19).
export { sourceCard } from "./source-card.js";
export type { SourceCard, SourceCardState } from "./source-card.js";
// The cited lines, from the application's preview route (0.99.19).
export { fetchSourceLines, sourceLinesQuery } from "./source-lines.js";
export type { FetchSourceLinesOptions, SourceLines } from "./source-lines.js";
// The list of sources under an answer (0.99.19).
export { sourcesList } from "./sources-list.js";
export type { SourcesListFile } from "./sources-list.js";
export { insertCitationTokens } from "../citation-tokens.js";
export { describeLocator } from "../describe-locator.js";
export { answerInfoOf } from "../answer-info.js";
export type { AnswerInfo } from "../answer-info.js";
export { errorInfoOf } from "../error-info.js";
export type { ErrorCategory, ErrorInfo } from "../error-info.js";
export type { CitationAnchor, CitationMarkers, CitedSource, LineTalk, SourceBasis, SourceLocator, SourceSeen, SourcesMode } from "../sources.js";
