# `llm-large-files/testing`

New in 0.9.0. This page lists every export of `llm-large-files/testing`: the fakes that the
library's own tests use, for the tests of your application. A scripted model, a `fetch` for the
real adapters, test documents, the checks of a store of your own, and, since 0.99.18, the record
and replay of what a real model answered. How to write the tests is in the guide
[Testing an integration](../guides/testing.md).

```ts
import {
  calls, CassetteMissError, documentStoreChecks, fakeFetch, fakeModel, httpError, readCassette, recordingFetch, recordingModel, replayFetch, replayModel,
  says, serviceLog, sse, utf8,
} from "llm-large-files/testing";
import type {
  CassetteEntry, CassetteSink, Chunk, DocumentStoreCheck, DocumentStoreChecksOptions, FakeFetch, FakeModel, FakeReply, ModelEntry, Outline, RecordedModel,
  RecordedResponse, RecordingFetchOptions, RecordingOptions, ReplayOptions, ReplayReport, Scripted, Sent, StoreCheckEnvironment, StoreCheckPart,
} from "llm-large-files/testing";
// What the signatures below use from the main entry:
import type { DocumentScope, DocumentStore, GenerateText, GenerateUsage, ModelAdapter, ModelCapabilities, ModelReply, ModelRequest, SendHooks, ToolCall } from "llm-large-files";
```

