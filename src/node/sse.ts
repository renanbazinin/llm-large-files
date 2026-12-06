import type { ServerResponse } from "node:http";
import { SSE_PARTIAL_KEYS, SSE_RESULT_KEYS, sseResultOf } from "../event-visibility.js";
import type { AskEvent } from "../events.js";

/** One Server-Sent Events message: its `event:` name, its `data:` (sent as JSON), and its `id:`. */
export type SseMessage = {
  /** Defaults to the event's `type`. */
  event?: string;
  /** Any JSON value. */
  data: unknown;
  /** Defaults to the event's `seq`. */
  id?: string | number;
};

export type SseWriteOptions<E> = {
  /**
   * Milliseconds between two `: keep-alive` comments, which keep proxies from closing a quiet
   * stream. Defaults to 15,000; 0 sends none, and so does a time past what a timer can wait
   * (2,147,483,647 ms), `Infinity` included (since 0.99.10: Node's timer took such a time for 1 ms,
   * and a comment went out every millisecond).
   */
  heartbeatMs?: number;
  /**
   * Headers to send besides the event-stream ones, or in their place: a name matches whatever its
   * case. Only used when the headers are not sent yet.
   */
  headers?: Record<string, string | number | string[]>;
  /** What to send for an event. Return undefined to skip it. Defaults to `sseMessageOf`. */
  map?: (event: E) => SseMessage | undefined;
  /** False keeps the response open after the last event. Defaults to true. */
  end?: boolean;
};

const DEFAULT_HEARTBEAT_MS = 15_000;
/** The longest a Node.js timer waits: a longer one fires after 1 ms. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;
const GONE = Symbol("gone");
const EVENT_STREAM_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};

/**
 * Whether the response is one of HTTP/2 (Node's `Http2ServerResponse`, which has the methods used
 * here). HTTP/2 has no `Connection` header: Node drops one given to it, with a warning.
 */
function isHttp2(response: ServerResponse): boolean {
  try {
    const major = (response as { req?: { httpVersionMajor?: unknown } }).req?.httpVersionMajor;
    return typeof major === "number" && major >= 2;
  } catch {
    return false;
  }
}

/** A field of one line: a line break in an event name or id would end the field early. */
const oneLine = (value: string | number) => String(value).replace(/[\r\n]+/g, " ");

/**
 * What `writeSseEvents` sends for an event by default: the event itself, `type`, `seq`, `runId`
 * and `time` included, with two smaller than they are. `run.finish` has a `result` without
 * `toolTurns`, `plan`, `budget` and `lastUsage`: `{ answered, text, finish, finishReason,
 * blockReason, citations, steps, evidence, turns, usage, missing }` (keep `toolTurns` on the
 * server, with the conversation). `run.error` has its `error` and a `partial` with only the
 * `steps`, `evidence`, `usage` and `missing` of the partial result. Every other event is sent as it
 * is. `missing`, the documents a question answered without, is new in 0.9.0; `finish` and
 * `citations`, how the answer ended and what its citations came to, in 0.10.0. `questionId`
 * (`AskOptions.questionId`) is kept in `run.finish` and `run.error`, and in the result of
 * `run.finish`, since 0.99.9. Since 0.99.13 the keys of both results come from the library's table
 * of where each key of `AskResult` goes (the same keys as before), so a key with no place in it is
 * never sent; `modelText`, which holds the citations that `showCitations: false` hides, is not sent
 * either. Since 0.99.14 the result of `run.finish` also has `anchors` and `sources`, each source
 * without its `quote` whatever `eventResults` says, and never `lineTalk`; the partial of `run.error`
 * has neither.
 */
export function sseMessageOf<E extends { type: string; seq: number }>(event: E): SseMessage {
  const ask = event as unknown as AskEvent;
  // Left out when the question has none, as the other events leave it out.
  const question = ask.questionId !== undefined ? { questionId: ask.questionId } : {};
  if (ask.type === "run.finish") {
    const { type, seq, runId, time } = ask;
    return { event: type, id: seq, data: { type, seq, runId, ...question, time, result: sseResultOf(ask.result, SSE_RESULT_KEYS) } };
  }
  if (ask.type === "run.error") {
    const { type, seq, runId, time, error } = ask;
    const partial = ask.partial && sseResultOf(ask.partial, SSE_PARTIAL_KEYS);
    return { event: type, id: seq, data: { type, seq, runId, ...question, time, error, partial } };
  }
  return { event: event.type, id: event.seq, data: event };
}

/**
 * The `seq` of the last event a request already has, from its `Last-Event-ID` header: what a page
 * sends when it reads an event stream again (`writeSseEvents` gives each message its event's `seq`
 * as `id:`). Pass it as `afterSeq` to `QuestionRegistry.askStream`, which then sends the events
 * after it. Undefined when the header is absent or is not a whole number of 0 or more. New in
 * 0.99.18.
 */
export function afterSeqOf(request: { headers: Record<string, string | string[] | undefined> }): number | undefined {
  const header = request?.headers?.["last-event-id"];
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== "string" || !/^\d{1,15}$/.test(value.trim())) return undefined;
  return Number(value.trim());
}

/**
 * The data of a message as JSON. U+2028 and U+2029, which JSON leaves as they are, are written
 * `\u2028` and `\u2029`: the same JSON, which a client that splits on line breaks reads whole.
 */
const jsonOf = (data: unknown) =>
  (JSON.stringify(data) ?? "null").replace(/[\u2028\u2029]/g, (char) => (char === "\u2028" ? "\\u2028" : "\\u2029"));

