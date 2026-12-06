// Record and replay of what a model answered (M12). Public in llm-large-files/testing since
// 0.99.18: `recordingFetch`, `replayFetch`, `recordingModel`, `replayModel`, `readCassette` and
// `CassetteMissError`, with the types of a cassette. The evals have recorded and replayed their
// cases with it since 0.10.0, when it was internal to evals/.
//
// Internal still: everything else this module exports (`lenientFetch`, `runRecorder`, the
// normalizing, hashing and outline helpers). The evals and the library's own tests import those
// from this file; the entry point does not export them, an application cannot import them, and
// they may change in any version.
//
// A cassette is a folder, or the entries a sink of the application's was given (0.99.18).
// Recording writes one entry for each request, `<n>-<hash>.json` in a folder: the request as a
// hash of its normalized bytes, with a short outline of its fields for finding what changed, and
// the response (its status, a few headers, and its body, or the chunks of a stream as they
// arrived). No request body is kept: the text of the documents stays out of the entries. The
// responses are kept whole: what the model wrote, and the arguments of its tool calls, which can
// quote a document. A `redact` function sees each entry before it is written.
//
// Normalized: the `key` parameter leaves the URL, the value of every other parameter but `alt` and
// `api-version` is redacted (api_key, access_token, sig…), so are the user and password of a URL,
// `projects/<id>/` becomes `projects/<project>/`, and the tool-call IDs an adapter makes itself
// (`call_<24 hex>`, `toolu_<24 hex>`) become placeholders in the order they appear. Request headers
// are written from an allow-list: content-type, accept, anthropic-version and anthropic-beta keep
// their values, every other header (authorization, x-goog-api-key, x-goog-user-project, a gateway's
// key…) is written as redacted. So no key, token or project ID is written.
//
// A stream is handed on piece by piece as it arrives, and written when it ends. A stream that fails
// partway is written with the pieces that came and its error, and a replay fails it at the same
// place. Replay answers each request from the file whose hash it has, in the order they were
// recorded for requests of the same hash, or strictly in order. A request with no file throws
// CassetteMissError, which names the first field that differs from the request expected there: the
// method, the URL (another model or endpoint), or a field of the body.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AskEvent } from "../events.js";
import type { ModelAdapter, ModelCapabilities, ModelReply, ModelRequest, ModelUsage, SendHooks } from "../model.js";
import type { GenerateText, GenerateUsage } from "../types.js";

/** A request normalized for its hash and its outline. Internal: an entry keeps its hash and outline, not its body. */
export type RecordedRequest = {
  method: string;
  /** Without the `key` parameter, other parameters but `alt` and `api-version` redacted, with `projects/<project>/`. */
  url: string;
  /** Names in lower case; the values of all but a few redacted. */
  headers: Record<string, string>;
  /** The body parsed as JSON (or its text, when it is not JSON), tool-call IDs normalized. Not written: its hash and outline are. */
  body: unknown;
};

/** A piece of a body as it arrived: its text, or its bytes when the piece ends inside a character. */
export type Chunk = string | { base64: string };

/** A response as a cassette keeps it. `streamError`: the body failed after its `chunks`. */
export type RecordedResponse =
  | { status: number; statusText?: string; headers: Record<string, string>; json?: unknown; text?: string; base64?: string; chunks?: Chunk[]; streamError?: { name: string; message: string } }
  | { error: { name: string; message: string } };

/**
 * One request of a fetch cassette, and what came back: one file of a folder, or one entry a sink is
 * given. `n` is its number in the recording, from 1; `request.hash` is what a replay matches by.
 * The request's body is not kept: `bytes` is its size, `outline` its fields with each long text as
 * its length and a hash. The response is kept whole.
 */
export type CassetteEntry = {
  n: number;
  request: { method: string; url: string; headers: Record<string, string>; hash: string; bytes: number; outline: Outline };
  response: RecordedResponse;
};

/**
 * Where a recorder writes, in place of a folder: `write` is called once for each entry, with the
 * name a folder would give its file ("003-1f9a52c07be4d6a8.json"; "model.json" for the first entry
 * of a model cassette) and the entry, which is plain JSON. It may return a promise, which is not
 * waited for: a sink that is slow, throws or rejects never delays or fails the model request (see
 * `RecordingOptions.onError`). For recording in a server, into a database or a bucket. New in 0.99.18.
 */
export type CassetteSink<E> = {
  write(name: string, entry: E): void | Promise<void>;
};

/** What the recorders take besides where they write. New in 0.99.18. */
export type RecordingOptions<E> = {
  /**
   * Called with each entry before it is written. Return the entry, changed or as it is, to write
   * it; return `undefined` to write nothing of it. A model's reply holds what the model wrote and
   * the arguments of its tool calls, which can quote a document: take out here what your records
   * may not hold. The entry's number, and the hash a replay matches by, are written as they were
   * whatever it returns. A function that throws writes nothing of that entry (see `onError`).
   * It runs inside the model request: keep it quick.
   */
  redact?: (entry: E) => E | undefined;
  /**
   * The most UTF-8 bytes of one entry, as JSON without indentation, after `redact`. A larger entry
   * is not written (see `onError`), and a replay then stops at its request. No limit by default.
   */
  maxEntryBytes?: number;
  /**
   * Told of an entry that was not written, with the name it would have had: `redact` threw, the
   * sink threw or its promise rejected, or the entry is larger than `maxEntryBytes`. Without it, a
   * folder's failure is thrown from the model request, as a recording for tests always did, and a
   * sink's is dropped: recording into a sink never fails or delays a question. What it throws
   * itself is dropped.
   */
  onError?: (error: unknown, name: string) => void;
};