The entry point depends on no test framework and no other package: it works with Vitest, Jest or
`node:test`. It does nothing when it is loaded. The fakes are code to import in tests, not in your
server. The recorders are the one part a server may import: to keep what its model answered
([Record and replay](#record-and-replay)).

An [`AskResult`](./ask.md#askresult) you build by hand for a test needs `modelText` since 0.99.13,
where the field is required: give it the same text as `text`.

## Contents

- [A scripted model](#a-scripted-model): [`fakeModel()`](#fakemodelscript-options),
  [`says()`](#saystext-more), [`calls()`](#callslist-more), [`httpError()`](#httperrorstatus-message-retryafterms),
  [`Scripted`](#scripted), [`FakeModel`](#fakemodel)
- [A fetch for the real adapters](#a-fetch-for-the-real-adapters): [`fakeFetch()`](#fakefetchreplies),
  [`sse()`](#sseevents), [`FakeFetch`](#fakefetch), [`FakeReply`](#fakereply), [`Sent`](#sent)
- [Test documents](#test-documents): [`utf8()`](#utf8text), [`serviceLog()`](#serviceloglines)
- [Checking a store](#checking-a-store): [`documentStoreChecks()`](#documentstorechecksoptions),
  [`DocumentStoreChecksOptions`](#documentstorechecksoptions-1), [`StoreCheckEnvironment`](#storecheckenvironment),
  [`DocumentStoreCheck`](#documentstorecheck)
- [Record and replay](#record-and-replay) (new in 0.99.18):
  [`recordingFetch()`](#recordingfetchtarget-options), [`replayFetch()`](#replayfetchsource-options),
  [`recordingModel()`](#recordingmodeladapter-target-options), [`replayModel()`](#replaymodelsource-options),
  [`readCassette()`](#readcassettedirectory), [`CassetteMissError`](#cassettemisserror),
  [`CassetteSink`](#cassettesink), [`RecordingOptions`](#recordingoptions),
  [`ReplayOptions`](#replayoptions), [`ReplayReport`](#replayreport),
  [`CassetteEntry`](#cassetteentry), [`ModelEntry` and `RecordedModel`](#modelentry-and-recordedmodel)

## A scripted model

### fakeModel(script, options?)

```ts
declare function fakeModel(
  script: Scripted[],
  options?: Partial<ModelCapabilities> & { id?: string; generateText?: GenerateText },
): FakeModel;
```

A [`ModelAdapter`](./ask.md#modeladapter) that answers each request with the next entry of
`script`. The last entry repeats, so a script of one entry answers every request the same way.

| Entry | What `send` does |
|---|---|
| A reply (`Partial<ModelReply>`) | Returns it, with `text` `""` and `calls` `[]` where it has none. |
| An `Error` | Throws it, as an adapter throws a request that failed. |
| A function `(request, call, hooks)` | Calls it with the request, its number (1 for the first) and the hooks, and uses what it returns (or resolves to) as above. Since 0.99.13 `hooks.onRefresh` is there when the question has an event listener: call it to play a token refreshed after a 401, which the loop tells as a `retry` event with `reason: "auth_refresh"`. |

When the loop passes `hooks.onText` (your code set `onText` or `streamText`, or uses `askStream`),
the text of a reply is passed to it in two pieces, as a stream would arrive.

| Option | Default | What it does |
|---|---|---|
| `id` | `"fake-model"` | The model's `id`: its name in `usage.byModel`. Give two fakes different ones. |
| `generateText` | None | The part reader of whole-file reads. Without it, `analyze_whole_document` is not offered. |
| Any field of [`ModelCapabilities`](./ask.md#modelcapabilities) | `toolFiles: "inside"` (as Gemini's), `pageTokens: 500` | The capabilities: `toolFiles: "none"` for a model that takes no files (no `view_pages`), `appendOnly: true` for a model the loop treats as Claude, `contextTokens` and `maxRequestBytes` to make the budget of a question fit a model. Since 0.99.9, `toolFileTypes: ["image/jpeg"]` for a model shown pages as images, and `documents: { formats: ["pdf"] }` for one sent small visual files as they are. |

### says(text, more?)

```ts
declare function says(text: string, more?: Partial<ModelReply>): Partial<ModelReply>;
```

A reply of text. `more` adds fields: `usage`, `finishReason`, `blockReason`.

### calls(list, more?)

```ts
declare function calls(list: ToolCall[], more?: Partial<ModelReply>): Partial<ModelReply>;
```

A reply that calls tools. Its `raw` is `{ own: [the names of the tools] }`: the turn in a
"provider's own form", so that a test can tell where the loop gives that form back to the model.

### httpError(status, message?, retryAfterMs?)

```ts
declare function httpError(status: number, message?: string, retryAfterMs?: number): Error;
```

An `Error` with a `status` (and a `retryAfterMs`, when given), as an adapter of your own may throw
for an HTTP status. The message is `HTTP <status>` by default. The loop sends a request again
after a status worth trying again (408, 409, 429 or 5xx), and waits `retryAfterMs` when it is
there. It has no `kind`: its status, message and a `code` you add give one, as
[`classifyModelError`](./errors-and-retries.md#classifymodelerrorstatus-message-signals) does, and
a 429 of a quota (`code: "insufficient_quota"`) is not sent again (since 0.9.0). A 413, or a 429
"Request too large … tokens per min", is a `"context_overflow"`: the loop makes the request smaller
and sends it again, or plans the documents again, as for a `ModelRequestError` of that kind (since
0.9.0). For the error classes of the library, throw
[`ModelRequestError`](./errors-and-retries.md#modelrequesterror).

### Scripted

```ts
type Scripted =
  | Partial<ModelReply>
  | Error
  | ((request: ModelRequest, call: number, hooks: SendHooks) => Partial<ModelReply> | Error | Promise<Partial<ModelReply> | Error>);
```

One entry of a script.

### FakeModel

```ts
type FakeModel = ModelAdapter & { readonly requests: ModelRequest[] };
```

`requests` holds every request `send` was called with, in order, failed attempts and requests
sent again included. Each is a copy of the request as it was sent, with a copy of its list of
messages, so that what the loop does later does not change it.

## A fetch for the real adapters

### fakeFetch(replies)

```ts
declare function fakeFetch(replies: FakeReply[]): FakeFetch;
```

A `fetch` that answers from a script, without the network. Give its `fetch` to an adapter: the
`fetch` option of `gemini()`, `askGemini()`, `openAiCompatible()` or `anthropic()`. Each request
gets the next reply, and the last one repeats. A `Response` is answered with a copy (its body can
be read only once), and a function is called with the request and its number (1 for the first).
Every request is recorded in `sent`. It throws a `TypeError` when `replies` is empty.

### sse(events)

```ts
declare function sse(events: unknown[]): Response;
```

A streamed reply: Server-Sent Events, one `data:` line for each event, each object written as JSON.
A string is sent as it is (`"[DONE]"`). The `Content-Type` is `text/event-stream`.

### FakeFetch

```ts
type FakeFetch = { fetch: typeof globalThis.fetch; readonly sent: Sent[] };
```

### FakeReply

```ts
type FakeReply = Response | ((sent: Sent, call: number) => Response | Promise<Response>);
```

### Sent

```ts
type Sent = { url: string; method: string; headers: Record<string, string>; body: Record<string, any> };
```

A request as the adapter sent it. `headers` keep the names the adapter wrote (`Authorization`,
`x-api-key`); headers given as a `Headers` object have their names in lower case. `body` is the
body parsed as JSON, typed loosely so that a test reads into it without a cast, and `{}` when
there is no body or it is not JSON.

## Test documents

### utf8(text)

```ts
declare function utf8(text: string): Uint8Array;
```

The bytes of `text` in UTF-8, as `ingest` takes them.

### serviceLog(lines)

```ts
declare function serviceLog(lines: number): string;
```

A service log of `lines` lines of about 90 characters, the same on every call: an `ERROR` line
every 97 lines (97, 194, …), a `WARN` line every 13, and `INFO` lines in between. 400 lines hold 4
errors; 5,000 lines, about 440 KB, hold 51.

## Checking a store

### documentStoreChecks(options)

```ts
declare function documentStoreChecks(options: DocumentStoreChecksOptions): DocumentStoreCheck[];
```

New in 0.9.0. The checks a [`DocumentStore`](./library.md#documentstore) must pass, as a list: each
has a name, a time limit, and a `run` that rejects with an `Error` saying what the store did wrong.
Give each to your test framework:

```ts
// blob-document-store.test.ts (Vitest; Jest takes the same line with `test`)
import { it } from "vitest";
import { documentStoreChecks } from "llm-large-files/testing";
import { BlobDocumentStore } from "./blob-document-store.js";
import { blobsFor, recordsFor, dropStorage } from "./test-storage.js"; // your own: a bucket prefix and a collection per name

const checks = documentStoreChecks({
  create: ({ storage }) => new BlobDocumentStore(blobsFor(storage), recordsFor(storage)),
  dispose: (_store, { storage }) => dropStorage(storage),
});
for (const check of checks) it(check.name, check.run, check.timeoutMs);
```

With `node:test`: `for (const check of checks) test(check.name, { timeout: check.timeoutMs }, check.run);`.
`run` takes no argument, so Jest does not wait for a `done` callback.

What the checks cover:

- `put` and `get` keep the text exactly (CRLF, Hebrew, an emoji, a byte-order mark inside), and
  copy the metadata on the way in and out.
- An unknown ID gives `undefined`, and `delete` gives `false`.
- Fields of the metadata the store does not know are kept: those a later version adds.
- A field left out comes back absent, never `null`: `owner`, `scope` and others.
- An expired document is read without an error: as `undefined`, or as it was, for the library to
  refuse. The sweep after those reads returns its metadata, and then it is gone: a read must leave
  an expired document for the sweep to remove and tell of (since 0.99.18).
- `delete` removes every part, a second one gives `false`, and two at once do not fail. The original
  and the index of a document written only in part are removed too.
- `readTextRange` gives UTF-8 bytes across characters, fewer or none past the end, and `undefined`
  after a delete ("ranges").
- The line index is kept byte for byte, as a copy, the last one written ("index").
- The original is kept byte for byte, as a copy ("originals").
- `sweep(now)` removes the documents expired at `now`, not at the time of day, every part of them
  (the text, the original and the index), and no other ("sweep"). It returns the metadata of each
  one it removed, as it was put (owner, scope and `appData` included), `[]` when none had expired,
  and nothing of a document an earlier sweep removed (since 0.99.18: a store that returns how many
  fails, and is told what to return). An original or an index the sweep
  left shows when a document is put again under the ID. With `isolatesScopes`, a sweep with a scope
  removes only that scope's, and returns only those.
- The IDs an application may choose ([`APP_DOCUMENT_ID_PATTERN`](./library.md#app_document_id_pattern)).
- Since 0.10.2, when the store has them: `list` gives the documents of a scope, not the deleted
  ones, as copies ("list"); `patchMeta` changes its fields alone, only for the document of that
  `createdAt`, owner and scope, keeps the later expiry, and keeps both of two changes made at once
  ("meta").
- Every method takes a context. Without `requiresScope`, also no context, `{}`, and an owner alone.
- With `requiresScope`: a call without a scope throws a
  [`DocumentScopeError`](./library.md#documentscopeerror) of code `"scope_required"`, and `sweep`
  without one sweeps every scope.
- With `isolatesScopes`: one ID in two scopes is two documents on every method, so the context
  reaches every call, and a document of one scope is missing from another scope and from no scope.
  A wrapper that forwards only the ID fails here.
- Two stores over one storage, as two servers, see each other's writes and deletes ("shared").
  The first store reads the document, the second deletes it, then puts a new one under the ID: the
  first gives `undefined`, then the new text and metadata. A store that keeps what it read, on each
  server, fails here.
- The library over the store, with `wholeDocumentBytes: 0` (every document read by range), gives
  the same metadata, prepared blocks, search and read results, original and delete as over
  `MemoryDocumentStore`.

Each check makes its own store with `create`, over storage of its own (`environment.storage`), and
gives every store it made to `dispose` at the end. The checks pass a scope (and an owner) on most
calls. A check a patch release adds runs only for a method the store did not have before (0.10.2:
`list` and `patchMeta`, checked only when the store has them, and for a subclass of a built-in store
with its own `put`, `get`, `getMeta` or `delete` only when it has its own), so a patch release never
fails a store that passed.

### `DocumentStoreChecksOptions`

```ts
type StoreCheckPart = "originals" | "ranges" | "index" | "sweep" | "shared" | "list" | "meta"; // "list", "meta": new in 0.10.2

type DocumentStoreChecksOptions = {
  create(environment: StoreCheckEnvironment): DocumentStore | Promise<DocumentStore>;
  dispose?(store: DocumentStore, environment: StoreCheckEnvironment): void | Promise<void>;
  isolatesScopes?: boolean;
  requiresScope?: boolean;
  scopeDepth?: number;
  skip?: readonly StoreCheckPart[];
};
```

| Field | Default | What it does |
|---|---|---|
| `create` | Required | Makes a new store over new, empty storage named by `environment.storage`. Called again with the same name, it gives a second store over the same storage, as a second server opens it. Give the store `environment.now` as its clock, if it has one. |
| `dispose` | None | Called at the end of each check for each store it made: close it, and remove its storage. |
| `isolatesScopes` | `false` | The store keeps the documents of each scope apart, as `MemoryDocumentStore` and a scoped `FileDocumentStore` do. Adds the checks of scopes. Leave it false for a store that ignores the context: the library then keeps scopes apart by `meta.scope`. |
| `requiresScope` | `false` | The store refuses a call without a scope, as a `FileDocumentStore` with `scopes` does. The checks then always pass one, and one more checks the refusal. |
| `scopeDepth` | `2` | How many segments the scopes of the checks have, from 1 to 8: `["user-1", "chat-a"]` with 2. |
| `skip` | `[]` | The parts the store does not have: `"originals"` (`putOriginal` and `getOriginal`), `"ranges"` (`readTextRange`), `"index"` (`putIndex` and `getIndex`), `"sweep"`, and `"shared"` for storage two stores cannot share (`MemoryDocumentStore`). A check of a part the store lacks, not skipped, fails and says to skip it. Since 0.10.2, `"list"` (`list`) and `"meta"` (`patchMeta`): those are checked only when the store has them, so a store written for 0.10.1 passes as before; `skip` leaves them out for a store that has them. |

`documentStoreChecks` throws a `TypeError` without `create`, or for a `scopeDepth` outside 1 to 8.

### `StoreCheckEnvironment`

```ts
type StoreCheckEnvironment = {
  readonly now: () => Date;
  readonly storage: string;
  readonly scopes: readonly DocumentScope[];
};
```

| Field | What it holds |
|---|---|
| `now` | The clock of the check: the time it started, rounded down to a second. A check may move it forward. |
| `storage` | A name for the storage of the store, of lowercase letters, digits and `-`, new for each check: a folder, a key prefix, a collection. |
| `scopes` | The two scopes the checks use, `scopeDepth` lowercase segments each, which pass `isSafeScopeSegment`. Make their place first when your store needs it, as for the folders of a `FileDocumentStore` without `createScopeFolders`. |

### `DocumentStoreCheck`

```ts
type DocumentStoreCheck = {
  readonly name: string;
  readonly timeoutMs: number;
  readonly run: () => Promise<void>;
};
```

| Field | What it holds |
|---|---|
| `name` | What the store must do, as a sentence: the name of the test. |
| `timeoutMs` | The time the check may take: 10 s, and 30 s for the check through the library. |
| `run` | Runs the check. It resolves when the store passes, and rejects with an `Error` whose message starts "The store failed the check:" and says what was expected and what came back. When the store throws, the message names the call and its arguments, such as `readTextRange("check-delete", 0, 4, {…})`, and the error the store threw is its `cause`. An error that `create` or `dispose` throws is named after them, and any other after the check. |

How the library's own tests run them on `MemoryDocumentStore` and `FileDocumentStore`, and what to
check by hand besides (a database that is down, writes that fail), is in
[Storage](../guides/storage.md#checking-your-store).

## Record and replay

New in 0.99.18. The recorder of the library's own evals: it writes what a real model answered to a
cassette, and answers from the cassette later, with no network. A cassette is a folder with one
JSON file for each request, or the entries a sink of yours was given. Two layers:

| Layer | Record | Replay | What an entry holds |
|---|---|---|---|
| The network: the `fetch` of `gemini()`, `openAiCompatible()`, `openAiResponses()` or `anthropic()` | `recordingFetch` | `replayFetch` | The provider's response: its status, a few headers, its JSON body or the pieces of its stream as they arrived. |
| The model: any `ModelAdapter`, one of your own included | `recordingModel` | `replayModel` | The reply as the library reads it (`ModelReply`), the text as it was streamed, and the text of each part read. |

In both, an entry holds no body of a request: its hash (what a replay matches by), its size, and
an outline of its fields with each long text as its length and a hash ("412 chars #5f0c21aa"). So
a cassette holds no document text as it was sent, no system text and no question. It holds no key
or token either: of a `fetch` request, the URL is written without its `key` parameter, with the
values of its other parameters redacted (but `alt` and `api-version`), without a user and
password, and with the project of a Vertex AI path replaced by `<project>`; the headers are
written with their values redacted, but those of `content-type`, `accept`, `anthropic-version` and
`anthropic-beta`. The hash is of the normalized request, so a replay with another key, token or
project finds the same recording.

What a cassette does hold is each reply, whole: what the model wrote, the arguments of its tool
calls, and the notes of the parts of a whole-file read. Those can quote a document.
[`redact`](#recordingoptions) sees each entry before it is written.

The guide has the worked samples: [Recorded replies](../guides/testing.md#recorded-replies) for
tests, and
[Recording what a model answered, in your server](../guides/testing.md#recording-what-a-model-answered-in-your-server).

### recordingFetch(target, options?)

```ts
declare function recordingFetch(target: string | CassetteSink<CassetteEntry>, options?: RecordingFetchOptions): typeof fetch;

type RecordingFetchOptions = RecordingOptions<CassetteEntry> & { fetch?: typeof fetch };
```

A `fetch` that sends each request on, and writes it with its response: to the folder `target`
(made when it is not there) as `001-<hash>.json`, `002-<hash>.json`…, or to a
[`CassetteSink`](#cassettesink). Pass it as the `fetch` of an adapter.

- A stream is handed on piece by piece as it arrives, and written when it ends, when it fails
  (with its error, which a replay gives back at the same place), or when the reader cancels it.
- Any other body is read whole, written, and then handed on.
- A request that got no answer is written as its error, and the error is thrown again.
- An abort of the request is not written as an error of the body: a replay that aborts at the
  same place ends the same way.

| Option | Default | What it does |
|---|---|---|
| `fetch` | The global `fetch` | The `fetch` that reaches the provider. |
| `redact`, `maxEntryBytes`, `onError` | None | See [`RecordingOptions`](#recordingoptions). |

It throws a `TypeError` at once when `target` is neither a path nor an object with a `write`
function, or when `redact` or `onError` is given and is not a function, and a `RangeError` when
`maxEntryBytes` is not a number above 0.

### replayFetch(source, options?)

```ts
declare function replayFetch(source: string | readonly CassetteEntry[], options?: ReplayOptions): typeof fetch & ReplayReport;
```

A `fetch` that answers from a cassette: the folder `source`, or the entries a sink was given, in
any order. Each request is normalized and hashed as when it was recorded, and answered with the
recording of that hash; two requests of the same hash get its recordings in the order they were
recorded. A recorded stream comes back in the pieces it arrived in, and one that failed partway
fails at the same place. A request with no recording throws
[`CassetteMissError`](#cassettemisserror). An adapter throws that as a request that failed (it
may be the `cause` of its own error), so read [`misses`](#replayreport) after the run. A folder
that does not exist is a cassette with no entry.

### recordingModel(adapter, target, options?)

```ts
declare function recordingModel(
  adapter: ModelAdapter,
  target: string | CassetteSink<ModelEntry | RecordedModel>,
  options?: RecordingOptions<ModelEntry>,
): ModelAdapter;
```

An adapter that passes each call to `adapter`, and writes it: to the folder `target`, or to a
[`CassetteSink`](#cassettesink). It writes `model.json` when it is made (the adapter's `id`, its
capabilities, and whether it has `generateText`: the plan of a question depends on them), then one
entry for each `send` and each part read (`generateText`), `001-<hash>.json`…, with the reply or
the error. `redact` gets the entries of the calls, not `model.json`.

It numbers its entries from 1: to keep one cassette per question, wrap the adapter for each
question. Each request is turned to JSON to be hashed, which takes time in proportion to its
size; a request that holds the bytes of a file (pages of a PDF) takes the longest.

### replayModel(source, options?)

```ts
declare function replayModel(source: string | ReadonlyArray<ModelEntry | RecordedModel>, options?: ReplayOptions): ModelAdapter & ReplayReport;
```

An adapter that answers from a model cassette: the folder `source`, or the entries a sink was
given, `model.json` among them, in any order. It has the recorded `id` and capabilities, and a
`generateText` when the recorded adapter had one. `send` gives the recorded reply, after passing
its text to `hooks.onText` in the pieces it was streamed in; a recorded error is thrown again,
with its `name`, `status`, `kind`, `retryAfterMs` and `code`. A call with no recording throws
[`CassetteMissError`](#cassettemisserror).

It throws a `TypeError` when the entries hold no `model.json`, and what `readFileSync` throws
when the folder has none.

### readCassette(directory)

```ts
declare function readCassette(directory: string): CassetteEntry[];
```

The entries of a fetch cassette's folder, in the order they were recorded. An empty list when the
folder is not there.

### `CassetteMissError`

```ts
declare class CassetteMissError extends Error {
  readonly cassette: string;
  readonly request: number;
  readonly field: string;
}
```

A replay found no recording for a request. What was sent differs from what was recorded: other
documents or IDs, another question or system text, other options, another version of the library,
or an entry that was not written.

| Field | What it holds |
|---|---|
| `cassette` | The cassette's name: [`label`](#replayoptions), else the folder's name, else `"cassette"`. |
| `request` | Which request of the replay, from 1. |
| `field` | The first field that differs from the recording expected there: `"method"`, `"url"`, a path into the body such as `"systemInstruction.parts[0].text"`, or `"request"` when the cassette has no recording left. |

Its message starts "prompt changed: re-record." and says what the field held and holds, in the
outline's terms: `Case "payments", request 2: contents[1].parts[0].text differs from recording 2
(was 412 chars #5f0c21aa, now 398 chars #c07d11e4). Record the cassette again.` Its `name` is
`"CassetteMissError"`.

### `CassetteSink`

```ts
type CassetteSink<E> = {
  write(name: string, entry: E): void | Promise<void>;
};
```

Where a recorder writes in place of a folder: a database, a bucket, a list in memory. `write` is
called once for each entry, with the name its file would have in a folder
(`"003-1f9a52c07be4d6a8.json"`, and `"model.json"` for the first entry of a model cassette) and
the entry, which is plain JSON. With a sink the recorder touches no file.

A promise that `write` returns is not waited for. A `write` that throws, or whose promise rejects,
is told to [`onError`](#recordingoptions) and fails nothing: recording into a sink never fails or
delays a model request.

### `RecordingOptions`

```ts
type RecordingOptions<E> = {
  redact?: (entry: E) => E | undefined;
  maxEntryBytes?: number;
  onError?: (error: unknown, name: string) => void;
};
```

The options of both recorders. `E` is [`CassetteEntry`](#cassetteentry) for `recordingFetch` and
[`ModelEntry`](#modelentry-and-recordedmodel) for `recordingModel`.

| Option | Default | What it does |
|---|---|---|
| `redact` | None: an entry is written as it is | Called with each entry before it is written. What it returns is written in the entry's place; it may change the entry it is given and return it. `undefined` writes nothing of the entry. The entry's `n`, its `request.hash`, and a model entry's `kind` are written as they were, whatever it returns: a replay matches by them. When it throws, nothing of the entry is written. It runs before the reply is handed on: keep it quick. |
| `maxEntryBytes` | No limit | The most UTF-8 bytes of one entry as JSON without indentation, after `redact`. A larger entry is not written, and a replay stops at its request with a `CassetteMissError`. |
| `onError` | None | Told of an entry that was not written, with the error and the entry's name: `redact` threw, the sink threw or rejected, the file could not be written, or the entry is over `maxEntryBytes` (a `RangeError`). What it throws itself is dropped. |

Without `onError`, a recorder that writes to a folder throws the failure from the model request
(a `fetch` that rejects, a `send` that throws), as a recording for tests always did: a recording
that could not be written should fail its run. One that writes to a sink drops it.

An entry that `redact` changed replays as it was written. When it changed the arguments of a tool
call, the replayed call returns another result, the next request is no longer the recorded one,
and the replay stops there.

### `ReplayOptions`

```ts
type ReplayOptions = {
  match?: "hash" | "order";
  label?: string;
  onRequest?: (request: { body: unknown; hash: string; bytes: number }) => void;
};
```

| Option | Default | What it does |
|---|---|---|
| `match` | `"hash"` | `"hash"`: each request takes a recording of its hash, in recorded order among those of the same hash. `"order"`: each request takes the next recording, which must have its hash: a run that makes the right requests in another order fails. |
| `label` | The folder's name, or `"cassette"` for entries in memory | The name [`CassetteMissError`](#cassettemisserror) gives the cassette. |
| `onRequest` | None | `replayFetch` only: called with each request as it is sent, its normalized body, its hash and the bytes of its body. |

### `ReplayReport`

```ts
type ReplayReport = {
  readonly misses: CassetteMissError[];
  unused(): number[];
};
```

What a replay can say after a run. `misses` holds every `CassetteMissError` it threw, in order.
`unused()` gives the numbers (`n`) of the recordings no request took: a run that made fewer
requests than were recorded.

### `CassetteEntry`

```ts
type CassetteEntry = {
  n: number;
  request: { method: string; url: string; headers: Record<string, string>; hash: string; bytes: number; outline: Outline };
  response: RecordedResponse;
};

type RecordedResponse =
  | { status: number; statusText?: string; headers: Record<string, string>; json?: unknown; text?: string; base64?: string; chunks?: Chunk[]; streamError?: { name: string; message: string } }
  | { error: { name: string; message: string } };

type Chunk = string | { base64: string };
type Outline = null | boolean | number | string | Outline[] | { [key: string]: Outline };
```

One request of a fetch cassette, and what came back.

| Field | What it holds |
|---|---|
| `n` | Its number in the recording, from 1. |
| `request.method`, `request.url`, `request.headers` | As they are written: the URL normalized, the header names in lower case with their values redacted but for the four above. |
| `request.hash` | 16 hex digits of the SHA-256 of the method, the normalized URL and the normalized body (the tool-call IDs an adapter makes itself replaced by placeholders). |
| `request.bytes`, `request.outline` | The UTF-8 bytes of the body, and its outline: its fields down to 6 levels, a short plain value as it is, a longer text as `"412 chars #5f0c21aa"`, a deeper part as its size and a hash. |
| `response` | The status, the headers an adapter reads (`content-type`, `retry-after`, `retry-after-ms`, the two `x-ratelimit-reset-*`), and the body: `json` when it parsed as JSON, else `text`, else `base64`; for a stream, `chunks`, each piece as text, or as base64 when the piece ends inside a character. `streamError` when the body failed after its pieces. `{ error }` when the request got no answer. |

### `ModelEntry` and `RecordedModel`

```ts
type RecordedModel = { id: string; capabilities: ModelCapabilities; generateText: boolean };

type ModelEntry = {
  n: number;
  kind: "send" | "generateText";
  request: { hash: string; outline: Outline };
  reply?: { deltas?: string[]; reply?: ModelReply; text?: string; truncated?: boolean; usage?: GenerateUsage[] };
  error?: { name: string; message: string; status?: number; kind?: string; retryAfterMs?: number; code?: string };
};
```

`RecordedModel` is `model.json`: the first entry of a model cassette. `ModelEntry` is one call.

| Field | What it holds |
|---|---|
| `kind` | `"send"` for a chat request, `"generateText"` for a part read of a whole-file read. |
| `request` | The hash of the request (the `ModelRequest` as JSON; for a part read, its `system`, `prompt` and `maxOutputTokens`) under the adapter's `id`, and its outline. |
| `reply` | For a `send`: `deltas`, the text as it was given to `onText`, and `reply`, the [`ModelReply`](./ask.md#modelreply) as JSON, with the provider's own form of the turn in `raw`. For a part read: `text`, `truncated` when the reply was cut off, and each `usage` it told. |
| `error` | In place of `reply` when the call threw: the error's name and message, and the fields the loop reads. A provider's message is kept as it came. |