/** Stops the producer. Its own cleanup errors are not the caller's: the stream is over. */
function stop(iterator: AsyncIterator<unknown>): void {
  try {
    iterator.return?.()?.catch(() => undefined);
  } catch {
    // A return() that throws at once is treated the same way.
  }
}

/**
 * Sends events to a browser as Server-Sent Events, one message per event: `id: <seq>`,
 * `event: <type>`, `data: <JSON>`. Writes a 200 with the event-stream headers when no headers are
 * sent yet, waits whenever the client reads slower than events come, and ends the response after
 * the last event (unless `end: false`).
 *
 * When the client goes away first, or the response is ended by someone else, it stops reading the
 * events and calls the iterator's `return()`: for an `askStream` or another `eventStream` passed
 * in directly, that stops the run at once. An async generator that wraps one (to rename or skip
 * events) only stops when it next yields: a run waiting on a long model request goes on until
 * then. To change what is sent, use `map` (return undefined to skip an event) and pass the stream
 * itself; if you do wrap it, stop the run yourself:
 * `response.once("close", () => stream.abort())`.
 *
 * It resolves then, or when the events end. It rejects when the iterable or `map` throws, after
 * ending the response unless `end` is false (an `eventStream` never throws: a run that fails ends
 * with its error event), and when the headers cannot be written (an invalid one in `headers`), after stopping the
 * producer and destroying the response.
 */
export async function writeSseEvents<E extends { type: string; seq: number }>(
  response: ServerResponse,
  events: AsyncIterable<E>,
  options: SseWriteOptions<E> = {},
): Promise<void> {
  const map = options.map ?? sseMessageOf;
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const iterator = events[Symbol.asyncIterator]();

  // Gone: the client went away, or the response was ended by someone else. Nothing more is written.
  let gone = response.destroyed || response.writableEnded;
  let onGone!: () => void;
  const goneNow = new Promise<typeof GONE>((resolve) => (onGone = () => resolve(GONE)));
  const onClose = () => {
    gone = true;
    onGone();
  };
  response.on("close", onClose);
  response.on("finish", onClose);
  const unwatch = () => {
    response.off("close", onClose);
    response.off("finish", onClose);
  };
  if (gone) onGone();

  if (!gone && !response.headersSent) {
    try {
      // setHeader replaces a header whatever the case of its name: a caller's own takes the place of ours.
      const http2 = isHttp2(response);
      for (const [name, value] of Object.entries(EVENT_STREAM_HEADERS)) {
        // Not on HTTP/2, which forbids the header (0.99.10: Node dropped it, and warned once a process).
        if (!(http2 && name === "Connection")) response.setHeader(name, value);
      }
      for (const [name, value] of Object.entries(options.headers ?? {})) response.setHeader(name, value);
      response.writeHead(200);
      response.flushHeaders();
    } catch (error) {
      unwatch();
      stop(iterator);
      // No status line went out: the connection is closed rather than answered.
      response.destroy();
      throw error;
    }
  }

  let waiting = false;
  /** Until the client has read what is buffered, has gone away, or the response was ended. */
  const drained = () => new Promise<void>((resolve) => {
    waiting = true;
    const done = () => {
      waiting = false;
      response.off("drain", done);
      response.off("close", done);
      response.off("finish", done);
      resolve();
    };
    response.on("drain", done);
    response.on("close", done);
    response.on("finish", done);
  });

  // Whether the iterator itself failed: it is then not asked to return.
  let iteratorFailed = false;
  let failure: { error: unknown } | undefined;
  /** Settled when a keep-alive could not be written: the stream is over, as when an event cannot be. */
  let onBroken!: () => void;
  const broken = new Promise<typeof GONE>((resolve) => (onBroken = () => resolve(GONE)));

  // A time no timer can wait (Infinity, to send none) is none: Node's timer would take it for 1 ms.
  const heartbeat = heartbeatMs > 0 && heartbeatMs <= LONGEST_TIMER_MS
    ? setInterval(() => {
        if (gone || waiting || failure || response.destroyed || response.writableEnded) return;
        try {
          response.write(": keep-alive\n\n");
        } catch (error) {
          // A response whose write throws (one a middleware wraps): thrown here, in a timer, it
          // would be an uncaught exception of the process. It ends the stream, and is the
          // caller's, as the error of an event's write is.
          failure = { error };
          onBroken();
        }
      }, heartbeatMs)
    : undefined;
  heartbeat?.unref();

  try {
    while (!gone) {
      const next = iterator.next();
      // A read left pending when the client goes away may still fail: nobody waits for it.
      next.catch(() => undefined);
      let step: IteratorResult<E> | typeof GONE;
      try {
        step = await Promise.race([next, goneNow, broken]);
      } catch (error) {
        iteratorFailed = true;
        throw error;
      }
      if (step === GONE || step.done || failure) break;
      const message = map(step.value);
      if (!message) continue;
      const id = message.id ?? step.value.seq;
      const name = message.event ?? step.value.type;
      const chunk = `id: ${oneLine(id)}\nevent: ${oneLine(name)}\ndata: ${jsonOf(message.data)}\n\n`;
      // Ended meanwhile, by the client or someone else: a write after the end would throw.
      if (response.destroyed || response.writableEnded) gone = true;
      if (gone) break;
      if (!response.write(chunk)) await drained();
    }
  } catch (error) {
    failure ??= { error };
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    unwatch();
  }

  if (gone || (failure && !iteratorFailed)) stop(iterator);
  if (!gone && !response.destroyed && !response.writableEnded && options.end !== false) response.end();
  if (failure) throw failure.error;
}