/** The fields of a body down to a few levels, each long text or deeper part as its length and a hash. */
export type Outline = null | boolean | number | string | Outline[] | { [key: string]: Outline };

/** Written in place of a secret. */
export const REDACTED = "<redacted>";

/** Request headers whose values are written: none of them can carry a key, a token or an account. */
const KEPT_REQUEST_HEADERS = new Set(["content-type", "accept", "anthropic-version", "anthropic-beta"]);

/** URL parameters whose values are written. Every other value is redacted, and `key` is left out. */
const KEPT_PARAMETERS = new Set(["alt", "api-version"]);

/** Response headers worth keeping: those an adapter reads. */
const KEPT_HEADERS = ["content-type", "retry-after", "retry-after-ms", "x-ratelimit-reset-requests", "x-ratelimit-reset-tokens"];

/** Tool-call IDs that the OpenAI-compatible and Claude adapters make when a model sends none. */
const MADE_ID = /^(call|toolu)_[0-9a-f]{24}$/;

/** How deep the outline of a body goes: Gemini's contents[i].parts[j].functionCall.name is at 6. */
const OUTLINE_DEPTH = 6;

/**
 * A replay that found no recording for a request: the prompt, or what the library sends, changed
 * (other documents, another question, another version of the library), or the cassette lacks an
 * entry. Public since 0.99.18; its message no longer names the scripts of this repository.
 */
export class CassetteMissError extends Error {
  /** The first field of the request that differs from the one recorded at its place ("systemInstruction.parts[0].text"), or "request" when the recording has no more. */
  readonly field: string;
  /** The cassette: its folder's name, or the label it was given. */
  readonly cassette: string;
  /** Which request of the cassette, from 1. */
  readonly request: number;

  constructor(cassette: string, request: number, field: string, detail: string) {
    super(`prompt changed: re-record. Case "${cassette}", request ${request}: ${detail} Record the cassette again.`);
    this.name = "CassetteMissError";
    this.field = field;
    this.cassette = cassette;
    this.request = request;
  }
}

// Normalizing.

const parameterName = (name: string) => {
  try {
    return decodeURIComponent(name).toLowerCase();
  } catch {
    return name.toLowerCase();
  }
};

/**
 * The URL without its `key` parameter, the values of its other parameters redacted (but `alt` and
 * `api-version`), without a user and password, and with the project of a Vertex AI path replaced.
 */
