// One rule for sending a model request again, used by the chat loop and by whole-file part reads.
import { isTimeUp, TimeUpError } from "./deadline.js";
import { modelErrorOf } from "./model.js";

/**
 * How a model request that failed is sent again. A field that is not a finite number (NaN,
 * Infinity) counts as not set: its default applies.
 */
export type RetryOptions = {
  /**
   * How many times a failed request is sent again. Defaults to 3. 0 turns it off, for a 429 too.
   * A 429 that names no wait follows `rateLimitRetries` when this is not given (since 0.99.17).
   */
  retries?: number;
  /** The first wait in milliseconds. Each later one is twice as long. Defaults to 500. */
  baseDelayMs?: number;
  /**
   * How many times a request refused with HTTP 429 that names no wait is sent again, counted apart
   * from the other retries (E22). Defaults to 4 when `retries` is not given, else to `retries`: so
   * `retries: 0` still sends nothing again. With the defaults the waits are 15 to 30 s in all,
   * Google's own default for its quota. New in 0.99.17.
   */
  rateLimitRetries?: number;
  /**
   * The first wait for such a 429, in milliseconds, doubled each time, with the same jitter.
   * Defaults to 2,000. With `retries` given and neither this nor `rateLimitRetries`, such a 429 is
   * sent again as any other error is (`retries`, `baseDelayMs`, one count), as before 0.99.17.
   * New in 0.99.17.
   */
  rateLimitBaseDelayMs?: number;
  /**
   * The longest wait in milliseconds. Defaults to 60,000. When the provider asks for a longer one
   * (`Retry-After`), the request is not sent again and the error is reported.
   */
  maxDelayMs?: number;
  /** For tests: the wait itself. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** For tests: the source of the jitter, a number from 0 up to 1. */
  random?: () => number;
};

export const DEFAULT_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 60_000;
/** A 429 that names no wait (E22): 4 retries from 2 s, half jitter, so 15-30 s in all, as Google's own SDK waits for its quota. */
const DEFAULT_RATE_LIMIT_RETRIES = 4;
const DEFAULT_RATE_LIMIT_BASE_DELAY_MS = 2_000;

/** The HTTP status of an error, when it carries one. 0 stands for a connection that failed. */
export function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && Number.isFinite(status) ? status : undefined;
}

/**
 * Whether a request that failed with this status is worth sending again: the model could not be
 * reached, timed out, was busy, or failed on its side. A request it refused (400, 401, 403, 404)
 * would be refused again.
 */
export function isRetryableStatus(status: number): boolean {
  return status === 0 || status === 408 || status === 409 || status === 429 || status >= 500;
}

/** A wait that ends early, with the signal's reason, when the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const done = () => {
      signal?.removeEventListener("abort", stop);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/**
 * The wait a provider asked for, in milliseconds: the `retry-after-ms` or `Retry-After` header
 * (seconds, or a date), or the `retryDelay` of a `google.rpc.RetryInfo` in the error body ("17s").
 */
export function retryAfterMs(headers: Headers | undefined, body?: unknown, now: () => number = Date.now): number | undefined {
  const exact = Number(headers?.get("retry-after-ms"));
  if (headers?.get("retry-after-ms") && Number.isFinite(exact) && exact >= 0) return exact;
  const header = headers?.get("retry-after");
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(0, date - now());
  }
  const details = (body as { error?: { details?: unknown } } | null)?.error?.details;
  if (Array.isArray(details)) {
    for (const detail of details as Array<{ retryDelay?: unknown }>) {
      const match = typeof detail?.retryDelay === "string" ? /^(\d+(?:\.\d+)?)s$/.exec(detail.retryDelay) : null;
      if (match) return Math.round(Number(match[1]) * 1000);
    }
  }
  return undefined;
}

/** Errors whose provider said not to send the request again: see `noteNoRetry`. */
const notToRetry = new WeakSet<object>();

/**
 * Takes note that the provider said not to send this request again (Claude's
 * `x-should-retry: false`): `withRetry` does not, whatever its status.
 */
export function noteNoRetry(error: object): void {
  notToRetry.add(error);
}

/** A value of the options, or its default when the value is not a finite number. */
const finiteOr = (value: number | undefined, fallback: number): number => (typeof value === "number" && Number.isFinite(value) ? value : fallback);

/** What `withRetry` tells `onRetry` before it sends a request again. */
export type RetryNotice = {
  /** The error of the attempt that failed. */
  error: unknown;
  /**
   * The number of the retry to come, 1 for the first. It counts every retry made so far, the one
   * of an error without a status (`unknownErrors: "once"`, which is not told) included.
   */
  attempt: number;
  /** How long it waits, in milliseconds, before it sends the request again. */
  delayMs: number;
  /**
   * "auth_refresh": the request was refused with HTTP 401, and the adapter sends it again at once
   * with a new token (`SendHooks.onRefresh`). `withRetry` never sets it: other retries have none.
   * New in 0.99.13.
   */
  reason?: "auth_refresh";
};

