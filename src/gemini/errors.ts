import { connectionFailure } from "../connection-failure.js";
import { notJsonMessage, unreachableReason, waitText } from "../http.js";
import { ModelRequestError, type ModelReply } from "../model.js";

/**
 * Gemini answered with an HTTP error, or could not be reached (`status` 0).
 *
 * Since 0.99.18 it keeps what Google said of the error besides its message, for your logs:
 * `code`, `details`, and the `reason`, `domain` and `metadata` of the error's
 * `google.rpc.ErrorInfo`. They are Google's words: the metadata of a quota error names the project
 * and the quota. So they are on the error only, never in an event or in `errorInfoOf`.
 */
export class GeminiRequestError extends ModelRequestError {
  /** Gemini's name of the error, a `google.rpc.Code`: "RESOURCE_EXHAUSTED", "INVALID_ARGUMENT"… New in 0.99.18. */
  declare readonly code?: string;
  /**
   * The error's `details` as they came, when they are a list: `google.rpc.ErrorInfo`,
   * `QuotaFailure`, `RetryInfo`, `Help`… each with its `@type`. New in 0.99.18.
   */
  declare readonly details?: unknown[];
  /** The `reason` of the first `google.rpc.ErrorInfo` in `details`: "API_KEY_INVALID", "RATE_LIMIT_EXCEEDED", "SERVICE_DISABLED"… New in 0.99.18. */
  declare readonly reason?: string;
  /** The `domain` of that `ErrorInfo`: "googleapis.com", "aiplatform.googleapis.com"… New in 0.99.18. */
  declare readonly domain?: string;
  /** The `metadata` of that `ErrorInfo`, its text values: the service, the quota, the consumer… New in 0.99.18. */
  declare readonly metadata?: Record<string, string>;

  constructor(message: string, status: number, options: ConstructorParameters<typeof ModelRequestError>[2] = {}) {
    super(message, status, options);
    this.name = "GeminiRequestError";
    if (typeof options.code === "string" && options.code) this.code = options.code;
    if (Array.isArray(options.details)) {
      this.details = options.details;
      const info = errorInfoIn(options.details);
      if (info?.reason !== undefined) this.reason = info.reason;
      if (info?.domain !== undefined) this.domain = info.domain;
      if (info?.metadata !== undefined) this.metadata = info.metadata;
    }
  }
}

/** The first `google.rpc.ErrorInfo` of an error's details: its reason, domain and metadata, each when it is text. */
function errorInfoIn(details: unknown[]): { reason?: string; domain?: string; metadata?: Record<string, string> } | undefined {
  for (const detail of details) {
    if (detail === null || typeof detail !== "object") continue;
    const { "@type": type, reason, domain, metadata } = detail as { "@type"?: unknown; reason?: unknown; domain?: unknown; metadata?: unknown };
    // By its type, or, when a gateway dropped the type, by a reason that reads as one.
    const named = typeof type === "string" ? type.endsWith("google.rpc.ErrorInfo") : type === undefined && typeof reason === "string";
    if (!named) continue;
    const texts = metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)
      ? Object.fromEntries(Object.entries(metadata).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
      : undefined;
    return {
      ...(typeof reason === "string" && reason ? { reason } : {}),
      ...(typeof domain === "string" && domain ? { domain } : {}),
      ...(texts && Object.keys(texts).length > 0 ? { metadata: texts } : {}),
    };
  }
  return undefined;
}

/**
 * What to say of a request that never got an answer: the reason, without the stack of the HTTP
 * client. Since 0.99.13 an answer that did not come in time (undici's headers or body timeout) is
 * of kind "timeout", and is sent again once, not three times (`connectionFailure`).
 */
export function unreachable(error: unknown): GeminiRequestError {
  if (connectionFailure(error)?.kind === "timeout") return new GeminiRequestError(`Gemini took too long to answer${unreachableReason(error)}.`, 0, { kind: "timeout", cause: error });
  return new GeminiRequestError(`Gemini could not be reached${unreachableReason(error)}.`, 0, { cause: error });
}

/** A body that came with a status of success but is no JSON (a gateway's page): it is not sent again. */
export function notJson(response: Response, error: unknown): GeminiRequestError {
  return new GeminiRequestError(notJsonMessage("Gemini's", response), response.status, { kind: "invalid", cause: error });
}

/** A request that got nothing back for the whole wait of its `IdleWatch`. */
export function silent(waitMs: number): GeminiRequestError {
  return new GeminiRequestError(`Gemini sent nothing for ${Math.round(waitMs / 1_000)} s.`, 0, { kind: "timeout" });
}

/** A part read whose whole reply did not come within its time limit (`timeoutMs`). New in 0.10.0. */
export function tooSlow(limitMs: number): GeminiRequestError {
  return new GeminiRequestError(`Gemini took longer than ${waitText(limitMs)} to answer.`, 0, { kind: "timeout" });
}

/**
 * The HTTP status of each code of `google.rpc.Code`, as Google maps them. An error that came
 * inside a reply of HTTP 200 (an event of a stream, a body of a gateway) names its code this way
 * when it has no number: `{ "status": "UNAVAILABLE" }` is 503.
 */