export function normalizeUrl(url: string): string {
  let out = url.replace(/([?&])key=[^&#\s]*&?/gi, (_match, separator: string) => separator).replace(/[?&](?=#|$|\s)/, "");
  out = out.replace(/([?&])([^=&#\s?]+)=([^&#\s]*)/g, (match, separator: string, name: string) => (KEPT_PARAMETERS.has(parameterName(name)) ? match : `${separator}${name}=${REDACTED}`));
  out = out.replace(/\b([a-z][\w+.-]*:\/\/)[^/@?#\s]+@/gi, `$1${REDACTED}@`);
  out = out.replace(/\/projects\/[^/?#]+\//g, "/projects/<project>/");
  return out;
}

/** The headers with lower-case names, every value redacted but those of a few headers that hold no secret. */
export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) out[name.toLowerCase()] = KEPT_REQUEST_HEADERS.has(name.toLowerCase()) || value === REDACTED ? value : REDACTED;
  return out;
}

/** A copy of a parsed body with the tool-call IDs an adapter made replaced by `call_<1>`, `toolu_<2>`…, in order of appearance. */
export function normalizeBody(body: unknown): unknown {
  const seen = new Map<string, string>();
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      if (!MADE_ID.test(value)) return value;
      let placeholder = seen.get(value);
      if (!placeholder) seen.set(value, (placeholder = `${value.slice(0, value.indexOf("_"))}_<${seen.size + 1}>`));
      return placeholder;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)]));
    return value;
  };
  return walk(body);
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const short = (text: string) => sha256(text).slice(0, 8);

/** A normalized body as the text it is hashed by. */
const bodyText = (body: unknown) => (typeof body === "string" ? body : JSON.stringify(body) ?? "");

/** The text a request is hashed by: its method, normalized URL and normalized body. */
const hashText = (method: string, url: string, body: unknown) => `${method} ${url}\n${bodyText(body)}`;

/** The hash of a normalized request, as cassette files are named and matched by. */
export function requestHash(request: Pick<RecordedRequest, "method" | "url" | "body">): string {
  return sha256(hashText(request.method, request.url, request.body)).slice(0, 16);
}

/** A string short and plain enough to keep as it is: a role, a tool name, a setting. */
const PLAIN = /^[\w.:/@ -]{0,24}$/;

/** The outline of a body: its fields down to `OUTLINE_DEPTH`, each long text or deeper part as its length and a hash. */
export function outlineOf(value: unknown, depth = 0): Outline {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return PLAIN.test(value) ? value : `${value.length} chars #${short(value)}`;
  if (Array.isArray(value)) {
    return depth >= OUTLINE_DEPTH ? `[${value.length} items] #${short(JSON.stringify(value))}` : value.map((item) => outlineOf(item, depth + 1));
  }
  if (typeof value === "object") {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined);
    if (depth >= OUTLINE_DEPTH) return `{${entries.length} keys} #${short(JSON.stringify(value))}`;
    return Object.fromEntries(entries.map(([key, item]) => [key, outlineOf(item, depth + 1)]));
  }
  return String(value);
}

const isRecord = (value: unknown): value is Record<string, Outline> => value !== null && typeof value === "object" && !Array.isArray(value);
const said = (value: Outline | undefined) => (value === undefined ? "nothing" : typeof value === "string" ? value : JSON.stringify(value).slice(0, 80));

/** The first field where two outlines differ, as a path ("contents[2].parts[0].text"), with what each holds there. */
export function firstDifference(recorded: Outline | undefined, actual: Outline | undefined, at = ""): { field: string; was: string; now: string } | undefined {
  if (JSON.stringify(recorded) === JSON.stringify(actual)) return undefined;
  if (Array.isArray(recorded) && Array.isArray(actual)) {
    for (let index = 0; index < Math.max(recorded.length, actual.length); index++) {
      const found = firstDifference(recorded[index], actual[index], `${at}[${index}]`);
      if (found) return found;
    }
  }
  if (isRecord(recorded) && isRecord(actual)) {
    for (const key of [...new Set([...Object.keys(actual), ...Object.keys(recorded)])]) {
      const found = firstDifference(recorded[key], actual[key], at ? `${at}.${key}` : key);
      if (found) return found;
    }
    // The same fields in another order.
    return { field: at || "body", was: `fields ${Object.keys(recorded).join(", ")}`, now: `fields ${Object.keys(actual).join(", ")}` };
  }
  return { field: at || "body", was: said(recorded), now: said(actual) };
}

// Reading a request and a response.

/** The method, URL, headers and body text of a fetch call. */
async function requestOf(input: string | URL | Request, init?: RequestInit): Promise<{ method: string; url: string; headers: Record<string, string>; text: string }> {
  const given = typeof input === "object" && !(input instanceof URL) ? input : undefined;
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const method = init?.method ?? given?.method ?? "GET";
  const headers = init?.headers !== undefined || !given ? Object.fromEntries(new Headers(init?.headers)) : Object.fromEntries(given.headers);
  const body = init?.body ?? (given ? await given.clone().text() : undefined);
  return { method, url, headers, text: typeof body === "string" ? body : body === undefined || body === null ? "" : String(body) };
}

/** A request normalized for its hash and its file, from what fetch was called with. */
export async function recordedRequestOf(input: string | URL | Request, init?: RequestInit): Promise<RecordedRequest> {
  const { method, url, headers, text } = await requestOf(input, init);
  let body: unknown = text;
  try {
    body = text === "" ? "" : JSON.parse(text);
  } catch {
    // Not JSON: hashed as its text.
  }
  return { method, url: normalizeUrl(url), headers: redactHeaders(headers), body: typeof body === "string" ? body : normalizeBody(body) };
}

const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** A piece of a body as text, or as base64 when it is not whole UTF-8 (it ends inside a character). */
function chunkOf(bytes: Uint8Array): Chunk {
  try {
    return strict.decode(bytes);
  } catch {
    return { base64: Buffer.from(bytes).toString("base64") };
  }
}

const bytesOf = (chunk: Chunk): Uint8Array => (typeof chunk === "string" ? new TextEncoder().encode(chunk) : new Uint8Array(Buffer.from(chunk.base64, "base64")));

/** An error as a cassette keeps it: its name and message, any URL in it normalized. */
const failureOf = (error: unknown) => {
  const failure = error instanceof Error ? error : new Error(String(error));
  return { name: failure.name, message: normalizeUrl(failure.message) };
};
const failureFrom = (kept: { name: string; message: string }) => Object.assign(new Error(kept.message), { name: kept.name });

/** Reads a whole body, piece by piece as it arrives, and how it failed when it did not end. */
async function piecesOf(response: Response): Promise<{ pieces: Uint8Array[]; error?: unknown }> {
  const pieces: Uint8Array[] = [];
  if (!response.body) return { pieces };
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { pieces };
      if (value.byteLength > 0) pieces.push(value);
    }
  } catch (error) {
    return { pieces, error };
  }
}

/** The status and the headers an adapter reads, as a cassette keeps them. */
function headOf(response: Response): { status: number; statusText?: string; headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  for (const name of KEPT_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return { status: response.status, ...(response.statusText ? { statusText: response.statusText } : {}), headers };
}

/** A whole response as a cassette keeps it: a JSON body parsed, other text as text, a body that failed as its pieces and its error. */
function recordedBodyOf(head: ReturnType<typeof headOf>, pieces: Uint8Array[], error?: unknown): RecordedResponse {
  if (error !== undefined) return { ...head, chunks: pieces.map(chunkOf), streamError: failureOf(error) };
  if (/event-stream/i.test(head.headers["content-type"] ?? "")) return { ...head, chunks: pieces.map(chunkOf) };
  const text = chunkOf(Buffer.concat(pieces));
  if (typeof text !== "string") return { ...head, base64: text.base64 };
  try {
    return { ...head, json: JSON.parse(text) as unknown };
  } catch {
    return { ...head, text };
  }
}

/**
 * A body that gives its pieces one at a time, as they arrived, then ends, or fails with `failure`
 * (a body that failed partway). It fails when `signal` aborts.
 */
function streamOf(pieces: Uint8Array[], signal?: AbortSignal | null, failure?: unknown): ReadableStream<Uint8Array> {
  let next = 0;
  let stop: (() => void) | undefined;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (!signal) return;
      stop = () => controller.error(signal.reason);
      signal.addEventListener("abort", stop, { once: true });
    },
    pull(controller) {
      if (next < pieces.length) controller.enqueue(pieces[next++]!);
      else if (failure !== undefined) {
        // On the read after the last piece: an error drops the pieces not read yet.
        if (stop) signal?.removeEventListener("abort", stop);
        controller.error(failure);
        return;
      }
      if (next >= pieces.length && failure === undefined) {
        if (stop) signal?.removeEventListener("abort", stop);
        controller.close();
      }
    },
    cancel() {
      if (stop) signal?.removeEventListener("abort", stop);
    },
  });
}

