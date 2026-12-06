// The lines a preview of a source reads (0.99.19): `CitedSource.lines`, and `fetchSourceLines` of
// `llm-large-files/client`. Until 0.99.19 a hover card asked the preview route for the source's
// `from` and `to`, which for a row of a workbook are the row's number and not its line's: the
// card of "Row 4" showed the text of another row.
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type CitedSource, type LargeFiles } from "llm-large-files";
import { fetchSourceLines, sourceLinesQuery } from "llm-large-files/client";
import { fakeModel, says, utf8 } from "./fake-model.js";
import { workbook } from "./xlsx-fixtures.js";

const cell = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
const PEOPLE = [["Name", "City"], ["Dana", "Haifa"], ["Omer", "Eilat"], ["Noa", "Lod"], ["Gil", "Arad"]];
const sheet = () => workbook(PEOPLE.map((row, r) => `<row r="${r + 1}">${row.map((text, c) => cell(`${"AB"[c]}${r + 1}`, text)).join("")}</row>`).join(""));

/** A library with one file, sent whole, and the sources of `answer` about it. */
async function cited(file: { name: string; bytes: Uint8Array }, answer: string) {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 2_000 } });
  const meta = await files.ingest(file);
  const result = await askWithFiles({ files, model: fakeModel([says(answer)]), documentIds: [meta.id], messages: [{ role: "user", text: "?" }], citationMarkers: "remove" });
  return { files, id: meta.id, sources: result.sources ?? [] };
}

/** A `fetch` that answers as the preview route does, from `files.readLines`. */
const routeOf = (files: LargeFiles, asked: string[] = []): typeof fetch => async (input) => {
  const url = new URL(String(input), "http://localhost");
  asked.push(`${url.pathname}?${url.searchParams}`);
  const id = decodeURIComponent(url.pathname.split("/")[3]!);
  const version = url.searchParams.get("version") ?? undefined;
  const found = await files.readLines!(id, [Number(url.searchParams.get("from")), Number(url.searchParams.get("to"))], undefined, { ...(version !== undefined ? { version } : {}), onPreview: null });
  if (found === undefined) return Response.json({ error: "This file is no longer available." }, { status: 404 });
  if ("changed" in found) return Response.json({ error: "changed", code: "changed" }, { status: 409 });
  if ("rejected" in found) return Response.json({ error: "refused", code: "preview_refused" }, { status: 403 });
  return Response.json(found);
};
const url = (id: string) => `/api/documents/${encodeURIComponent(id)}/lines`;

