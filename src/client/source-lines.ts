// The lines a source cites, read from the application's preview route for a hover card
// (0.99.19): which lines to ask for, and each answer of the route as a state a page can show.
// Browser-safe: `fetch`, and types.
import type { CitedSource } from "../sources.js";

/**
 * What a preview of a source gave:
 * - "lines": the cited lines, each with its number in the document's text (`truncated` when the
 *   route left some out: more than 50 lines or 8 KB);
 * - "none": the source has no lines to read: a file that was removed, the file alone, no file
 *   decided, rows whose lines are not known. Nothing was asked. Show the card without lines;
 * - "removed": the file is gone, or is not the caller's (404);
 * - "changed": the file was stored again since the answer (409);
 * - "refused": the preview hook refused the lines, or the caller may not ask (401, 403);
 * - "unavailable": anything else: the route failed, or the network did. `retryAfterMs` when the
 *   route said when to ask again.
 * New in 0.99.19.
 */
export type SourceLines =
  | { state: "lines"; lines: Array<{ n: number; text: string }>; truncated: boolean }
  | { state: "none" }
  | { state: "removed" }
  | { state: "changed" }
  | { state: "refused" }
  | { state: "unavailable"; retryAfterMs?: number };

/** `fetchSourceLines`'s options. New in 0.99.19. */
export type FetchSourceLinesOptions = {
  /**
   * The address of the preview route for a document, without its query: where the application
   * mounted `handlers.preview`, such as `(id) => `/api/documents/${encodeURIComponent(id)}/lines``.
   */
  url: (documentId: string) => string;
  /** Sent with the request: `credentials`, `headers`. The method is GET. */
  init?: RequestInit;
  /** Stops the request: a card that closed. The promise then rejects, as `fetch` does. */
  signal?: AbortSignal;
  /** In place of the global `fetch`. */
  fetch?: typeof fetch;
};

/**
 * The query of the preview route for a source, "from=12&to=14&version=…", or undefined when the
 * source has no lines to read. The lines are `source.lines`, which for rows of a workbook are
 * the text lines that show them; a source made before 0.99.19 has none, and its own `from` and
 * `to` are used when it cites lines. New in 0.99.19.
 */
export function sourceLinesQuery(source: CitedSource | Omit<CitedSource, "quote">): string | undefined {
  if (source.removed === true || source.whole === true || source.documentId === undefined) return undefined;
  const lines = Array.isArray(source.lines) ? source.lines : source.form === "line" ? [source.from, source.to] : undefined;
  if (!lines || !Number.isSafeInteger(lines[0]) || !Number.isSafeInteger(lines[1]) || lines[0]! < 1 || lines[1]! < lines[0]!) return undefined;
  const query = new URLSearchParams({ from: String(lines[0]), to: String(lines[1]) });
  if (typeof source.version === "string" && source.version) query.set("version", source.version);
  return query.toString();
}

/**
 * Reads the lines a source cites from the preview route, for its hover card. It resolves with a
 * state for every answer of the route and for a network failure, and rejects only when `signal`
 * stopped it. Show `text` as text, with `dir="auto"`: it is the user's file. New in 0.99.19.
 */
export async function fetchSourceLines(source: CitedSource | Omit<CitedSource, "quote">, options: FetchSourceLinesOptions): Promise<SourceLines> {
  const query = sourceLinesQuery(source);
  if (query === undefined) return { state: "none" };
  const address = options.url(source.documentId!);
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(`${address}${address.includes("?") ? "&" : "?"}${query}`, { ...options.init, method: "GET", ...(options.signal ? { signal: options.signal } : {}) });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return { state: "unavailable" };
  }
  if (response.status === 404) return { state: "removed" };
  if (response.status === 409) return { state: "changed" };
  if (response.status === 401 || response.status === 403) return { state: "refused" };
  if (!response.ok) {
    const after = Number(response.headers.get("Retry-After"));
    return { state: "unavailable", ...(Number.isFinite(after) && after > 0 ? { retryAfterMs: after * 1000 } : {}) };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return { state: "unavailable" };
  }
  const given = (body as { lines?: unknown } | null)?.lines;
  if (!Array.isArray(given)) return { state: "unavailable" };
  const lines = given.flatMap((line: unknown) => {
    const one = line as { n?: unknown; text?: unknown } | null;
    return one && typeof one.n === "number" && typeof one.text === "string" ? [{ n: one.n, text: one.text }] : [];
  });
  return { state: "lines", lines, truncated: (body as { truncated?: unknown }).truncated === true };
}