const NO_BODY = [101, 204, 205, 304];

/** A Response from a recorded one. */
function responseOf(recorded: Exclude<RecordedResponse, { error: unknown }>, signal?: AbortSignal | null): Response {
  const init = { status: recorded.status, ...(recorded.statusText ? { statusText: recorded.statusText } : {}), headers: recorded.headers };
  // Statuses that have no body.
  if (NO_BODY.includes(recorded.status)) return new Response(null, init);
  if (recorded.chunks) return new Response(streamOf(recorded.chunks.map(bytesOf), signal, recorded.streamError ? failureFrom(recorded.streamError) : undefined), init);
  const body = recorded.json !== undefined ? JSON.stringify(recorded.json) : recorded.text ?? (recorded.base64 !== undefined ? Buffer.from(recorded.base64, "base64") : "");
  return new Response(body, init);
}

const fileName = (n: number, hash: string) => `${String(n).padStart(3, "0")}-${hash}.json`;
const FILE = /^(\d+)-([0-9a-f]+)\.json$/;

/** The entries of a cassette folder, in the order they were recorded. */
export function readCassette(directory: string): CassetteEntry[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => FILE.test(name))
    .map((name) => JSON.parse(readFileSync(path.join(directory, name), "utf8")) as CassetteEntry)
    .sort((left, right) => left.n - right.n);
}

const writeJson = (file: string, value: unknown) => writeFileSync(file, `${JSON.stringify(value, null, 1)}\n`);

/** What a recorder writes with: `entry` for each request (through `redact` and the size limit), `head` for what is written as it is. */
type Writer<E, H> = { entry(name: string, entry: E): void; head(name: string, value: H): void };

/**
 * The writer of a recorder, to its folder or its sink (`RecordingOptions`). To a folder with no
 * option it writes each file as it always did, and a write that fails is thrown. `key` puts back
 * what a replay matches an entry by, whatever `redact` returned.
 */
function writerOf<E, H>(target: string | CassetteSink<E | H>, options: RecordingOptions<E>, key: (written: E, entry: E) => E): Writer<E, H> {
  const folder = typeof target === "string" ? target : undefined;
  const sink = typeof target === "string" ? undefined : target;
  if (folder === undefined && typeof (sink as { write?: unknown } | null | undefined)?.write !== "function") {
    throw new TypeError("A recorder needs a folder to write to, or a sink: an object with a write(name, entry) function.");
  }
  const { redact, maxEntryBytes, onError } = options;
  if (redact !== undefined && typeof redact !== "function") throw new TypeError("redact must be a function that returns the entry to write, or undefined to write nothing.");
  if (onError !== undefined && typeof onError !== "function") throw new TypeError("onError must be a function.");
  if (maxEntryBytes !== undefined && !(typeof maxEntryBytes === "number" && maxEntryBytes > 0)) {
    throw new RangeError(`maxEntryBytes must be a number above 0, and is ${typeof maxEntryBytes === "number" ? maxEntryBytes : typeof maxEntryBytes}. Leave it out for no limit.`);
  }
  if (folder !== undefined) mkdirSync(folder, { recursive: true });
  /**
   * An entry that was not written. `onError` is told; without it a folder's failure is the call's,
   * as a recording for tests always was, and a sink's is dropped: recording into a sink never
   * fails a question.
   */
  const failed = (error: unknown, name: string): void => {
    if (onError) {
      try {
        onError(error, name);
      } catch {
        // What the application's own callback throws is not the model request's failure.
      }
      return;
    }
    if (folder !== undefined) throw error;
  };
  const put = (name: string, value: E | H): void => {
    if (folder !== undefined) {
      writeJson(path.join(folder, name), value);
      return;
    }
    // Not waited for: a sink that is slow does not delay the reply. Its rejection is told later.
    const done: unknown = sink!.write(name, value);
    if (done !== null && typeof done === "object" && typeof (done as { then?: unknown }).then === "function") {
      (done as Promise<void>).then(undefined, (error: unknown) => failed(error, name));
    }
  };
  return {
    head(name, value) {
      try {
        put(name, value);
      } catch (error) {
        failed(error, name);
      }
    },
    entry(name, entry) {
      try {
        let written = entry;
        if (redact) {
          const kept = redact(entry);
          // Nothing returned: nothing written. A function that forgot its return leaves no
          // entry, rather than one it did not redact.
          if (kept === undefined || kept === null) return;
          written = key(kept, entry);
        }
        if (maxEntryBytes !== undefined) {
          const bytes = Buffer.byteLength(JSON.stringify(written) ?? "");
          if (bytes > maxEntryBytes) throw new RangeError(`The entry ${name} is ${bytes.toLocaleString("en-US")} bytes, more than maxEntryBytes (${maxEntryBytes.toLocaleString("en-US")}): it was not written.`);
        }
        put(name, written);
      } catch (error) {
        failed(error, name);
      }
    },
  };
}

// Fetch.

/** The options of `recordingFetch`. `redact`, `maxEntryBytes` and `onError` are new in 0.99.18. */
export type RecordingFetchOptions = RecordingOptions<CassetteEntry> & {
  /** The fetch that reaches the provider. Defaults to the global one. */
  fetch?: typeof fetch;
};