/**
 * Runs a model request, and runs it again when it failed in a way that another try can mend.
 * - An error with a retryable status (see `isRetryableStatus`) is retried after a wait that doubles
 *   each time, with jitter, or after the wait the provider asked for.
 * - An error with another status is not retried.
 * - An error of kind "quota" (a daily cap, no credit left) is not retried: a wait does not mend it.
 *   Nor is one of kind "context_overflow", whatever its status: only a smaller request can pass
 *   (OpenAI's request larger than a minute's allowance of tokens comes as HTTP 429). Nor is one
 *   whose provider said not to try again (Claude's `x-should-retry: false`). An error without a
 *   kind of its own (an adapter of your own) has the kind its status and `code` give, as its events
 *   do: a 429 of code "insufficient_quota" is a quota.
 * - An error of kind "timeout" with status 0 (nothing came from the model for the adapter's whole
 *   wait) is retried once: another such wait is long, and a model that went silent twice will most
 *   likely do so again. A timeout the provider reports (HTTP 408) is retried like any other.
 * - An error without a status is retried once, at once, when `unknownErrors` is "once"; otherwise not.
 * - Since 0.99.17 (E22) a 429 that names no wait has a schedule of its own, counted apart: 4
 *   retries from 2 s (`rateLimitRetries`, `rateLimitBaseDelayMs`) when the options give no
 *   `retries`; with `retries` given and neither of those, it is any other error, as before.
 * Nothing is retried after the signal aborted, or once `canRetry` says no. With `cutoff`, a wait that
 * would end past it is not made: a `TimeUpError` (its `cause` the error) is thrown instead (E23).
 */
export async function withRetry<T>(run: () => Promise<T>, options: {
  retry?: RetryOptions | undefined;
  signal?: AbortSignal | undefined;
  /** False once the attempt did something that must not happen twice: text was shown to the user. */
  canRetry?: () => boolean;
  onRetry?: (notice: RetryNotice) => void;
  unknownErrors?: "once" | "never";
  /** A question's cut-off (`limits.answerWithinMs`): no wait that ends past `at`, by `now`. */
  cutoff?: { at: number; now: () => number } | undefined;
} = {}): Promise<T> {
  // NaN would never compare true (`attempt >= NaN`), and a request would be sent again without end.
  const retries = Math.max(0, Math.trunc(finiteOr(options.retry?.retries, DEFAULT_RETRIES)));
  const base = Math.max(0, finiteOr(options.retry?.baseDelayMs, DEFAULT_BASE_DELAY_MS));
  // A 429 that names no wait (E22): its own schedule unless the app gave `retries` and not this one.
  // `retries: 0` still sends nothing again.
  const given = (value: number | undefined): value is number => typeof value === "number" && Number.isFinite(value);
  const ownRetries = given(options.retry?.retries);
  const ownLimit = given(options.retry?.rateLimitRetries);
  // With `retries` given and neither field of the 429 schedule, such a 429 is any other error, as before 0.99.17.
  const ownSchedule = !ownRetries || ownLimit || given(options.retry?.rateLimitBaseDelayMs);
  const limitRetries = ownLimit ? Math.max(0, Math.trunc(options.retry!.rateLimitRetries!)) : ownRetries ? retries : DEFAULT_RATE_LIMIT_RETRIES;
  const limitBase = Math.max(0, finiteOr(options.retry?.rateLimitBaseDelayMs, DEFAULT_RATE_LIMIT_BASE_DELAY_MS));
  /** The retries made of such 429s. */
  let limited = 0;
  const longest = Math.max(0, finiteOr(options.retry?.maxDelayMs, DEFAULT_MAX_DELAY_MS));
  const wait = options.retry?.sleep ?? sleep;
  const random = options.retry?.random ?? Math.random;
  let unknownRetried = false;
  let timeoutRetried = false;
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      // No time was left for it (E23): another try would meet the same.
      if (isTimeUp(error)) throw error;
      if (options.signal?.aborted || options.canRetry?.() === false) throw error;
      // As its events and errorInfoOf tell it (modelErrorOf).
      const kind = modelErrorOf(error)?.kind;
      if (kind === "quota" || kind === "context_overflow") throw error;
      if (typeof error === "object" && error !== null && notToRetry.has(error)) throw error;
      if (kind === "timeout" && statusOf(error) === 0) {
        if (timeoutRetried || retries === 0) throw error;
        timeoutRetried = true;
      }
      const status = statusOf(error);
      if (status === undefined) {
        if (options.unknownErrors !== "once" || unknownRetried || retries === 0) throw error;
        unknownRetried = true;
        continue;
      }
      if (!isRetryableStatus(status)) throw error;
      const asked = (error as { retryAfterMs?: unknown }).retryAfterMs;
      const named = typeof asked === "number" && Number.isFinite(asked) && asked >= 0;
      let delayMs: number;
      if (status === 429 && !named && ownSchedule) {
        if (limited >= limitRetries) throw error;
        delayMs = Math.min(longest, limitBase * 2 ** limited * (0.5 + random() / 2));
        limited++;
      } else {
        // The other retries, counted without those 429s.
        const other = attempt - limited;
        if (other >= retries) throw error;
        if (named) {
          // Waiting longer than the caller allows helps no one who is waiting for an answer.
          if (asked > longest) throw error;
          delayMs = asked;
        } else {
          delayMs = Math.min(longest, base * 2 ** other * (0.5 + random() / 2));
        }
      }
      // A wait that would pass the question's cut-off is not made: the answer is written from what is in hand.
      if (options.cutoff && options.cutoff.now() + delayMs > options.cutoff.at) throw new TimeUpError(error);
      options.onRetry?.({ error, attempt: attempt + 1, delayMs });
      await wait(delayMs, options.signal);
    }
  }
}
