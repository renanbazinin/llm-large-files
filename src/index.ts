// Core: provider-neutral. The tool loop is `askWithFiles`, and a model provider is an adapter:
// "llm-large-files/gemini", "llm-large-files/openai", "llm-large-files/anthropic", or your own.
// Node HTTP handlers are in "llm-large-files/node".
export { createLargeFiles, DEFAULT_CACHE_BYTES, DEFAULT_INGEST_TIMEOUT_MS, DEFAULT_MAX_PDF_PAGES, DEFAULT_MAX_TEXT_BYTES, DEFAULT_WHOLE_DOCUMENT_BYTES, isDocumentId, MAX_APP_DATA_BYTES, MAX_PREVIEW_BYTES, MAX_PREVIEW_LINES, NEVER_EXPIRES, toDocumentSummary } from "./library.js";
export type { AccessOptions, CreatedLargeFiles, IngestFromSource, IngestInput, IngestSource, LargeFiles, LargeFilesOptions, LargeFilesStats, OriginalReadContext, OriginalsReader, PrepareOptions, PreviewContext, PreviewHook, PreviewLines, ReadLinesOptions, ReadLinesResult, ToolOptions } from "./library.js";
export { DEFAULT_BUDGET, resolveBudget } from "./budget.js";
export type { ModelLimits } from "./budget.js";
export { boundHistory } from "./history-bound.js";
export { askStream, askWithFiles, compactToolTurns, DEFAULT_INPUT_TOKENS, EXPLORER_INSTRUCTION, FINAL_ANSWER_AFTER_PAGES, FINAL_ANSWER_REQUEST, FINAL_ANSWER_WITHOUT_TOOLS, partialResultOf } from "./ask.js";
export type { AskLimits, AskOptions, AskResult, CardContext, MissingDocumentsAction, MissingDocumentsContext, ToolResultContext, ToolResultVerdict } from "./ask.js";
export { assistantTurnOf, pruneSources, pruneToolTurns } from "./history.js";
export type { AssistantTurnRecord, AssistantTurnOptions, RemovedSource } from "./history.js";
export { QUESTION_ID_PATTERN } from "./question-id.js";
export { createQuestionRegistry } from "./questions.js";
export type { QuestionAskOptions, QuestionRegistry, QuestionRegistryOptions, QuestionRegistryStats } from "./questions.js";
export * from "./answer-info.js";
export * from "./citations.js";
export { insertCitationTokens } from "./citation-tokens.js";
export { describeLocator } from "./describe-locator.js";
export type { CitationAnchor, CitationMarkers, CitedSource, LineTalk, SourceBasis, SourceLocator, SourceSeen, SourcesMode } from "./sources.js";
export { classifyModelError, DocumentsNotFoundError, errorKindOf, ModelRequestError, TOOL_TURN_VERSION, UsageMeter } from "./model.js";
export type {
  ChatMessage,
  ModelErrorClass,
  ModelErrorKind,
  ChatTurn,
  ModelAdapter,
  ModelCapabilities,
  ModelMessage,
  ModelPart,
  ModelReply,
  ModelRequest,
  ModelTextMessage,
  ModelToolRound,
  ModelUsage,
  SendHooks,
  ToolAnswer,
  ToolCall,
  ToolTurn,
  UsageTotals,
} from "./model.js";
export { eventStream, newRunId } from "./events.js";
export type {
  AskEvent,
  DocumentRef,
  EventBase,
  EventError,
  EventResult,
  EventStream,
  IngestEvent,
  IngestStage,
  LibraryEvent,
  NoticeCode,
  NoticeDisplay,
  RequestPurpose,
  RequestRole,
  ToolOutcome,
} from "./events.js";
export { evidenceOf, mergeRanges, stubResult } from "./evidence.js";
export type { Evidence, NumberRange, RefusedRead } from "./evidence.js";
// The audit record of an answer: what was read, what was refused, what is cited, with no document text (0.99.18).
export { auditRecordOf } from "./audit.js";
export type { AuditRecord, AuditSource } from "./audit.js";
export { isRetryableStatus, retryAfterMs, withRetry } from "./retry.js";
export type { RetryNotice, RetryOptions } from "./retry.js";
export { parseSseJson, SseEventTooLongError } from "./sse.js";
export type { SseHooks } from "./sse.js";
export { createOutputLimits } from "./output-limit.js";
export type { OutputLimits } from "./output-limit.js";
export { DEFAULT_FIRST_BYTE_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS } from "./http.js";
export type { HeaderContext, HeaderSource, IdleWaits } from "./http.js";
export { DocumentScopeError, DocumentStoreError, IngestError, ingestErrorCodeOf, QuestionConflictError } from "./errors.js";
export type { DocumentScopeErrorCode, DocumentStoreOperation, IngestErrorCode } from "./errors.js";
export { errorInfoOf } from "./error-info.js";
export type { ErrorCategory, ErrorInfo } from "./error-info.js";
export { APP_DOCUMENT_ID_PATTERN, DOCUMENT_ID_PATTERN, DOCUMENT_META_VERSION, FileDocumentStore, hashedScopeSegment, isSafeScopeSegment, MemoryDocumentStore } from "./stores.js";
export type { FileDocumentScopes, FileDocumentStoreOptions } from "./stores.js";
export { createPdfExtractor, defaultExtractors, detectFormat } from "./extract.js";
export type { PdfExtractorOptions } from "./extract.js";
export { estimateTokens, utf8Bytes, jsonBytes } from "./text.js";
export { declarationsFor, MAX_VIEW_PAGES, MAX_WHOLE_DOCUMENT_READS, REGEX_BUDGET_MS, TOOL_NAMES, toolResultSummary } from "./tools.js";
export { outputSchemaFor, toolSummaryOf } from "./tool-summary.js";
// The state of a running question, built from its events, and the events as a page receives them (0.99.18): also in llm-large-files/client.
export { applyAskEvent, createRunView } from "./client/run-view.js";
export type { RunView, RunViewCall, RunViewNotice } from "./client/run-view.js";
export type { SseAskEvent, SseFinishResult, SsePartialResult } from "./event-visibility.js";
// Tracing: what `AskOptions.withSpan` is given (0.99.18). `otelSpans` is in llm-large-files/otel.
export type { ActiveSpan, SpanInfo, SpanOutcome, WithSpan } from "./spans.js";
export { englishTexts } from "./ui-texts.js";
export { hebrewTexts } from "./ui-texts-he.js";
export { PAGE_IMAGE_SIDE } from "./pdf-images.js";
export { DEFAULT_NATIVE_FILE_BYTES, DEFAULT_NATIVE_PAGES } from "./native.js";
export type * from "./types.js";