/**
 * A fetch that sends each request on and writes it, with its response, to the folder `target` as
 * `<n>-<hash>.json`, or to a sink (0.99.18: `CassetteSink`). A stream is handed on piece by piece
 * as it arrives, and written when it ends, fails (with its error, which a replay gives back at the
 * same place) or is cancelled. Another body is read whole before it is handed on. A request that
 * fails to connect is written as its error, and thrown again.
 *
 * No key or token is written, and no request body: an entry holds the request's hash, its size
 * and an outline of its fields. It holds the provider's response whole, with what the model wrote
 * and the arguments of its tool calls, which can quote a document: `options.redact` sees each
 * entry before it is written. Public since 0.99.18.
 */
export function recordingFetch(target: string | CassetteSink<CassetteEntry>, options: RecordingFetchOptions = {}): typeof fetch {
  const upstream = options.fetch ?? globalThis.fetch;
  let count = 0;
  const out = writerOf<CassetteEntry, never>(target, options, (written, entry) => ({ ...written, n: entry.n, request: { ...written.request, hash: entry.request.hash } }));
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const n = ++count;
    const normalized = await recordedRequestOf(input, init);
    const hash = requestHash(normalized);
    const request = { method: normalized.method, url: normalizeUrl(normalized.url), headers: redactHeaders(normalized.headers), hash, bytes: Buffer.byteLength(bodyText(normalized.body)), outline: outlineOf(normalized.body) };
    const file = fileName(n, hash);
    const signal = init?.signal ?? (typeof input === "object" && !(input instanceof URL) ? input.signal : undefined);
    let response: Response;
    try {
      response = await upstream(input, init);
    } catch (error) {
      out.entry(file, { n, request, response: { error: failureOf(error) } });
      throw error;
    }
    const head = headOf(response);
    const headers = new Headers(response.headers);
    for (const name of ["content-encoding", "content-length", "transfer-encoding"]) headers.delete(name);
    const handedOn = { status: response.status, statusText: response.statusText, headers };
    /** An abort of the request ends a replay at the same place by itself: it is not written as the body's error. */
    const written = (error: unknown) => (error === undefined || signal?.aborted ? undefined : error);
    if (NO_BODY.includes(response.status) || !response.body || !/event-stream/i.test(head.headers["content-type"] ?? "")) {
      const { pieces, error } = await piecesOf(response);
      out.entry(file, { n, request, response: recordedBodyOf(head, pieces, written(error)) });
      return new Response(NO_BODY.includes(response.status) ? null : streamOf(pieces, signal, error), handedOn);
    }
    // A stream: each piece goes on as it arrives, and the file is written when the stream ends.
    const pieces: Uint8Array[] = [];
    const reader = response.body.getReader();
    let done = false;
    const finish = (error?: unknown) => {
      if (done) return;
      done = true;
      out.entry(file, { n, request, response: recordedBodyOf(head, pieces, written(error)) });
    };
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) {
              finish();
              controller.close();
              return;
            }
            if (next.value.byteLength === 0) continue;
            pieces.push(next.value);
            controller.enqueue(next.value);
            return;
          }
        } catch (error) {
          finish(error);
          controller.error(error);
        }
      },
      async cancel(reason) {
        // The reader stopped here: what came is what a replay gives.
        finish();
        await reader.cancel(reason);
      },
    }), handedOn);
  }) as typeof fetch;
}

/** The name errors give a cassette that is no folder, when `label` gives none. */
const MEMORY_LABEL = "cassette";

/** The entries of a cassette held in memory, in the order they were recorded: a copy, since a sink may be given them in any order. */
function inOrder<T extends { n: number }>(entries: readonly T[], what: string): T[] {
  if (!Array.isArray(entries)) throw new TypeError(`${what} needs a cassette: the path of its folder, or the list of its entries.`);
  return entries.filter((entry) => typeof (entry as { n?: unknown } | null)?.n === "number").sort((left, right) => left.n - right.n);
}

export type ReplayOptions = {
  /** "hash" (the default): each request takes a recording with its hash, in recorded order. "order": the next recording, which must have its hash. */
  match?: "hash" | "order";
  /** The name errors give the cassette. Defaults to the folder's name, or "cassette" for entries in memory. */
  label?: string;
  /** Each request as it is sent: its normalized body, its hash and its bytes (0.99.16, the size and hybrid modes). */
  onRequest?: (request: { body: unknown; hash: string; bytes: number }) => void;
};

/** What a replay can say after a run: the misses it threw, and the recordings no request took. */
export type ReplayReport = {
  readonly misses: CassetteMissError[];
  /** The numbers of the recordings no request took. */
  unused(): number[];
};

/** Picks the recording for a request, or throws CassetteMissError. Shared by fetch and model replays. */
function matcher<T extends { n: number; request: { hash: string; outline: Outline; method?: string; url?: string } }>(entries: T[], label: string, match: "hash" | "order") {
  const used = new Set<number>();
  const misses: CassetteMissError[] = [];
  let requests = 0;
  /** `where`: the method and normalized URL of a fetch request, compared before the body. */
  const take = (hash: string, outline: Outline, sameKind: (entry: T) => boolean, nearest?: (entry: T) => boolean, where?: { method: string; url: string }): T => {
    const n = ++requests;
    const open = entries.filter((entry) => !used.has(entry.n) && sameKind(entry));
    const found = match === "hash" ? open.find((entry) => entry.request.hash === hash) : open[0]?.request.hash === hash ? open[0] : undefined;
    if (found) {
      used.add(found.n);
      return found;
    }
    const expected = match === "hash" ? open.find(nearest ?? (() => true)) ?? open[0] : open[0];
    let miss: CassetteMissError;
    if (!expected) {
      miss = new CassetteMissError(label, n, "request", `the recording has no request left (it holds ${entries.filter(sameKind).length}).`);
    } else {
      const difference =
        (where && expected.request.method !== undefined && expected.request.method !== where.method ? { field: "method", was: expected.request.method, now: where.method } : undefined)
        ?? (where && expected.request.url !== undefined && expected.request.url !== where.url ? { field: "url", was: expected.request.url, now: where.url } : undefined)
        ?? firstDifference(expected.request.outline, outline)
        ?? { field: "body", was: `hash ${expected.request.hash}`, now: `hash ${hash}` };
      miss = new CassetteMissError(label, n, difference.field, `${difference.field} differs from recording ${expected.n} (was ${difference.was}, now ${difference.now}).`);
    }
    misses.push(miss);
    throw miss;
  };
  return { take, misses, unused: () => entries.filter((entry) => !used.has(entry.n)).map((entry) => entry.n) };
}