export const GEMINI_STATUS: Readonly<Record<string, number>> = {
  CANCELLED: 499,
  UNKNOWN: 500,
  INVALID_ARGUMENT: 400,
  DEADLINE_EXCEEDED: 504,
  NOT_FOUND: 404,
  ALREADY_EXISTS: 409,
  PERMISSION_DENIED: 403,
  UNAUTHENTICATED: 401,
  RESOURCE_EXHAUSTED: 429,
  FAILED_PRECONDITION: 400,
  ABORTED: 409,
  OUT_OF_RANGE: 400,
  UNIMPLEMENTED: 501,
  INTERNAL: 500,
  UNAVAILABLE: 503,
  DATA_LOSS: 500,
};

/**
 * Gemini's error object of a body: `{ error }`, or, of a list, as a gateway may send it, the first
 * entry that holds an error (since 0.99.18: the first entry only was read, so an error after an
 * entry without one lost its message, its code and its details). A list with no error in it is
 * read by its first entry, as before.
 */
export function errorBodyOf(data: unknown): { error?: { message?: unknown; code?: unknown; status?: unknown; details?: unknown } } | null {
  const holdsError = (entry: unknown) => entry !== null && typeof entry === "object" && (entry as { error?: unknown }).error !== null && typeof (entry as { error?: unknown }).error === "object";
  const body = Array.isArray(data) ? data.find(holdsError) ?? data[0] : data;
  return body !== null && typeof body === "object" ? body as { error?: { message?: unknown; code?: unknown; status?: unknown; details?: unknown } } : null;
}

/**
 * The status of an error that came inside a reply of HTTP 200: its numeric `code`, else the status
 * of its `google.rpc` code (`GEMINI_STATUS`), else 500, a failure on Gemini's side. Since 0.99.18 a
 * code written as text ("503", as some gateways send it) is read as its number: it was passed
 * over, and an error with no name of its own was then told as HTTP 500.
 */
export function statusOfError(error: { code?: unknown; status?: unknown } | null | undefined): number {
  const given = error?.code;
  const code = typeof given === "string" && /^[45]\d\d$/.test(given.trim()) ? Number(given.trim()) : given;
  if (typeof code === "number" && Number.isInteger(code) && code >= 400 && code <= 599) return code;
  const named = typeof error?.status === "string" && Object.hasOwn(GEMINI_STATUS, error.status) ? GEMINI_STATUS[error.status] : undefined;
  return named ?? 500;
}

/**
 * The error of a response that is not OK, or of an error in a reply of HTTP 200, from its JSON
 * body: Gemini's `error.status` and `details` tell its kind, and stay on the error (since
 * 0.99.18). A body that is a list is read by its first entry that holds an error. `cause`, when
 * given, is the error's `cause`: why a token refused with HTTP 401 could not be renewed, for one.
 */
export function geminiFailure(status: number, data: unknown, retryAfterMs: number | undefined, fallback: string, cause?: unknown): GeminiRequestError {
  const error = errorBodyOf(data)?.error;
  return new GeminiRequestError(typeof error?.message === "string" && error.message ? error.message : fallback, status, {
    ...(cause === undefined ? {} : { cause }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(typeof error?.status === "string" ? { code: error.status } : {}),
    ...(error?.details !== undefined ? { details: error.details } : {}),
  });
}

/** Reasons of a reply that a filter stopped: Gemini's safety filters, Model Armor on Vertex AI, and their image kinds. */
const FILTERED = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY", "MODEL_ARMOR", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION", "IMAGE_OTHER"]);
/** Reasons of a turn whose tool call could not be read. */
const MALFORMED = new Set(["MALFORMED_FUNCTION_CALL", "UNEXPECTED_TOOL_CALL", "MALFORMED_RESPONSE"]);
/**
 * Known reasons that are none of the others, and that asking again does not mend. LANGUAGE (a
 * language the model does not take) is not a filter: `answerInfoOf` gives it reason "language".
 */
const OTHER = new Set(["OTHER", "FINISH_REASON_UNSPECIFIED", "NO_IMAGE", "TOO_MANY_TOOL_CALLS", "MISSING_THOUGHT_SIGNATURE", "LANGUAGE"]);

/**
 * Gemini's `finishReason` in the terms of `ModelReply.finish`. Undefined for a reason it does not
 * know. Since 0.10.0, MODEL_ARMOR and the image reasons are "filtered", MALFORMED_RESPONSE is
 * "malformed_call", and OTHER, LANGUAGE and four more are "other".
 */
export function finishOfGemini(reason: string | undefined): ModelReply["finish"] {
  if (reason === "STOP") return "complete";
  if (reason === "MAX_TOKENS") return "cut";
  if (reason && FILTERED.has(reason)) return "filtered";
  if (reason && MALFORMED.has(reason)) return "malformed_call";
  if (reason && OTHER.has(reason)) return "other";
  return undefined;
}