describe("the lines a preview of a source reads", () => {
  it("a row of a workbook: the text line that shows it, not the line of the row's number", async () => {
    const { files, id, sources } = await cited({ name: "people.xlsx", bytes: await sheet() }, "Noa lives in Lod [[people.xlsx:Data:Row 4]], after Dana and Omer [[people.xlsx:Data:Rows 2-3]].");
    expect(sources.map((source) => [source.from, source.to, source.form, source.lines])).toEqual([[4, 4, "row", [6, 6]], [2, 3, "row", [4, 5]]]);
    const asked: string[] = [];
    const row = await fetchSourceLines(sources[0]!, { url, fetch: routeOf(files, asked) });
    expect(row).toEqual({ state: "lines", lines: [{ n: 6, text: "Row 4: | Noa | Lod |" }], truncated: false });
    expect(asked[0]).toBe(`/api/documents/${id}/lines?from=6&to=6&version=${sources[0]!.version}`);
    const rows = await fetchSourceLines(sources[1]!, { url, fetch: routeOf(files) });
    expect(rows).toMatchObject({ state: "lines", lines: [{ n: 4, text: "Row 2: | Dana | Haifa |" }, { n: 5, text: "Row 3: | Omer | Eilat |" }] });
    // What a card read until 0.99.19, by the row's number: another row.
    expect(await files.readLines!(id, [4, 4])).toMatchObject({ lines: [{ n: 4, text: "Row 2: | Dana | Haifa |" }] });
  });

  it("lines of a text file: the cited lines", async () => {
    const { files, sources } = await cited({ name: "app.log", bytes: utf8("start\nERROR disk full\nretry\nstop\n") }, "The disk filled [[app.log:L2]] and it stopped [[app.log:L3-L4]].");
    expect(sources.map((source) => source.lines)).toEqual([[2, 2], [3, 4]]);
    expect(await fetchSourceLines(sources[1]!, { url, fetch: routeOf(files) })).toEqual({ state: "lines", lines: [{ n: 3, text: "retry" }, { n: 4, text: "stop" }], truncated: false });
  });

  it("has none for the file alone, a removed file, no file, and rows whose lines are not known: nothing is asked", async () => {
    const { files, id } = await cited({ name: "app.log", bytes: utf8("start\nstop\n") }, "It stopped [[app.log:L2]].");
    const line: CitedSource = { key: `${id}:2-2`, documentId: id, name: "app.log", version: "v", textVersion: 1, from: 2, to: 2, form: "line", lines: [2, 2], locators: [{ kind: "line", line: 2 }], basis: "text", shown: true, seen: "shown" };
    const asked: string[] = [];
    const never = routeOf(files, asked);
    const { lines: _lines, ...before } = line;
    for (const source of [
      { ...line, from: 0, to: 0, whole: true as const, lines: undefined },
      { ...line, removed: true as const },
      { ...before, documentId: undefined },
      { ...before, form: "row" as const },
    ] as CitedSource[]) {
      expect(sourceLinesQuery(source)).toBeUndefined();
      expect(await fetchSourceLines(source, { url, fetch: never })).toEqual({ state: "none" });
    }
    expect(asked).toEqual([]);
    // A source stored before 0.99.19 has no `lines`: a citation of lines is read by its `from` and `to`.
    expect(sourceLinesQuery(before)).toBe("from=2&to=2&version=v");
  });

  it("says each answer of the route as a state", async () => {
    const { files, sources } = await cited({ name: "app.log", bytes: utf8("start\nERROR disk full\n") }, "The disk filled [[app.log:L2]].");
    const source = sources[0]!;
    expect(await fetchSourceLines({ ...source, version: "0000000000000000" }, { url, fetch: routeOf(files) })).toEqual({ state: "changed" });
    expect(await fetchSourceLines({ ...source, documentId: "doc_ffffffffffffffffffffffffffffffff" }, { url, fetch: routeOf(files) })).toEqual({ state: "removed" });
    const answers = (status: number, headers: Record<string, string> = {}): typeof fetch => async () => Response.json({ error: "x" }, { status, headers });
    expect(await fetchSourceLines(source, { url, fetch: answers(403) })).toEqual({ state: "refused" });
    expect(await fetchSourceLines(source, { url, fetch: answers(401) })).toEqual({ state: "refused" });
    expect(await fetchSourceLines(source, { url, fetch: answers(500) })).toEqual({ state: "unavailable" });
    expect(await fetchSourceLines(source, { url, fetch: answers(503, { "Retry-After": "2" }) })).toEqual({ state: "unavailable", retryAfterMs: 2000 });
    expect(await fetchSourceLines(source, { url, fetch: async () => { throw new TypeError("network"); } })).toEqual({ state: "unavailable" });
    expect(await fetchSourceLines(source, { url, fetch: async () => new Response("not json", { status: 200 }) })).toEqual({ state: "unavailable" });
  });

  it("sends the page's own request options, keeps a query the address has, and rejects only when stopped", async () => {
    const { sources } = await cited({ name: "app.log", bytes: utf8("start\nstop\n") }, "It stopped [[app.log:L2]].");
    const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
    const spy: typeof fetch = async (input, init) => {
      seen.push({ url: String(input), init });
      return Response.json({ lines: [{ n: 2, text: "stop" }], truncated: true });
    };
    expect(await fetchSourceLines(sources[0]!, { url: (id) => `/lines?doc=${id}`, init: { credentials: "include", headers: { "X-Chat": "7" }, method: "POST" }, fetch: spy })).toEqual({ state: "lines", lines: [{ n: 2, text: "stop" }], truncated: true });
    expect(seen[0]!.url).toBe(`/lines?doc=${sources[0]!.documentId}&from=2&to=2&version=${sources[0]!.version}`);
    expect(seen[0]!.init).toMatchObject({ credentials: "include", headers: { "X-Chat": "7" }, method: "GET" });
    const stop = new AbortController();
    stop.abort();
    await expect(fetchSourceLines(sources[0]!, { url, signal: stop.signal, fetch: async (_input, init) => { init!.signal!.throwIfAborted(); return Response.json({}); } })).rejects.toThrow();
  });
});