/**
 * A fetch that answers from a cassette, without the network: the folder `source`, or the entries a
 * sink was given, in any order (0.99.18). A request that has no recording throws CassetteMissError
 * (kept in `misses` too, since an adapter may wrap what fetch throws). A recorded stream comes in
 * the pieces it arrived in. Public since 0.99.18.
 */
export function replayFetch(source: string | readonly CassetteEntry[], options: ReplayOptions = {}): typeof fetch & ReplayReport {
  const label = options.label ?? (typeof source === "string" ? path.basename(source) : MEMORY_LABEL);
  const entries = typeof source === "string" ? readCassette(source) : inOrder(source, "replayFetch");
  const { take, misses, unused } = matcher(entries, label, options.match ?? "hash");
  const replay = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? (typeof input === "object" && !(input instanceof URL) ? input.signal : undefined);
    signal?.throwIfAborted();
    const request = await recordedRequestOf(input, init);
    const hash = requestHash(request);
    options.onRequest?.({ body: request.body, hash, bytes: Buffer.byteLength(bodyText(request.body)) });
    const entry = take(hash, outlineOf(request.body), () => true, (one) => one.request.url === request.url && one.request.method === request.method, { method: request.method, url: request.url });
    if ("error" in entry.response) throw Object.assign(new Error(entry.response.error.message), { name: entry.response.error.name });
    return responseOf(entry.response, signal);
  };
  return Object.assign(replay as typeof fetch, { misses, unused });
}

/**
 * A fetch that answers from the cassette in `directory` whatever the request is (0.99.16, the size
 * mode): the recording of the request's hash when one is left, else the next recording not used of
 * the same method and URL, else the next not used. So the recorded model turns come back in order
 * while the requests are those this build makes. A request with no recording left throws
 * CassetteMissError. `misses` and `unused` as for `replayFetch`; `changed` counts the requests
 * answered by a recording of another hash.
 */
export function lenientFetch(directory: string, options: Pick<ReplayOptions, "label" | "onRequest"> = {}): typeof fetch & ReplayReport & { changed(): number } {
  const label = options.label ?? path.basename(directory);
  const entries = readCassette(directory);
  const used = new Set<number>();
  const misses: CassetteMissError[] = [];
  let changed = 0;
  let requests = 0;
  const replay = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? (typeof input === "object" && !(input instanceof URL) ? input.signal : undefined);
    signal?.throwIfAborted();
    const request = await recordedRequestOf(input, init);
    const hash = requestHash(request);
    const n = ++requests;
    options.onRequest?.({ body: request.body, hash, bytes: Buffer.byteLength(bodyText(request.body)) });
    const open = entries.filter((entry) => !used.has(entry.n));
    const same = open.find((entry) => entry.request.hash === hash);
    const entry = same ?? open.find((one) => one.request.url === request.url && one.request.method === request.method) ?? open[0];
    if (!entry) {
      const miss = new CassetteMissError(label, n, "request", `the recording has no request left (it holds ${entries.length}).`);
      misses.push(miss);
      throw miss;
    }
    used.add(entry.n);
    if (!same) changed++;
    if ("error" in entry.response) throw Object.assign(new Error(entry.response.error.message), { name: entry.response.error.name });
    return responseOf(entry.response, signal);
  };
  return Object.assign(replay as typeof fetch, { misses, unused: () => entries.filter((entry) => !used.has(entry.n)).map((entry) => entry.n), changed: () => changed });
}

// Models.

/** What a model cassette keeps of the adapter: planning depends on it. */
export type RecordedModel = { id: string; capabilities: ModelCapabilities; generateText: boolean };

/** One call of a model cassette. */
export type ModelEntry = {
  n: number;
  kind: "send" | "generateText";
  request: { hash: string; outline: Outline };
  /** What came back: for send, the text as it was streamed and the reply; for generateText, the text, whether it was cut, and the usage it told. */
  reply?: { deltas?: string[]; reply?: ModelReply; text?: string; truncated?: boolean; usage?: GenerateUsage[] };
  error?: { name: string; message: string; status?: number; kind?: string; retryAfterMs?: number; code?: string };
};

const MODEL_FILE = "model.json";

/** An error as a cassette keeps it: its name, message, and the fields the loop reads. */
function errorOf(error: unknown): NonNullable<ModelEntry["error"]> {
  const failure = (error instanceof Error ? error : new Error(String(error))) as Error & { status?: unknown; kind?: unknown; retryAfterMs?: unknown; code?: unknown };
  return {
    name: failure.name,
    message: failure.message,
    ...(typeof failure.status === "number" ? { status: failure.status } : {}),
    ...(typeof failure.kind === "string" ? { kind: failure.kind } : {}),
    ...(typeof failure.retryAfterMs === "number" ? { retryAfterMs: failure.retryAfterMs } : {}),
    ...(typeof failure.code === "string" ? { code: failure.code } : {}),
  };
}

const errorFrom = (kept: NonNullable<ModelEntry["error"]>) => {
  const { name, message, ...fields } = kept;
  return Object.assign(new Error(message), { name }, fields);
};

/** The request of a part read, without its hooks. */
type ReadRequest = Parameters<GenerateText>[0];
const readBody = (request: ReadRequest) => ({ system: request.system, prompt: request.prompt, maxOutputTokens: request.maxOutputTokens });

/**
 * A model adapter that passes each call to `adapter` and writes it to the folder `target`, or to a
 * sink (0.99.18: `CassetteSink`): first `model.json` with the adapter's id, its capabilities and
 * whether it has generateText (planning depends on them), then `<n>-<hash>.json` for each send and
 * part read, with the request's hash and outline and the reply.
 *
 * It works with any adapter, one of your own included, and keeps no request: no document text
 * that was sent, no key. It keeps each reply whole: what the model wrote, the arguments of its tool
 * calls, the provider's own form of the turn (`raw`), and the notes of each part read, all of which
 * can quote a document. `options.redact` sees each entry before it is written; `model.json` is
 * written as it is. Each request is turned to JSON to be hashed, which takes time in proportion
 * to its size. Public since 0.99.18.
 */
export function recordingModel(adapter: ModelAdapter, target: string | CassetteSink<ModelEntry | RecordedModel>, options: RecordingOptions<ModelEntry> = {}): ModelAdapter {
  const out = writerOf<ModelEntry, RecordedModel>(target, options, (written, entry) => ({ ...written, n: entry.n, kind: entry.kind, request: { ...written.request, hash: entry.request.hash } }));
  out.head(MODEL_FILE, { id: adapter.id, capabilities: adapter.capabilities, generateText: Boolean(adapter.generateText) });
  let count = 0;
  const write = (entry: ModelEntry) => out.entry(fileName(entry.n, entry.request.hash), entry);
  const keyed = (kind: ModelEntry["kind"], body: unknown) => {
    const normalized = normalizeBody(body);
    return { hash: requestHash({ method: kind, url: adapter.id, body: normalized }), outline: outlineOf(normalized) };
  };
  const generate = adapter.generateText;
  return {
    ...adapter,
    id: adapter.id,
    capabilities: adapter.capabilities,
    async send(request: ModelRequest, hooks: SendHooks = {}) {
      const n = ++count;
      const key = keyed("send", JSON.parse(JSON.stringify(request)));
      const deltas: string[] = [];
      try {
        const reply = await adapter.send(request, { ...hooks, ...(hooks.onText ? { onText: (delta: string) => { deltas.push(delta); hooks.onText!(delta); } } : {}) });
        write({ n, kind: "send", request: key, reply: { deltas, reply: JSON.parse(JSON.stringify(reply)) as ModelReply } });
        return reply;
      } catch (error) {
        write({ n, kind: "send", request: key, error: errorOf(error) });
        throw error;
      }
    },
    ...(generate ? {
      generateText: async (request: ReadRequest) => {
        const n = ++count;
        const key = keyed("generateText", readBody(request));
        let truncated = false;
        const usage: GenerateUsage[] = [];
        try {
          const text = await generate({
            ...request,
            onTruncated: () => { truncated = true; request.onTruncated?.(); },
            onUsage: (told) => { usage.push(told); request.onUsage?.(told); },
          });
          write({ n, kind: "generateText", request: key, reply: { text, ...(truncated ? { truncated } : {}), ...(usage.length ? { usage } : {}) } });
          return text;
        } catch (error) {
          write({ n, kind: "generateText", request: key, error: errorOf(error) });
          throw error;
        }
      },
    } : {}),
  };
}

/** A model cassette read from its folder: `model.json`, and the calls in the order they were recorded. */
function readModelCassette(directory: string): { model: RecordedModel; entries: ModelEntry[] } {
  const model = JSON.parse(readFileSync(path.join(directory, MODEL_FILE), "utf8")) as RecordedModel;
  const entries = readdirSync(directory)
    .filter((name) => FILE.test(name))
    .map((name) => JSON.parse(readFileSync(path.join(directory, name), "utf8")) as ModelEntry)
    .sort((left, right) => left.n - right.n);
  return { model, entries };
}

/** A model cassette from what a sink was given: the entry without a number is its `model.json`. */
function modelCassetteOf(given: ReadonlyArray<ModelEntry | RecordedModel>): { model: RecordedModel; entries: ModelEntry[] } {
  if (!Array.isArray(given)) throw new TypeError("replayModel needs a cassette: the path of its folder, or the list of its entries.");
  const model = given.find((entry): entry is RecordedModel => entry !== null && typeof entry === "object" && !("n" in entry) && typeof (entry as { id?: unknown }).id === "string" && typeof (entry as { capabilities?: unknown }).capabilities === "object");
  if (!model) throw new TypeError("replayModel needs the cassette's model.json among its entries: the first entry the sink was given, with the model's id and capabilities.");
  return { model, entries: inOrder(given.filter((entry): entry is ModelEntry => entry !== model), "replayModel") };
}

/**
 * A model adapter that answers from a model cassette: the folder `source`, or the entries a sink
 * was given, `model.json` among them, in any order (0.99.18). It has the recorded id, capabilities
 * and generateText, and gives each reply, its streamed text given to `onText` again. A call with no
 * recording throws CassetteMissError (kept in `misses` too). Public since 0.99.18.
 */
export function replayModel(source: string | ReadonlyArray<ModelEntry | RecordedModel>, options: ReplayOptions = {}): ModelAdapter & ReplayReport {
  const label = options.label ?? (typeof source === "string" ? path.basename(source) : MEMORY_LABEL);
  const { model, entries } = typeof source === "string" ? readModelCassette(source) : modelCassetteOf(source);
  const { take, misses, unused } = matcher(entries, label, options.match ?? "hash");
  const keyed = (kind: ModelEntry["kind"], body: unknown) => {
    const normalized = normalizeBody(body);
    return { hash: requestHash({ method: kind, url: model.id, body: normalized }), outline: outlineOf(normalized) };
  };
  const adapter: ModelAdapter = {
    id: model.id,
    capabilities: model.capabilities,
    async send(request, hooks = {}) {
      hooks.signal?.throwIfAborted();
      const key = keyed("send", JSON.parse(JSON.stringify(request)));
      const entry = take(key.hash, key.outline, (one) => one.kind === "send");
      if (entry.error) throw errorFrom(entry.error);
      for (const delta of entry.reply?.deltas ?? []) hooks.onText?.(delta);
      return entry.reply!.reply!;
    },
    ...(model.generateText ? {
      generateText: async (request: ReadRequest) => {
        request.signal?.throwIfAborted();
        const key = keyed("generateText", readBody(request));
        const entry = take(key.hash, key.outline, (one) => one.kind === "generateText");
        if (entry.error) throw errorFrom(entry.error);
        if (entry.reply?.truncated) request.onTruncated?.();
        for (const told of entry.reply?.usage ?? []) request.onUsage?.(told);
        return entry.reply?.text ?? "";
      },
    } : {}),
  };
  return Object.assign(adapter, { misses, unused });
}

// Events.

/** A request of a question as its events told it: start and end. */
export type RequestRecord = {
  requestId: string;
  role: string;
  purpose: string;
  model: string;
  turn?: number;
  detail?: string;
  callId?: string;
  estimatedInputTokens?: number;
  /** From its start to its end, retries included. */
  ms?: number;
  outcome?: "ok" | "error";
  usage?: Partial<ModelUsage>;
  finish?: string;
  finishReason?: string;
  toolCalls?: number;
  error?: string;
};

/**
 * A value with every clock reading in it at 0: a `time` that is a number, at any depth. Since
 * 0.99.18 an event carries more than its own: each evidence entry and each refused read has the
 * time its call ended. (The `time` of a line's locator is text of the log line, and stays.)
 */
function clockless<T>(value: T): T {
  if (Array.isArray(value)) return value.map(clockless) as T;
  if (value === null || typeof value !== "object" || ArrayBuffer.isView(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, key === "time" && typeof field === "number" ? 0 : clockless(field)])) as T;
}

/**
 * A listener for `onEvent` that keeps the requests of a question, the notices and the tool calls.
 * Its events are normalized: the run ID becomes "<run>", each time 0, and each duration (`ms`, a
 * retry's `delayMs`) 0, so two runs compare. The requests keep their `ms`: the report's latency.
 */
export function runRecorder(): {
  listener: (event: AskEvent) => void;
  requests(): RequestRecord[];
  events(): AskEvent[];
  notices(): string[];
  tools(): Array<{ tool: string; outcome?: string }>;
  /** The tool calls with the arguments the model sent: "error" for an outcome that is not "ok" (an event's error is generic). */
  calls(): Array<{ tool: string; args: Record<string, unknown>; outcome: "ok" | "error" }>;
} {
  const events: AskEvent[] = [];
  const requests = new Map<string, RequestRecord>();
  const tools = new Map<string, { tool: string; outcome?: string; args?: Record<string, unknown> }>();
  return {
    listener(event) {
      events.push({ ...clockless(event), runId: "<run>", time: 0, ...("ms" in event ? { ms: 0 } : {}), ...("delayMs" in event ? { delayMs: 0 } : {}) } as AskEvent);
      if (event.type === "request.start") {
        requests.set(event.requestId, {
          requestId: event.requestId, role: event.role, purpose: event.purpose, model: event.model,
          ...(event.turn !== undefined ? { turn: event.turn } : {}),
          ...(event.detail !== undefined ? { detail: event.detail } : {}),
          ...(event.callId !== undefined ? { callId: event.callId } : {}),
          ...(event.estimatedInputTokens !== undefined ? { estimatedInputTokens: event.estimatedInputTokens } : {}),
        });
      } else if (event.type === "request.end") {
        const record = requests.get(event.requestId);
        if (!record) return;
        Object.assign(record, {
          ms: event.ms, outcome: event.outcome,
          ...(event.usage ? { usage: event.usage } : {}),
          ...(event.finish !== undefined ? { finish: event.finish } : {}),
          ...(event.finishReason !== undefined ? { finishReason: event.finishReason } : {}),
          ...(event.toolCalls !== undefined ? { toolCalls: event.toolCalls } : {}),
          ...(event.error ? { error: event.error.message } : {}),
        });
      } else if (event.type === "tool.start") {
        tools.set(event.callId, { tool: event.tool, args: event.args });
      } else if (event.type === "tool.end") {
        const call = tools.get(event.callId);
        if (call) call.outcome = event.outcome;
      }
    },
    requests: () => [...requests.values()].map((record) => ({ ...record })),
    events: () => [...events],
    notices: () => events.flatMap((event) => (event.type === "notice" ? [event.code] : [])),
    tools: () => [...tools.values()].map(({ tool, outcome }) => ({ tool, ...(outcome !== undefined ? { outcome } : {}) })),
    calls: () => [...tools.values()].map(({ tool, outcome, args }) => ({ tool, args: args ?? {}, outcome: outcome === undefined || outcome === "ok" ? "ok" as const : "error" as const })),
  };
}
