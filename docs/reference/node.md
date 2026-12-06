# `llm-large-files/node`

This page lists every export of `llm-large-files/node`: `createDocumentHandlers`, its options and
hooks, and the four HTTP handlers it returns, with the request each one expects and every status
and body it can answer; `uploadAnswerOf`, the rule by which they answer an error;
`createIsolatedExtractors`, which reads PDF and Office files in child processes with a
memory limit and a kill timer; `fileOriginals`, which reads back the uploads your application keeps
in a folder; and `writeSseEvents` and `sseMessageOf`, which send the events of a
question or an ingest to a browser as Server-Sent Events. It is for you if your server runs on Node
and you want uploads, look-ups and deletes of documents without writing the routes yourself (with
the body saved where you keep your uploads, or spooled to disk, if you like), files
from users read apart from your server, or a streamed answer without writing the stream yourself.
How to mount them, what the browser sends, and how to read the stream in the browser are in the
guide [web app](../guides/web-app.md).

```ts
import { createDocumentHandlers, createIsolatedExtractors, fileOriginals, sseMessageOf, uploadAnswerOf, writeSseEvents } from "llm-large-files/node";
import type {
  DocumentHandlerOptions, DocumentHandlers, ErrorBody, IsolatedExtractorOptions, IsolatedExtractors, PreparedUpload, PrepareUploadInfo,
  RemovedContext, SseMessage, SseWriteOptions, UploadAnswer, UploadedContext, UploadedResult, UploadSpoolOptions,
} from "llm-large-files/node";
// What the signatures below use:
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DocumentFormat, DocumentMeta, DocumentScope, Extractor, IngestErrorCode, LargeFiles, OriginalsReader, PdfExtractorOptions } from "llm-large-files";
```

## Contents

- [`createDocumentHandlers()`](#createdocumenthandlersfiles-options)
- [`DocumentHandlerOptions`](#documenthandleroptions), with
  [`getScope`](#what-getscope-returns), [the hooks](#the-hooks-onuploaded-and-onremoved),
  [saving the body: `prepareUpload`](#saving-the-body-prepareupload),
  [spooling: `uploadSpool`](#spooling-uploadspool) and
  [cross-site requests: `refuseCrossSite`](#cross-site-requests-refusecrosssite)
- [`DocumentHandlers`](#documenthandlers): [`upload()`](#uploadrequest-response) and
  [its progress as events](#upload-with-progress-accept-textevent-stream),
  [`list()`](#listrequest-response), [`get()`](#getrequest-response-id),
  [`remove()`](#removerequest-response-id)
- [How errors are answered](#how-errors-are-answered): [`ErrorBody`](#errorbody),
  [`uploadAnswerOf()`](#uploadansweroferror), [`UploadAnswer`](#uploadanswer)
- [Isolated ingest](#isolated-ingest): [`createIsolatedExtractors()`](#createisolatedextractorsoptions),
  [the permission model](#the-permission-model) (new in 0.99.18),
  [`IsolatedExtractorOptions`](#isolatedextractoroptions), [`IsolatedExtractors`](#isolatedextractors)
- [Uploads your application keeps](#uploads-your-application-keeps): [`fileOriginals()`](#fileoriginalsroot)
- [Server-Sent Events](#server-sent-events): [`writeSseEvents()`](#writesseeventsresponse-events-options),
  [`sseMessageOf()`](#ssemessageofevent), [`afterSeqOf()`](#afterseqofrequest), [`SseMessage`](#ssemessage),
  [`SseWriteOptions`](#ssewriteoptions)

### createDocumentHandlers(files, options?)

```ts
declare function createDocumentHandlers(files: LargeFiles, options?: DocumentHandlerOptions): DocumentHandlers;
```

Upload, list, look-up and delete handlers for any Node HTTP server: `node:http` and Express; Fastify
through `request.raw` and `reply.raw`, with a pass-through parser for `application/octet-stream`
and `reply.hijack()`; Next.js API routes on the Node runtime, with `bodyParser: false`. The last two
are not tested in this repository: see [web app](../guides/web-app.md#mount-them-in-plain-nodehttp).
Each takes Node's `IncomingMessage` and `ServerResponse`, answers with JSON itself, errors
included, and never rejects, so it can be called without a `catch`.

| Parameter | Type | Default | What it does |
|---|---|---|---|
| `files` | [`LargeFiles`](./library.md#largefiles) | required | The library that uploads are ingested into and documents are looked up in. Its `maxUploadBytes` ([`LargeFilesOptions`](./library.md#largefilesoptions), 100 MB by default) is the upload limit. |
| `options` | [`DocumentHandlerOptions`](#documenthandleroptions) | `{}` | Who owns a request, how many bytes of uploads are held at once, and how long a body may stop arriving. |

**Returns** the four [`DocumentHandlers`](#documenthandlers). It makes no request and reads no
store. It throws:

- a `RangeError` for a `maxPendingUploadBytes`, `maxSpooledUploadBytes`, `uploadIdleTimeoutMs` or
  `uploadSpool.minBytes` that is not a number in range;
- a `TypeError` when `files` has no `maxUploadBytes` above 0 (a `LargeFiles` of your own, from
  JavaScript, must keep the one of the library it wraps; new in 0.8.2);
- a `TypeError` when the library requires an owner and there is no `getOwner`, or
  `files.access.requireScope` is on and there is no `getScope` (new in 0.9.0). Every request would
  fail otherwise. Since 0.99.9 the library requires an owner unless `files.access.requireOwner` is
  `false`: the default of `createLargeFiles` requires one, and so does a `LargeFiles` of your own
  without `access`, which fails closed (give it `getOwner`, or
  `access: { requireOwner: false, requireScope: false }`). The message names the option:
  "createDocumentHandlers needs getOwner: the library requires an owner on every call (requireOwner, on by default). Give getOwner, or create the library with requireOwner: false.";
- a `TypeError` when `getScope`, `prepareUpload`, `onUploaded` or `onRemoved` is given and is not
  a function (new in 0.9.0);
- a `TypeError` for an `uploadSpool` that is not `true`, `false` or an object, a
  `uploadSpool.directory` that is not a string with something in it, or an `uploadFileMode` that is
  not a whole number from 0 to `0o777` (new in 0.9.0);
- a `TypeError` for a `refuseCrossSite` that is not true or false, an `allowedOrigins` that is not
  an array of http(s) origins, or an `allowedOrigins` without `refuseCrossSite: true` (new in
  0.99.13).

The handlers do not check the method or the path of a request: route each request to the one you
mean. Every response they write has the header `Content-Type: application/json; charset=utf-8`
and a JSON body, except an upload that asks for its progress as events
([below](#upload-with-progress-accept-textevent-stream)). When the response has already started
(`response.headersSent`), they write nothing.

```ts
import { createServer } from "node:http";
import { createLargeFiles, MemoryDocumentStore } from "llm-large-files";
import { createDocumentHandlers } from "llm-large-files/node";

const files = createLargeFiles({ store: new MemoryDocumentStore() });

const documents = createDocumentHandlers(files, {
  getOwner: async (request) => {
    const userId = await signedInUser(request); // your sign-in: the user's ID, or undefined
    if (!userId) throw Object.assign(new Error("Sign in to attach files."), { status: 401 });
    return userId;
  },
});

createServer((request, response) => {
  const { pathname } = new URL(request.url ?? "/", "http://localhost");
  const id = /^\/api\/documents\/([^/]+)$/.exec(pathname)?.[1];
  if (pathname === "/api/documents" && request.method === "POST") return void documents.upload(request, response);
  if (pathname === "/api/documents" && request.method === "GET") return void documents.list(request, response);
  if (id !== undefined && request.method === "GET") return void documents.get(request, response, id);
  if (id !== undefined && request.method === "DELETE") return void documents.remove(request, response, id);
  response.writeHead(404).end();
}).listen(3000);
```

Guide: [web app](../guides/web-app.md), with the Express routes, the browser's `fetch`, and an
upload route of your own for multipart forms or the Fetch API's `Request`.

### `DocumentHandlerOptions`

```ts
type DocumentHandlerOptions = {
  getOwner?: (request: IncomingMessage) => string | undefined | Promise<string | undefined>;
  getScope?: (request: IncomingMessage) => DocumentScope | undefined | Promise<DocumentScope | undefined>;
  onUploaded?: (document: DocumentMeta, context: UploadedContext) => UploadedResult | Promise<UploadedResult>;
  onRemoved?: (id: string, context: RemovedContext) => void | Promise<void>;
  prepareUpload?: (request: IncomingMessage, info: PrepareUploadInfo) => PreparedUpload | void | Promise<PreparedUpload | void>;
  uploadSpool?: boolean | UploadSpoolOptions;
  maxSpooledUploadBytes?: number;
  uploadFileMode?: number;
  maxPendingUploadBytes?: number;
  uploadIdleTimeoutMs?: number;
  refuseCrossSite?: boolean; // new in 0.99.13
  allowedOrigins?: readonly string[]; // new in 0.99.13
};
```

The options of [`createDocumentHandlers()`](#createdocumenthandlersfiles-options).

| Option | Type | Default | What it does |
|---|---|---|---|
| `getOwner` | `(request: IncomingMessage) => string \| undefined \| Promise<string \| undefined>` | none; required unless the library has `requireOwner: false` (since 0.99.9) | The owner of this request, usually the signed-in user's ID. Called at most once per request. In `upload` it runs after the name is read and before the body: an upload without a name is answered `400` without calling it, and a refused upload is never buffered. An empty owner (`""`, or spaces only) is the server's mistake: the upload is answered `500` `{ "error": "Upload failed (empty owner)." }`, before its body is read. So is an owner from JavaScript that is neither a string nor a finite number (`req.user` in place of `req.user.id`, say): `{ "error": "Upload failed (owner is not a string)." }`. Required when the library has `requireOwner` (new in 0.9.0; the default since 0.99.9, and a `LargeFiles` of your own without `access` counts as having it): an owner of `undefined`, or `null` from JavaScript (`req.user?.id ?? null`), is then answered `401` `{ "error": "Sign in first." }`, on every route, before the body is read, and an empty owner `500` "(empty owner)" on every route too. Under `requireOwner: false`, without it every request is anonymous. |
| `getScope` | `(request: IncomingMessage) => DocumentScope \| undefined \| Promise<DocumentScope \| undefined>` | none: no scope | New in 0.9.0. The scope of this request, such as `[userId, chatId]` ([`DocumentScope`](./library.md#documentscope)). Called after `getOwner`, at most once per request, before the body is read, on every route. The upload is stored in that scope, and `get` and `remove` find only documents of that scope. Required when the library has `requireScope`. See [what `getScope` returns](#what-getscope-returns). |
| `onUploaded` | `(document: DocumentMeta, context: UploadedContext) => UploadedResult \| Promise<UploadedResult>` | none | New in 0.9.0. Called once an upload is stored, before it is answered: to record the document in your database, for example. What it returns can add fields to the answer. When it throws, the document is deleted and the upload fails. See [the hooks](#the-hooks-onuploaded-and-onremoved). |
| `onRemoved` | `(id: string, context: RemovedContext) => void \| Promise<void>` | none | New in 0.9.0. Called after `remove` deleted a document, before it answers `{ "deleted": true }`. See [the hooks](#the-hooks-onuploaded-and-onremoved). |
| `prepareUpload` | `(request: IncomingMessage, info: PrepareUploadInfo) => PreparedUpload \| void \| Promise<PreparedUpload \| void>` | none | New in 0.9.0. Called after `getOwner` and `getScope`, before the body is read. Returns the document's `id`, a `path` to save the body to, and the `original` ref of that file, or nothing. With a `path`, the body is written there as it arrives, ingested from the file, and kept once the document is stored. See [saving the body](#saving-the-body-prepareupload). |
| `uploadSpool` | `boolean \| UploadSpoolOptions` | `false` | New in 0.9.0. Writes bodies over `minBytes` (1 MiB), and those without a `Content-Length`, to a temporary file of mode `0o600` in `directory` (`os.tmpdir()`), ingests them from there, and removes the file once the ingest ends. `true` for the defaults. See [spooling](#spooling-uploadspool). |
| `maxSpooledUploadBytes` | `number` | ten times `files.maxUploadBytes` (1 GB by default) | New in 0.9.0. The most bytes of the spool's files at once, counted as `maxPendingUploadBytes` counts memory. An upload that would pass it is answered `503` with `Retry-After: 5` before its body is read. `Infinity` for no limit. A value that is not a number above 0 throws a `RangeError`. |
| `uploadFileMode` | `number` | `0o600` | New in 0.9.0. The mode of the files saved to the `path` of `prepareUpload`, minus the umask of the process. `0o640` lets a group read them: pods of another user that share the volume through a group (`fsGroup`). The spool's files are always `0o600`. |
| `maxPendingUploadBytes` | `number` | twice `files.maxUploadBytes` (200 MB by default) | The most bytes of uploads these handlers hold in memory at once. Since 0.9.0 a body written to a file (the `path` of `prepareUpload`, or `uploadSpool`) does not count. An upload is held whole in memory from the moment its body is read until its ingest ends (on the event-stream path too, also after its client went away). Since 0.9.0 its room is given back, and the body the handler read is freed, before `onUploaded` runs: a hook that waits on your database holds neither. Its room is taken before its body is read: its `Content-Length`, or, when it declares none, `maxUploadBytes` (at most this limit) until the body is read, then its size. One that would bring the uploads held past the limit, while another is held, is answered `503` with `Retry-After: 5` before its body is read (the body is drained as for a `413`); one upload alone is always taken. A client that sends its headers and then nothing holds its room until `uploadIdleTimeoutMs` ends it. `Infinity` for no limit, as before 0.8.2. A value that is not a number above 0 throws a `RangeError` when the handlers are made. New in 0.8.2. |
| `uploadIdleTimeoutMs` | `number` | 30,000 | How long the body of an upload may stop arriving. Past it, the upload is answered `408` `{ "error": "The upload stopped arriving: nothing came for 30 s. Send it again." }` with `Connection: close`, the connection is closed, and the upload's room is given back. It bounds the wait for each piece of the body, not the whole upload: Node's `server.requestTimeout` (300 s by default) bounds that. Since 0.9.0, for a body written to a file (the `path` of `prepareUpload`, or `uploadSpool`), it also bounds each call to the disk: the check of its folders for a link (a `path` with a ref), the opening of the file, each write, and its closing. A volume that stops answering then fails the upload with `503` `{ "error": "Upload failed (ETIMEDOUT)." }` and `Retry-After: 5` (since 0.10.0; a `500` before), and its room is given back. A call to the disk past this time counts as stuck in the process until it ends, as a store call past `storeTimeoutMs` does ([`files.stats().stuckStoreCalls`](./library.md#largefilesstats), new in 0.10.0). The removal of the file is waited for no longer either: past it, the removal goes on alone, and the upload is answered all the same. Since 0.99.10 it also bounds the rest of a body that is read and dropped after an answer sent before the body was read to its end ([upload](#uploadrequest-response), step 6): when nothing comes for this long, the answer ends and the connection is closed. 0 or `Infinity` for no limit. A value below 0 throws a `RangeError`. New in 0.8.2. |
| `refuseCrossSite` | `boolean` | `false` | New in 0.99.13. Refuses, with a `403`, an upload or a delete that a page of another site made a browser send. Without it, a page anywhere can make a signed-in user's browser upload a file into their chat. See [cross-site requests](#cross-site-requests-refusecrosssite). A value that is not true or false throws a `TypeError`. It becomes the default in 1.0. |
| `preview` | `{ onPreview: PreviewHook \| null }` | none | New in 0.99.14. Turns on [`preview`](#previewrequest-response-id), the route of a chip's hover card. `onPreview` is required: the function you pass to `onToolResult`, so a preview shows what the model was shown, or `null` for the stored text. `true` or any other shape is a `TypeError`. |
| `allowedOrigins` | `readonly string[]` | none | New in 0.99.13. The origins of other sites whose pages may upload and delete under `refuseCrossSite`, such as `["https://app.example.com"]`: a scheme (http or https), a host, and a port when it is not the scheme's own, with no path (a trailing `/` is taken). Only with `refuseCrossSite: true`: given without it, even as `[]`, it throws a `TypeError`, and so does an entry that is not such an origin. |

What `getOwner` returns decides what each handler does:

| `getOwner` | `upload` | `get` and `remove` |
|---|---|---|
| Returns a string that is not empty or only spaces | The document is ingested with that `owner`. | They pass `{ owner }`: they find the documents of that owner, and, under `requireOwner: false`, those that have no owner. A document of another owner answers as one that does not exist. |
| Returns `undefined` | Under `requireOwner`, the default since 0.99.9: answered `401` `{ "error": "Sign in first." }`, before the body is read (new in 0.9.0). Under `requireOwner: false` (or without `getOwner` there): the document has no owner, and anyone who has its ID can read it, delete it and ask about it. | Under `requireOwner`: `401` `{ "error": "Sign in first." }`. Under `requireOwner: false`: they pass no owner, and find only documents that have no owner. |
| Returns `""`, spaces only, or `null` from JavaScript | Answered `500` `{ "error": "Upload failed (empty owner)." }`, before the body is read, and nothing is logged. Under `requireOwner`, `null` is a request that is not signed in: `401`, as `undefined` (new in 0.9.0). Such an owner would be one owner shared by every caller without a user: `user?.id ?? ""` gives it for a user who is not signed in. New in 0.6.0: 0.5.0 stored the document with that owner. | Under `requireOwner: false`, as before: they pass it as `owner`, so documents that 0.5.0 stored with the owner `""` stay readable until they expire. Under `requireOwner` (the default), where the library refuses such an owner on every call, `""` or spaces only (`null` is a `401` there, as `undefined`) are answered `500` `{ "error": "The file could not be looked up (empty owner)." }` and `{ "error": "The file could not be deleted (empty owner)." }` without calling it (new in 0.9.0: they called it, and answered its `TypeError` with a bare `500`). |
| Returns, from JavaScript, something that is neither a string nor a finite number: an object such as `req.user`, `true`, `NaN`, an array | Answered `500` `{ "error": "Upload failed (owner is not a string)." }`, before the body is read, and nothing is logged. New in 0.6.0. A finite number is taken as the owner, as before. | Under `requireOwner: false`, they pass it as `owner`, as before. Under `requireOwner` (the default): `500` "(owner is not a string)", as the upload (new in 0.9.0). |
| Throws an `Error` whose `status` (or `statusCode`) is a whole number from 400 to 599, as the `http-errors` package makes them | Answered with that status and `{ "error": <the error's message> }`. | The same. |
| Throws anything else | Answered `500` without the error's message, which may name your hosts: `{ "error": "Upload failed." }` (with the code of a Node system error: "Upload failed (ECONNREFUSED)."). | `500`: "The file could not be looked up." or "The file could not be deleted.", the same way. |

`list` reads the owner as `get` does, and its owner's shape under every rule, as `upload` does: a
list hands out IDs. A request with neither an owner nor a scope is answered `401`
([`list`](#listrequest-response)).

The owner is one opaque string, compared as it is. Pass the same string as `owner` to
`askWithFiles` or `askGemini`, and to `files.getMeta`, `files.getOriginal`, `files.delete` and
`files.list`. To
keep each chat's files apart, give a scope with `getScope` rather than an owner per chat session
([storage](../guides/storage.md)). What ownership protects and what it does not:
[security](../security.md).

#### What `getScope` returns

New in 0.9.0. The scope keeps the documents of one chat apart from those of another, in the
library and, with a scoped [`FileDocumentStore`](./library.md#filedocumentstore), on disk.

| `getScope` | `upload` | `get` and `remove` |
|---|---|---|
| Returns a valid scope: an array of 1 to 8 strings, such as `[userId, chatId]` | The document is stored in that scope (`IngestInput.scope`). | They pass `{ owner, scope }`: a document of another scope answers as one that does not exist, `404` or `{ "deleted": false }`. |
| Returns `undefined` (or `null` from JavaScript), or there is no `getScope` | The document has no scope. Under `requireScope`: answered `500` `{ "error": "Upload failed (no scope)." }`, before the body is read. | They pass no scope: they find only documents without one. Under `requireScope`: `500`, "The file could not be looked up (no scope)." or "The file could not be deleted (no scope).". |
| Returns a scope that is not valid (not an array, a segment with "/" or a control character, more than 8 segments…) | Answered `500` `{ "error": "Upload failed (invalid scope)." }`, before the body is read. It is the server's mistake: the message says nothing more. | `500`, "The file could not be looked up (invalid scope)." or "The file could not be deleted (invalid scope).". |
| Throws an `Error` with a `status` from 400 to 599 | Answered with that status and the error's message, as for `getOwner`. | The same. |
| Throws anything else | `500` "Upload failed.", without the error's message. | `500`, the same way. |

`getScope` runs after `getOwner`: a request refused by `getOwner` never reaches it. The scope a
handler passes is a frozen copy of what `getScope` returned. Pass the same scope to `askWithFiles`.

#### The hooks: `onUploaded` and `onRemoved`

New in 0.9.0. `onUploaded` lets your app record each upload where it keeps its chats, in the same
request, and fail the upload when it cannot:

```ts
import { createLargeFiles, FileDocumentStore } from "llm-large-files";
import { createDocumentHandlers } from "llm-large-files/node";

const files = createLargeFiles({ store: new FileDocumentStore("/data", { scopes: { depth: 2 } }), requireScope: true }); // owner checks are on by default

const documents = createDocumentHandlers(files, {
  getOwner: (request) => userIdOf(request), // your sign-in
  getScope: (request) => [userIdOf(request), chatIdOf(request)], // safe IDs: lowercase letters, digits, "_" and "-"
  onUploaded: async (document, { owner, scope, clientGone }) => {
    // Throw to fail the upload: the document is deleted, and the error is answered.
    const record = await chats.addFile(scope![1]!, { documentId: document.id, name: document.name, owner, clientGone });
    return { answer: { fileNumber: record.number } }; // in the 201, and in ingest.finish.app
  },
  onRemoved: async (id, { scope }) => {
    await chats.removeFile(scope![1]!, id);
  },
});
```

`onUploaded(document, context)`:

- **When.** Once `files.ingest` has stored the document, and before the upload is answered: before
  the `201`, or before `ingest.finish` on the [event-stream path](#upload-with-progress-accept-textevent-stream).
  The answer waits for it, with no time limit: bound the calls of your own (a database's
  timeout), or a hook that hangs leaves the client waiting. The upload's room
  (`maxPendingUploadBytes`) is given back, and the body the handler read is freed, before the hook is called, so a slow
  hook does not hold up other uploads (new in 0.9.0). It is called once per upload, and never for
  an upload that failed.
- **`document`** is the whole [`DocumentMeta`](./library.md#documentmeta), with its `owner` and
  `scope`: for your server, not for the browser.
- **`context`** is an [`UploadedContext`](#uploadedcontext): the `request` (its body is read; the
  bytes are not in the context, unless a framework left them in `request.body`, as `express.raw()`
  does: those stay until the request ends), the `owner` and the `scope` the handler used,
  `clientGone`, the `path` where the body was saved, for an upload that `prepareUpload` gave
  one (new in 0.9.0), and `reused` for a document `dedupe` gave back (new in 0.99.9).
- **A client that went away.** The hook is still called, with `clientGone: true`, for a document
  that was stored. Nobody gets the answer. Record the document, or delete it, as your app needs.
  With the library's own `ingest`, a client that leaves before the ingest ends leaves nothing
  stored, and the hook is not called (new in 0.9.0). So `clientGone` is `true` for a client that
  left after the ingest ended, while its answer waited, or with an `ingest` of your own that does
  not stop on its `signal`.
- **What it returns.** Nothing, or `{ answer }`. `answer` is a plain object that JSON can hold. Its
  fields are added to the `201` JSON; the summary's own fields win when a name is the same. On the
  event-stream path it is `ingest.finish`'s `app` field. Anything it returns without an `answer`
  (a database's own result) adds nothing.
- **When it throws,** or returns an `answer` that is not a plain object JSON can hold, the document
  is deleted (best effort: a delete that fails is not told; since 0.10.0 it is waited for within the
  library's `storeTimeoutMs`, then goes on alone), and the file saved to the `path` of
  [`prepareUpload`](#saving-the-body-prepareupload) is removed. The upload is then answered as an
  error of `ingest` is ([`uploadAnswerOf`](#uploadansweroferror)): an error with a `status` from
  400 to 599 gives that status and its message, and any other error a `500`
  `{ "error": "Upload failed." }`. On the event-stream path, that is the `ingest.error` event, and
  no `ingest.finish` is sent. A document that `dedupe` gave back (`reused: true`, new in 0.99.9) is
  never deleted: it was stored before, by another upload. The upload is answered with the error all
  the same.

`onRemoved(id, context)` is called after `remove` deleted the document (`files.delete` returned
`true`), and before the answer `{ "deleted": true }`. `context` is a [`RemovedContext`](#removedcontext):
the `request`, the `owner` and the `scope`. It is not called for `{ "deleted": false }`. When it
throws, `remove` answers its error, as for an error of `files.delete`; the document is deleted all
the same, and a second `remove` answers `{ "deleted": false }` without calling it again.

##### `UploadedContext`

```ts
type UploadedContext = {
  request: IncomingMessage;
  owner?: string;
  scope?: DocumentScope;
  clientGone: boolean;
  path?: string;
  reused?: true; // new in 0.99.9
};
```

| Field | What it holds |
|---|---|
| `request` | The upload's request, for its headers and URL. Its body has been read. A body a framework left in `request.body` (`express.raw()`) is still there: it is the framework's. |
| `owner` | What `getOwner` returned, when it returned an owner. |
| `scope` | What `getScope` returned, when it returned a scope (a frozen copy). |
| `clientGone` | `true` when the client went away before the hook was called: after the ingest ended, or during an `ingest` of your own that does not stop on its `signal`. |
| `path` | The `path` that `prepareUpload` returned, where the body is saved. Only for such an upload: the file is there while the hook runs, and stays, unless the hook throws. A file of the spool is removed before the hook, and is not told. Not told either for a document `dedupe` gave back (`reused`): no document refers to the file, which is removed before the hook. New in 0.9.0. |
| `reused` | `true` when `dedupe` (from `prepareUpload`) gave back a document stored before, not one this upload stored: it keeps its own name, `createdAt` and `appData`, and the handlers never delete it, even when the hook throws. Absent otherwise. A `LargeFiles` of your own must give back the `DocumentMeta` its library's `ingest` gave, not a copy, for this to be known: the mark is not a field, and a copy loses it (the document is then treated as new). New in 0.99.9. |

##### `UploadedResult`

```ts
type UploadedResult = void | { answer?: Record<string, unknown> };
```

##### `RemovedContext`

```ts
type RemovedContext = { request: IncomingMessage; owner?: string; scope?: DocumentScope };
```

#### Saving the body: `prepareUpload`

New in 0.9.0. An app that keeps each upload in a folder of its own (to show it again, or to let
`view_pages` read it there) can have the handler save the body there, once, as it arrives. The file
is then ingested from its path, and kept by reference: the store keeps no copy.

```ts
import path from "node:path";
import { createLargeFiles, FileDocumentStore } from "llm-large-files";
import { createDocumentHandlers, fileOriginals } from "llm-large-files/node";

const VOLUME = "/data";
const files = createLargeFiles({
  store: new FileDocumentStore(VOLUME, { scopes: { depth: 2 } }),
  keepOriginals: ["pdf"],
  originals: fileOriginals(VOLUME),
  ttlMs: Infinity, // kept as long as the chat, as its uploads are
  requireScope: true, // owner checks are on by default
});

const documents = createDocumentHandlers(files, {
  getOwner: (request) => userIdOf(request), // your sign-in
  getScope: (request) => [userIdOf(request), chatIdOf(request)],
  prepareUpload: async (_request, { scope }) => {
    const id = await uploads.newId(); // your database: lowercase letters, digits, "_" and "-"
    // <user>/<chat>/uploads is made with the chat (below): the handler makes no folder.
    const ref = [...scope!, "uploads", id].join("/"); // <user>/<chat>/uploads/<id>
    return { id, path: path.join(VOLUME, ref), original: { ref } };
  },
});
```

The folders are yours: the handler makes no folder. Make `<user>/<chat>/uploads` when the chat is
made, with `mode: 0o700`, as
[the web app guide](../guides/web-app.md#save-each-upload-where-you-keep-it-prepareupload) says:
`mkdir(path.join(VOLUME, user, chat, "uploads"), { recursive: true, mode: 0o700 })`, with the IDs
checked first ([Storage](../guides/storage.md#files-in-a-folder-per-user-or-per-chat)). Without it,
every upload is answered `500` `{ "error": "Upload failed (ENOENT)." }`, even when the chat's own
folder is there.

`prepareUpload(request, info)`:

- **When.** After `getOwner` and `getScope`, and after a `Content-Length` over `maxUploadBytes` is
  answered `413`; before the room of the upload is taken and before its body is read. It is called
  once per upload. An upload can still fail after it (no room, too large, a body that stops, a file
  that cannot be read): choose here, and record the upload in `onUploaded`.
- **`info`** is a [`PrepareUploadInfo`](#prepareuploadinfo): the file's `name` as the document will
  have it (the last part of the name sent, cleaned), and the `owner` and `scope` the handler uses.
  The name is the client's: never build a path from it.
- **What it returns.** Nothing, or a [`PreparedUpload`](#preparedupload). Each field is optional,
  and a field of `null` counts as none:
  - `id`: the document's ID (`IngestInput.id`). A document of that ID already stored fails the
    upload with `409` (`IngestError` `"exists"`).
  - `path`: an absolute path where the body is saved. See below.
  - `original`: `{ ref }` of the saved file, for `LargeFilesOptions.originals`
    (`IngestInput.original`). Only with `path`: the handler does not make a ref of a path, and does
    not check that the ref names the file at `path` (a reader of your own may have refs of its
    own). With `fileOriginals(root)`, the path is `<root>/<ref>`: see the folders below.
    Without `original`, the file is saved and ingested all the same, and a store with `putOriginal`
    keeps its own copy, as `keepOriginals` says. A library without `originals` refuses a ref
    (`TypeError`): `500` "Upload failed.", and the file is removed.
  - `dedupe` (new in 0.99.9): `true` passes `IngestInput.dedupe`. When the store already has a
    document of the request's owner and scope whose file has the same SHA-256, the upload gives
    back that document (`201` with its summary, its expiry counted again), `onUploaded` is told
    `reused: true`, and the file saved to `path` for this upload is removed before the hook, since
    no document refers to it. Not with `id`. It needs a store with `list`: another fails the upload
    with `500` "Upload failed." once the body is read, and nothing is stored.
  - `appData` (new in 0.99.9): passes `IngestInput.appData`, the application's own data about the
    document, a JSON object of at most `MAX_APP_DATA_BYTES` (16 KB) as JSON. It is checked here, as
    `ingest` checks it, before the body is read. Build it on the server: never pass on what a
    client sent as it is. It is kept in the metadata, never in the answer or `ingest.finish`, and
    not applied to a document `dedupe` gave back, which keeps its own.
  - Anything else (a relative path, an ID that is not a string, a ref without a path, a `dedupe`
    that is not `true` or `false`, `dedupe: true` with an `id`, an `appData` that is not a JSON
    object or is too large) is the server's mistake: `500` `{ "error": "Upload failed." }`, before
    the body is read.
- **When it throws,** the upload is answered as for `getOwner`: an error with a `status` from 400
  to 599 gives that status and its message, and any other error a `500` "Upload failed.". Nothing
  is written.

With a `path`:

- **The file is made new.** It is opened with `"wx"` and mode `uploadFileMode` (`0o600`), minus the
  umask. A file already at the path, or a link (even one that points nowhere), is never written
  through: the upload is answered `409` `{ "error": "A file is already saved for this upload." }`,
  before its body is read, and what is there stays as it is. That `409` is not an `IngestError`,
  and has no `code`: `"exists"` is the code of a taken ID.
- **Its folder must exist.** The handler makes no folder. A folder that is not there is answered
  `500` `{ "error": "Upload failed (ENOENT)." }`. A chat your app deleted should be refused before,
  in `getScope` or `prepareUpload`, with a `404`.
- **No link in its folders, with a ref.** `"wx"` refuses a link only at the file's own name: a link
  in a folder above it (`uploads` pointing to another disk) is followed. `fileOriginals` refuses a
  link at any level below its root, so such a file could never be read back. So when the path ends
  with the ref of `original` (`<root>/<ref>`), the handler checks the folders from that root down
  before it reads the body. A link among them is answered `500`
  `{ "error": "Upload failed (ELOOP)." }`, and nothing is written. The root itself may be a link,
  as for `fileOriginals`. A ref that is not the end of the path is not checked. The check is
  waited for no longer than `uploadIdleTimeoutMs`: a volume that stops answering is answered `503`
  `{ "error": "Upload failed (ETIMEDOUT)." }` with `Retry-After: 5` (a `500` before 0.10.0), and
  nothing is written.
- **The body is written as it arrives,** under the same limits as in memory: a body over
  `maxUploadBytes` is answered `413`, and one that stops arriving for `uploadIdleTimeoutMs` `408`.
  A disk that is full (`ENOSPC`, `EDQUOT`) is answered `503`
  `{ "error": "The server has no room for this file right now. Try again later." }` with
  `Retry-After: 30`. Each call to the disk (the opening, each write, the closing) is waited for no
  longer than `uploadIdleTimeoutMs`: a volume that stops answering is answered `503`
  `{ "error": "Upload failed (ETIMEDOUT)." }` with `Retry-After: 5` (a `500` before 0.10.0). A body
  a framework already read (`express.raw()`) is written whole.
- **It is ingested from the file:** `files.ingest({ name, source: { path }, id, original, … })`
  ([`IngestFromSource`](./library.md#ingestfromsource)). The body is never held in memory, and the
  upload takes no room of `maxPendingUploadBytes` or `maxSpooledUploadBytes`: it is on your disk.
- **It stays once the document is stored.** It is yours: `onUploaded` is told its `path`, and the
  library never removes it, even when the document is deleted or expires. Remove it yourself, in
  `onRemoved` or with its chat. A document that expires (`ttlMs`) is removed without a call to
  `onRemoved`, and leaves its file: keep the documents as long as their chat (`ttlMs: Infinity`, as
  above), or remove the files with the chat. Since 0.99.18 there is a third way: `files.sweep()`
  returns the metadata of each expired document it removed, its `id` and `scope` among it, so the
  job that sweeps can remove the file and your record of it
  ([Sweeping expired documents](../guides/deployment.md#sweeping-expired-documents)).
- **It is removed when the upload fails,** whatever the reason: too large, a body that stops, a
  client that leaves while the body arrives or while it is ingested, a full disk, a file the ingest
  refuses, an ID that is taken, or `onUploaded` throwing. After a call to the disk that did not
  answer, it is removed at once, or once the volume answers. A file that was already at the path is
  never removed. A server process that is killed in the middle of an upload (past its grace period,
  or out of memory) cannot remove it: the partial file stays, and nothing removes it, since the
  sweep removes only the store's files. Remove such files with a job of your own:
  [Stopping a server](../guides/deployment.md#stopping-a-server).
- **Nothing of it is sent.** The path and the ref are not in the answer, the events, the
  summaries, or anything sent to the model.

#### Spooling: `uploadSpool`

New in 0.9.0. Without it, the handler holds each body whole in memory from the moment it is read
until its ingest ends: `maxPendingUploadBytes` of them at once. With `uploadSpool`, larger bodies go
to a temporary file instead, and are ingested from its path.

```ts
const documents = createDocumentHandlers(files, {
  getOwner: (request) => userIdOf(request),
  uploadSpool: { directory: "/var/spool/uploads" }, // this server's own folder, on a disk
});
```

- **Which bodies.** Those whose `Content-Length` is over `minBytes` (1 MiB by default), and those
  without a `Content-Length` (sent chunked). A smaller body is held in memory, as without a spool,
  and so is a body a framework already read into `request.body`. `minBytes: 0` spools every body
  that has bytes. The `path` of `prepareUpload` wins over the spool.
- **The file.** It is made new in `directory` (`os.tmpdir()` by default, which must exist), named
  `llf-upload-` and a random UUID, opened with `"wx"` and mode `0o600`. The body is written as it
  arrives, under `maxUploadBytes` and `uploadIdleTimeoutMs` (for each piece of the body, and each
  call to the disk), then ingested with `files.ingest({ name, source: { path }, … })`. With
  `createIsolatedExtractors`, a PDF or Office file is read from that path by its child process,
  unless the store keeps a copy of it (`keepOriginals`, a store with `putOriginal`, and no
  `original`): the server then reads it to copy it, and sends the bytes to the child.
- **It is always removed,** once the ingest ends: stored, refused, aborted because the client left,
  or failed. A body that fails while it is written (`413`, `408`, a client that leaves) is removed
  then. `onUploaded` runs after the removal, and is not told the path. A removal is waited for no
  longer than `uploadIdleTimeoutMs`: on a volume that stops answering, the upload is answered and
  gives its room back, and the removal goes on alone. A removal that fails for a moment (another
  process holds the file open, on Windows) is tried four times, then left. A server that stops in
  the middle of an upload leaves its file. Since 0.99.10 the handlers remove such files
  themselves once they are a day old (`sweepAfterMs`): when the handlers are made, and at most once
  an hour after that, when an upload is spooled. Only files named as the spool names them
  (`llf-upload-` and a UUID) and last written more than a day ago are removed, so a folder that
  several server processes share is safe, the default `os.tmpdir()` included; nothing else in the
  folder is touched. To have them gone sooner, give each server process a folder of its own, and
  empty it yourself when the server starts: a disk-backed `emptyDir`, or a folder on the shared
  volume, such as `path.join("/data/spool", os.hostname())`. Both are one folder a pod or a host:
  with several server processes on one, add a number of each process
  ([Deployment](../guides/deployment.md#uploads-and-ingest)). Never empty a folder that several
  servers share: the uploads still arriving or waiting for their turn would lose their files, and
  fail with `500` "Upload failed (ENOENT).".
- **Room.** `maxSpooledUploadBytes` (ten times `maxUploadBytes`) bounds the bytes of the spool's
  files at once, as `maxPendingUploadBytes` bounds memory: an upload takes its `Content-Length`, or
  `maxUploadBytes` without one, before its body is read, then its size once written, until its file
  is removed. One that would pass the limit while others hold room is answered `503` with
  `Retry-After: 5` before its body is read; one upload alone is always taken. A disk that is full is
  answered `503` with `Retry-After: 30`, and the file is removed. A disk that does not answer within
  `uploadIdleTimeoutMs` is answered `503` "Upload failed (ETIMEDOUT)." (a `500` before 0.10.0), and
  gives the room back.
- **Memory.** `maxPendingUploadBytes` then counts only the bodies held in memory. In memory, a body
  without a `Content-Length` takes `maxUploadBytes` of room until it is read, so two of them filled
  the default room and a third was answered `503`. Spooled, they take room on disk.
- **A `LargeFiles` of your own** gets `IngestFromSource` (`source: { path }`, no `bytes`) for a
  spooled or saved body: it must take one. The `ingestInProcess` recipe in
  [deployment](../guides/deployment.md#uploads-and-ingest) sends the path to its process.

Where to put the spool, and why not a memory-backed volume:
[deployment](../guides/deployment.md#uploads-and-ingest).

##### `PrepareUploadInfo`

```ts
type PrepareUploadInfo = { name: string; owner?: string; scope?: DocumentScope };
```

| Field | What it holds |
|---|---|
| `name` | The file's name as the document will have it: the last part of the name sent, without control characters and characters that show nothing (as `files.ingest` cleans it). The client's words: never build a path from it. |
| `owner` | What `getOwner` returned, when it returned an owner. |
| `scope` | What `getScope` returned, when it returned a scope (a frozen copy). |

##### `PreparedUpload`

```ts
type PreparedUpload = { id?: string; path?: string; original?: { ref: string }; dedupe?: boolean; appData?: object }; // dedupe, appData: new in 0.99.9
```

| Field | What it does |
|---|---|
| `id` | The document's ID (`IngestInput.id`): lowercase letters, digits, `_` and `-`, up to 64 characters (`APP_DOCUMENT_ID_PATTERN`). The model sees it: no personal data in it. |
| `path` | An absolute path where the body is saved, made new, then ingested from. The file stays once the document is stored, and is removed when the upload fails. |
| `original` | `{ ref }`: where `LargeFilesOptions.originals` reads the saved file, such as its path under the folder of [`fileOriginals`](#fileoriginalsroot). Only with `path`. When `path` ends with the ref, a link in a folder below that root is refused (`500` "Upload failed (ELOOP)."). |
| `dedupe` | `IngestInput.dedupe`: a file uploaded again gives back the document of the request's owner and scope stored before (`201` with its summary; `onUploaded` is told `reused: true`). Not with `id`. Needs a store with `list`. A reused upload's saved file is removed. New in 0.99.9. |
| `appData` | `IngestInput.appData`: a JSON object of at most `MAX_APP_DATA_BYTES`, checked before the body is read, built on the server. Not applied to a reused document. Never in the answer. New in 0.99.9. |

##### `UploadSpoolOptions`

```ts
type UploadSpoolOptions = { directory?: string; minBytes?: number; sweepAfterMs?: number }; // sweepAfterMs: new in 0.99.10
```

| Field | Default | What it does |
|---|---|---|
| `directory` | `os.tmpdir()` | The folder of the temporary files. It must exist; a relative path is resolved when the handlers are made. |
| `minBytes` | 1 MiB (1,048,576) | Bodies whose `Content-Length` is this many bytes or fewer are held in memory. Larger ones, and those without a `Content-Length`, are spooled. `0` spools every body with bytes; `Infinity` only those without a `Content-Length`. |
| `sweepAfterMs` | 24 hours (86,400,000) | The spool's files in `directory` (`llf-upload-` and a UUID) last written more than this many milliseconds ago are removed when the handlers are made, and at most once an hour after that, when an upload is spooled: what a server killed in the middle of an upload left, and what could not be removed. Keep it longer than any upload takes. A folder, a link, a file of another name, and (on Linux and macOS) a file of another user are never removed. `0` or `Infinity` removes none; a value below 0 throws a `RangeError`. New in 0.99.10. |

#### Cross-site requests: `refuseCrossSite`

New in 0.99.13. The upload route takes a "simple" request, which a browser sends with no
preflight: a form of another site with `enctype="text/plain"`, posted to the route with `?name=`,
reaches it with the signed-in user's cookie, and plants a file in their chat. `refuseCrossSite: true`
refuses such requests on `upload` and `remove`, the two routes that change what is stored. `get`
and `list` change nothing, and a browser does not let another site read their answers, so they are
not checked.

A request is checked first, before `getOwner`, any hook, or its body is read, so nothing is stored.
In this order:

1. An `Origin` listed in `allowedOrigins` is allowed.
2. A `Sec-Fetch-Site` that says `cross-site` is refused.
3. A `Sec-Fetch-Site` of `same-origin` is allowed: the browser sets it, and no page can.
4. Otherwise an `Origin` must be the request's own origin, or the request is refused. An `Origin`
   of `null`, or one with a path, is refused.
5. A request with neither `Sec-Fetch-Site` nor `Origin` is allowed: a server or `curl` sends
   neither, and carries no user's cookie unless it was given one. A browser sends at least one with
   every such request.

A refused request is answered `403`
`{ "error": "This request came from a page of another site, and was refused.", "category": "unknown" }`.

The request's own origin is read as the browser wrote the URL: the scheme of the first
`X-Forwarded-Proto`, else `https` on a TLS connection and `http` otherwise, and the host of the
first `X-Forwarded-Host`, else of `Host`. It matters only for a browser that sends no
`Sec-Fetch-Site`. Behind a proxy that changes `Host` or ends TLS without saying so in these
headers, list your site's own origin in `allowedOrigins`, or such a browser's uploads are refused.

```ts
import { createLargeFiles, MemoryDocumentStore } from "llm-large-files";
import { createDocumentHandlers } from "llm-large-files/node";

const files = createLargeFiles({ store: new MemoryDocumentStore() });
const documents = createDocumentHandlers(files, {
  getOwner: (request) => signedInUser(request), // your sign-in: the user's ID, or undefined
  refuseCrossSite: true,
  // Only for pages of another origin that upload on purpose, such as an admin app.
  allowedOrigins: ["https://admin.example.com"],
});
```

Turn it on for any route a browser with a cookie can reach. An app that turns it on from a flag must
leave `allowedOrigins` out when the flag is off: given without `refuseCrossSite: true`, it throws.
Tested with the headers browsers send, not in a real browser.

### `DocumentHandlers`

```ts
type DocumentHandlers = {
  upload(request: IncomingMessage, response: ServerResponse): Promise<void>;
  get(request: IncomingMessage, response: ServerResponse, id: string): Promise<void>;
  remove(request: IncomingMessage, response: ServerResponse, id: string): Promise<void>;
  list(request: IncomingMessage, response: ServerResponse): Promise<void>; // new in 0.99.9
  stats(): DocumentHandlerStats; // new in 0.10.0
};
```

What [`createDocumentHandlers()`](#createdocumenthandlersfiles-options) returns. Each handler's
promise resolves once the response is written; none rejects. `stats()` reads counters
([handlers.stats()](#handlersstats)). Since 0.99.9 `list` is a required member: a
`DocumentHandlers` made by hand (a mock) needs it (TS2741).

| Handler | Route it for | What it does |
|---|---|---|
| [`upload(request, response)`](#uploadrequest-response) | `POST`, such as `/api/documents` | Reads the raw body and ingests it as a document of the request's owner. `201` with its summary, or, with `Accept: text/event-stream`, `200` and the ingest's events ending with the summary. |
| [`list(request, response)`](#listrequest-response) | `GET`, such as `/api/documents` | `200` with `{ "documents": [summary, …] }`: the documents of the request's owner and scope, the oldest first. New in 0.99.9. |
| [`get(request, response, id)`](#getrequest-response-id) | `GET`, such as `/api/documents/:id` | `200` with the document's summary, or `404`. |
| [`remove(request, response, id)`](#removerequest-response-id) | `DELETE`, such as `/api/documents/:id` | Deletes the document. `200` with `{ "deleted": true }` or `{ "deleted": false }`. |

The summary is a [`DocumentSummary`](./library.md#documentsummary), the fields of a document that
are safe to send to a browser: `id`, `name`, `mimeType`, `format`, `bytes`, `lines`,
`estimatedTokens`, `pages` (for a PDF, a PPTX or an XLSX), `encoding` and `replacedCharacters` (for a text
file that was not valid UTF-8, since 0.6.0) and `expiresAt`. It holds no `owner`.

#### upload(request, response)

The request:

| Part | What it must be |
|---|---|
| Method and path | Any: the handler does not check them. Route `POST` to it. |
| Body | The file itself, as raw bytes. Not a multipart form: the handler does not parse one. |
| `X-File-Name` header | The file name, URI-encoded with `encodeURIComponent` so that any name survives a header. It is decoded with `decodeURIComponent` (a value that does not decode is used as it is) and trimmed. |
| `?name=` query parameter | The file name, when there is no `X-File-Name`. One of the two is required. |
| `X-File-Type` header | Optional: the MIME type, URI-decoded (a value that does not decode is used as it is). |
| `Content-Type` header | The MIME type when there is no `X-File-Type`, unless it starts with `application/octet-stream`. It is taken as it came: since 0.9.0 it is not URI-decoded, so `%0D%0A` in it stays three characters and cannot become a line break (S11). It is passed to `files.ingest` with its parameters, and `files.ingest` keeps only its type/subtype, in lower case: that is the document's `mimeType`. A `fetch` with a string body sends `text/plain;charset=UTF-8`, and the document's `mimeType` is `text/plain`. The type sets the format when the name has no known extension: `text/csv; charset=utf-8` with the name `data` is read as CSV. With neither header, the document's `mimeType` is `application/octet-stream`. Send `application/octet-stream`, which JSON and form parsers leave alone. |
| `Content-Length` header | Optional. When it is larger than `maxUploadBytes`, the handler answers `413` before it reads anything. |
| `Accept` header | Optional. When it names `text/event-stream`, the ingest is answered with its progress as Server-Sent Events: see [upload with progress](#upload-with-progress-accept-textevent-stream). New in 0.7.0. |

`files.ingest` then keeps the last path segment of the name, without control characters and
characters that show nothing, up to 255 characters and never cut in the middle of a character, and takes the format
from the name's extension first, then from the MIME type
([`detectFormat`](./library.md#detectformatname-mimetype-bytes)).

What it does, in order:

1. With `refuseCrossSite`, answers `403` a request from a page of another site
   ([cross-site requests](#cross-site-requests-refusecrosssite); new in 0.99.13). Then reads the
   name. Without one, it answers `400`.
2. Calls `getOwner`, and checks what it returned: `""`, spaces only or `null`, or from JavaScript
   a value that is neither a string nor a finite number, is answered `500` (see
   [`DocumentHandlerOptions`](#documenthandleroptions)). Under `requireOwner`, `undefined` is
   answered `401` (new in 0.9.0).
3. Calls `getScope`, and checks what it returned: a scope that is not valid, or none under
   `requireScope`, is answered `500` ([what `getScope` returns](#what-getscope-returns)). New in
   0.9.0.
4. Answers `413` a `Content-Length`, or a body in `request.body`, over `maxUploadBytes`. Then
   calls `prepareUpload`, when there is one, and checks the folders of a path with a ref (`500`
   "Upload failed (ELOOP)." for a link) ([saving the body](#saving-the-body-prepareupload); new in
   0.9.0).
5. Makes room for the upload: in memory ([`maxPendingUploadBytes`](#documenthandleroptions)), or in
   the spool for a body that is spooled (`maxSpooledUploadBytes`, new in 0.9.0). A body saved to the
   `path` of `prepareUpload` takes none. An upload that would bring the uploads held past the
   limit, while others are held, is answered `503`, before its body is read. New in 0.8.2.
6. Reads the body, up to `files.maxUploadBytes`: into memory, or, new in 0.9.0, into a file as it
   arrives, at the `path` of `prepareUpload` or in the spool (`uploadSpool`). A file is made new
   (`"wx"`): one already at the path is answered `409`, a disk that is full `503` with
   `Retry-After: 30`, and a call to the disk that does not end within `uploadIdleTimeoutMs` `503`
   "Upload failed (ETIMEDOUT)." (a `500` before 0.10.0). On any failure of the body, the file is
   removed.
   - a `Uint8Array` or `Buffer` that a framework left in `request.body` (`express.raw()`) is used
     as the file, with the same limit;
   - an object with fields in `request.body` (`express.json()` on a JSON request) is answered
     `400`;
   - otherwise it reads the request stream, waiting at most `uploadIdleTimeoutMs` (30 s) for each
     piece; past that it answers `408` and closes the connection (new in 0.8.2). Past the limit it stops keeping the bytes, and
     answers `413` at once. The rest of the body is then read and dropped, up to 8 MB, and the
     answer ends when the body does: a client that is still sending reads the `413`, and can send
     its next request on the same keep-alive connection. A body that goes on more than 8 MB past
     that is cut off: the connection is closed, and a client still sending may then get a reset
     (`ECONNRESET`) instead of the answer. Since 0.99.10 so is a rest that is too slow: nothing
     comes for `uploadIdleTimeoutMs` (30 s), or it takes more than two minutes, whatever that
     limit. Before, a client that stopped sending, or sent a byte now and then, kept such a
     connection open until Node's `server.requestTimeout` (5 minutes by default) closed it, and
     for ever on a server that sets that to 0. Closing the connection at once was not chosen: some
     systems (Windows) reset a connection closed while data is still arriving, and the client
     never reads the answer. The same holds for every answer sent before the body was read to its
     end (no name, or a `Content-Length` over the limit, whose body Node would otherwise read
     whole). Before 0.7.1 the rest was left unread, and the connection stayed open with the
     client stuck sending into it. The answer to such a body has no `Content-Length`. A stream
     that another middleware has already read gives no bytes, and the upload is answered `422` as
     an empty file.
7. Ingests it: `files.ingest({ name, bytes, mimeType, owner, scope, signal })`, `mimeType`,
   `owner` and `scope` only when there are any, and the `id` and `original` of `prepareUpload`. A
   body in a file is given as `source: { path }` in place of `bytes` (new in 0.9.0): a file of the
   spool is removed when the ingest ends, and the file of `prepareUpload` when it fails. The ingest may first wait its turn
   (`maxConcurrentIngests` of `createLargeFiles`, 2 by default), for at most `ingestWaitMs` when the
   library has one (new in 0.99.18): past it, the answer is the `503` below. The `signal` aborts when the
   client closes the connection before the answer is sent: the ingest stops between two pages or
   pieces (or leaves the queue), and nothing is stored. The answer then goes to no one.
8. Gives back the upload's room, then calls `onUploaded` with the stored document
   ([the hooks](#the-hooks-onuploaded-and-onremoved)), also when the client went away. When it
   throws, the document is deleted (and the file of `prepareUpload` removed) and the upload is
   answered with its error. New in 0.9.0.
9. Answers `201` with the document's summary, and the fields of `onUploaded`'s `answer`. With
   `Accept: text/event-stream`, steps 7 to 9 are a stream of events instead
   ([below](#upload-with-progress-accept-textevent-stream)).

The responses (each error body is an [`ErrorBody`](#errorbody) since 0.99.13: the table shows its
`error`, and it also has `code`, `category` and `retryAfterMs` as that section says):

| Status | Body | When |
|---|---|---|
| `201` | The [`DocumentSummary`](./library.md#documentsummary) of the new document, with the fields of `onUploaded`'s `answer` (the summary's win) | It was ingested, and `onUploaded`, when there is one, did not throw. |
| `403` | `{ "error": "This request came from a page of another site, and was refused.", "category": "unknown" }` | `refuseCrossSite` is on, and a page of another site sent it ([cross-site requests](#cross-site-requests-refusecrosssite)). The body is not read. New in 0.99.13. |
| `401` | `{ "error": "Sign in first." }` | The library has `requireOwner` (the default since 0.99.9), and `getOwner` returned `undefined` (or `null`). The body is not read. New in 0.9.0. |
| `404` | `{ "error": "This chat no longer exists." }` | The store threw a [`DocumentScopeError`](./library.md#documentscopeerror) of code `"scope_missing"`: the scope's folder is gone (a scoped `FileDocumentStore` whose session folder your app removed). New in 0.9.0: it was `422` with the error's message. |
| `400` | `{ "error": "Name the file with an X-File-Name header or a ?name= query parameter." }` | No name. |
| `400` | `{ "error": "The upload body was already parsed by another middleware. Mount the upload route before body parsers, or send Content-Type: application/octet-stream." }` | `request.body` is an object with fields. |
| `413` | `{ "error": "The file is larger than the 100 MB upload limit." }`, with your `maxUploadBytes` in its place (`512 KB`, `1000 B`) | `Content-Length`, the bytes read, or the `Buffer` in `request.body` are over `maxUploadBytes`. |
| `422` | `{ "error": <the message of files.ingest> }` | The file cannot be read: `files.ingest` threw an [`IngestError`](./library.md#ingesterror), whose `status` is 422. The message says why and is meant for the user: "app.log is empty.", "app.log did not contain any text.", "This file looks binary, not text. Attach a text, log, PDF, Word, PowerPoint, Excel or HTML file.", "This file is gzip-compressed. Decompress it, then attach the text file inside.", "This file is a ZIP archive. Extract it, then attach the text file you need.", an Office file of before 2007 or with a password, a PDF with a password or with no text layer, and a PDF, DOCX, PPTX or XLSX while the optional dependency that reads it is missing ("Reading PDF files needs the optional dependency "unpdf".") or, for a PDF, would stop the server on this Node ("The unpdf installed would stop the whole server at the first PDF file on Node 22, so PDF files are not read. Install unpdf 1.6.1 or later, or run Node 24 or later.", see [defaultExtractors](./library.md#defaultextractors)). A text file is never refused for its encoding. A file past the limits of `createLargeFiles`: more text than `maxTextBytes`, more pages than `maxPdfPages`, longer to read than `ingestTimeoutMs` ("report.pdf took too long to read (more than 2 min). Split it, or save it as plain text, and attach that."), or built to exhaust the server ([every message](../guides/pdfs.md#what-is-refused)). With [`createIsolatedExtractors`](#createisolatedextractorsoptions), also a file whose reader ran out of memory or time. A file of code `"unreadable"`, damaged or not of the type its name says, is answered with fixed words: "This file could not be read. It may be damaged, or not of the type its name says." Its own message is a parser's ("Invalid PDF structure."), or that of an extractor of your own that threw an `Error` (an OCR service's, which may name its host): it stays on the error, for your log. New in 0.9.0: that message was sent. |
| `408` | `{ "error": "The upload stopped arriving: nothing came for 30 s. Send it again." }`, with `Connection: close` | The body stopped arriving for `uploadIdleTimeoutMs`. The connection is closed. New in 0.8.2. |
| `503` | `{ "error": "The server is receiving other files right now. Try again in a moment." }`, with `Retry-After: 5` | Uploads are already held, and this one would bring them past `maxPendingUploadBytes`, or, for a body that is spooled, past `maxSpooledUploadBytes` (new in 0.9.0). Answered before the body is read, also to a request with `Accept: text/event-stream`. New in 0.8.2. |
| `503` | `{ "error": "The server is reading other files right now. Try again in a moment." }`, with `Retry-After: 5` | The isolated readers of [`createIsolatedExtractors`](#createisolatedextractorsoptions) are all busy and their queue is full: an `IngestError` of code `"busy"`. The header is its `retryAfterMs` in seconds, rounded up, at least 1. While they shut down (`close()`): "The server is shutting down. Try again in a moment." New in 0.8.0. Since 0.99.18 the same answer, with `Retry-After: 5`, for an ingest that waited longer than [`ingestWaitMs`](./library.md#createlargefilesoptions) for its turn: the body had arrived, nothing of it was read, and the upload is to be sent again. |
| `409` | `{ "error": "report.pdf: a document with this ID already exists." }` | `files.ingest` threw an `IngestError` of code `"exists"`: a document of the ID the upload was given (`prepareUpload`'s `id`) is there. New in 0.9.0. |
| `409` | `{ "error": "A file is already saved for this upload." }` | A file or a link is already at the `path` of `prepareUpload`. It is not written through, nor removed. The body is not read. It is not an `IngestError`, and has no `code`: `"exists"` is the code of a taken ID (the row above). New in 0.9.0. |
| `503` | `{ "error": "The server has no room for this file right now. Try again later." }`, with `Retry-After: 30` | The disk the body was written to is full (`ENOSPC`, `EDQUOT`): the `path` of `prepareUpload`, or the spool. The file is removed. New in 0.9.0. |
| `503` | `{ "error": "The document could not be stored (ENOSPC). Try again." }`, with `Retry-After: 5` | The store failed while it wrote the document, or did not finish writing it within `ingestTimeoutMs` (code `ETIMEDOUT`): `files.ingest` threw a [`DocumentStoreError`](./library.md#documentstoreerror) of operation `"write"`. The code is shown only when the store's error has one. The store's own message is not sent. New in 0.9.0: it was answered `500` "Upload failed (ENOSPC)." or "Upload failed.", with no `Retry-After`. |
| 400 to 599 | `{ "error": <the error's message> }` | `getOwner`, `getScope`, `prepareUpload`, `onUploaded` or an extractor threw an error with that `status` or `statusCode`. A model's error (`ModelRequestError`) is the exception: it is answered with the status and words of [`errorInfoOf`](./errors-and-retries.md#errorinfooferror), never the provider's. |
| `500` | `{ "error": "Upload failed (empty owner)." }` | `getOwner` returned `""`, spaces only or `null` (`null` is a `401` under `requireOwner`). The body is not read. New in 0.6.0. |
| `500` | `{ "error": "Upload failed (invalid scope)." }` | `getScope` returned a scope that is not valid. The body is not read. New in 0.9.0. |
| `500` | `{ "error": "Upload failed (no scope)." }` | The library has `requireScope`, and `getScope` returned `undefined`. The body is not read. New in 0.9.0. |
| `500` | `{ "error": "Upload failed (owner is not a string)." }` | `getOwner` returned, from JavaScript, something that is neither a string nor a finite number: an object such as `req.user`, `true`, `NaN`, an array. The body is not read. New in 0.6.0. |
| `500` | `{ "error": "Upload failed (ELOOP)." }` | `prepareUpload` gave a `path` that ends with the ref of its `original`, and a folder between that root and the file is a link: `fileOriginals` would never read the file back. Nothing is written, and the body is not read. New in 0.9.0. |
| `503` | `{ "error": "Upload failed (ETIMEDOUT)." }`, with `Retry-After: 5` | A call to the disk for the file of `prepareUpload` or of the spool (the check of its folders for a link, its opening, a write, its closing) did not end within `uploadIdleTimeoutMs`: the volume stopped answering. The upload's room is given back, and the file is removed at once, or once the volume answers. When the check of the folders did not end, nothing is written. New in 0.9.0, a `503` since 0.10.0 (it was a `500`). Also a path upload whose read did not answer within `ingestTimeoutMs` (new in 0.10.0: it was a `422` "took too long to read"), and any other system error that says the disk or a service could not answer just now ([How errors are answered](#how-errors-are-answered)). |
| `500` | `{ "error": "Upload failed (EACCES)." }` | An extractor of your own failed with a Node system error, one with a `code` and a `syscall`; or the file of `prepareUpload` or of the spool could not be made, as `"Upload failed (ENOENT)."` for a folder that is not there (new in 0.9.0). Only the code is passed on, and only when it reads as one (capitals, digits and `_`): since 0.9.0 a code that does not, such as a host a driver put in `code`, is left out, and the answer is "Upload failed.". Since 0.10.0 a code that says the disk or a service could not answer just now (`ETIMEDOUT`, `EBUSY`, `ECONNRESET` and the others under [How errors are answered](#how-errors-are-answered)), or a full disk (`ENOSPC`, `EDQUOT`), is a `503` with `Retry-After` instead, in the same words: `{ "error": "Upload failed (ENOSPC)." }` with `Retry-After: 30`. |
| `500` | `{ "error": "Upload failed." }` | `getOwner`, `getScope` or `prepareUpload` threw an error without a status, or `prepareUpload` returned a value that is not a `PreparedUpload` (a relative path, an ID that is not a string, a ref without a path): the body is not read (`prepareUpload` is new in 0.9.0). Or the request body could not be read: the client went away, or a proxy cut the upload. Node's error for a client that went away has a `code` (`ECONNRESET`) but no `syscall`, so no code is added. An error of one of these kinds that has a `code` and a `syscall` is answered as in the row above, with its code. |
| `500` | `{ "error": "Upload failed." }` | `files.ingest` or `onUploaded` threw an error that is none of the above: not an `IngestError`, with no status and no system error's `code` and `syscall`. Its message is not sent: it may name a host, as a database driver's does. A `DocumentScopeError` of code `"scope_invalid"` or `"scope_required"`, the server's mistake, is answered so too. New in 0.9.0: an `Error` of a `LargeFiles` of your own was answered `422` with its message (S12). So is a value that is not an `Error` (an extractor of your own that throws a string, say), as before. |

A store that fails while it writes reaches the handler as a `DocumentStoreError` since 0.9.0, and is
answered `503` with `Retry-After: 5` and its message, which names no path or host. The store's own
error is its `cause`, and the handlers log nothing: log it in your store.

Only an [`IngestError`](./library.md#ingesterror) is answered `422`, since 0.9.0. A `LargeFiles` of
your own that refuses a file must throw one, `new IngestError(code, message)`, as `ingestInProcess`
in [deployment](../guides/deployment.md#uploads-and-ingest) does. A plain `Error` is answered `500`
"Upload failed.", whatever its message. A route of your own around `files.ingest` answers the same
way with [`uploadAnswerOf`](#uploadansweroferror) ([web app](../guides/web-app.md#filesingest-and-its-errors)).
Pass a `DocumentStoreError` on as it is: an `ingest` of your own must not throw a new error in its
place, or must copy its `status` onto the error it throws. [Storage](../guides/storage.md) has the
rules for a store's errors.

#### Upload with progress: `Accept: text/event-stream`

New in 0.7.0. An upload whose `Accept` header names `text/event-stream` is answered with the
ingest's events as Server-Sent Events, so that the page can show how far the server has read the
file: the pages of a PDF, the parts of a DOCX, the writes to the store. Without that header,
nothing changes: `201` and JSON, as above.

The handler reads the `Accept` header this way:

- The header is split at commas into media ranges. One of them must be `text/event-stream`
  itself, in any case, with spaces allowed around it and its parameters
  (`TEXT/Event-Stream ; q=0.5` counts).
- Its `q`, when there is one, must be a number above 0. `q=0` and `q=0.0` keep the JSON answer, and
  so does a `q` that is not a number.
- A wildcard keeps the JSON answer: `*/*` and `text/*` do not ask for events. So does any other
  type, such as `application/json`.
- Other parameters, such as `charset=utf-8`, change nothing.

What stays JSON: every check that runs before the ingest answers as it always did, with its status
and `{ "error": "…" }`, because the stream has not started yet. That is a missing name (`400`), a
refusal or a bad owner from `getOwner` (its status, `401` or `500`), a refusal or a bad scope from
`getScope` (its status, or `500`; new in 0.9.0), a refusal from `prepareUpload` or what it should not
return (its status, or `500`; new in 0.9.0), a body another middleware parsed (`400`), a file over
`maxUploadBytes` (`413`), an upload that finds no room (`503`, new in 0.8.2), a file already at the
path of `prepareUpload` (`409`), a link in the folders of a path with a ref (`500` "ELOOP"), a full
disk (`503`) or a disk that does not answer (`503` "ETIMEDOUT", a `500` before 0.10.0), all new in 0.9.0, and a body that
stops arriving (`408`, new in 0.8.2). Only a file that passes them is answered `200`
with the event-stream headers of [`writeSseEvents()`](#writesseeventsresponse-events-options) and
a `: keep-alive` comment every 15 seconds.

Each message is `id: <seq>`, `event: <type>` and `data: <the event as JSON>`. The events are those
of [`IngestEvent`](./events.md#ingestevent), stamped with `seq` (1, 2, 3… with no gaps), `runId`
("ing_" and 16 hex digits) and `time` (milliseconds since 1970):

| Event | `data` besides `type`, `seq`, `runId` and `time` | When |
|---|---|---|
| `ingest.start` | `name` (cleaned), `format` (what the name and the type say: a text file can still become a log), `bytes` | First. |
| `ingest.queued` | `position`: the upload's place in the line of ingests waiting their turn, 1 for the next to start | After `ingest.start`, once, and only when the ingest has to wait (`maxConcurrentIngests`). With `ingestWaitMs`, an upload that waits longer ends with `ingest.error` of code `"busy"`. New in 0.99.18. |
| `ingest.progress` | `stage` (`"decode"`, `"extract"`, `"check"`, `"pictures"`, `"prepare"`, `"index"` or `"store"`), `done`, `total` (absent when not known), `unit` (`"pages"`, `"parts"`, `"bytes"` or `"characters"`) | At most about every 12 ms for a stage, and once more when the stage ends. A stage with nothing to report may send none ([stages and units](./events.md#stages-and-units)). |
| `ingest.finish` | `document`: the [`DocumentSummary`](./library.md#documentsummary), the same fields as the body of a `201`. `app`: the `answer` of `onUploaded`, when it returned one (new in 0.9.0) | Last, when the document is stored and `onUploaded`, when there is one, is done. |
| `ingest.error` | `error`: `{ "message": …, "status": … }`, the message and status the JSON answer would have, and for a file that could not be read `"code"`, the [`IngestError`](./library.md#ingesterror) code (new in 0.8.0). For a store that failed, `"name": "DocumentStoreError"`; for a scope error, `"name": "DocumentScopeError"` and its `"code"`; for documents that are gone, `"name": "DocumentsNotFoundError"`; for a model's error, its `"kind"` (new in 0.9.0) | Last, when the ingest fails. |

```text
id: 4
event: ingest.finish
data: {"type":"ingest.finish","document":{"id":"doc_f6502d2f94694d709c7db2ec634c8397","name":"b.log","mimeType":"text/plain","format":"log","bytes":81000,"lines":3000,"estimatedTokens":74940,"expiresAt":"2026-11-25T19:09:01.650Z"},"seq":4,"runId":"ing_d19490eacdcd4546","time":1795374541651}
```

- **The stream always ends with one `ingest.finish` or one `ingest.error`.** A file the ingest
  refuses at once (an empty file) still gets `ingest.start`, then `ingest.error`. When an `ingest`
  of your own sends no events at all, the handler adds the last one: then that one event is the
  whole stream, with `seq` 1.
- **`ingest.error` holds what the JSON answer would.** A file that cannot be read gives
  `{ "message": "This file looks binary, not text. …", "status": 422, "code": "not_text" }`, and
  isolated readers that are all busy `{ "message": "The server is reading other files right now. Try
  again in a moment.", "status": 503, "code": "busy" }`, with no `Retry-After` (the headers are
  sent). A store that failed is `{ "message": "The document could not be stored. Try again.", "status": 503 }`
  (since 0.9.0; it was `"Upload failed."` and 500), never the store's own message, which may name a host. An error with a status keeps it. `code` is new in 0.8.0, so that a
  page can say why in its own words. Since 0.9.0 the library's own errors other than a refused file
  also have their `name`: `"DocumentStoreError"` (with `"name"` added to the 503 above),
  `"DocumentScopeError"` with its `code` (`{ "message": "This chat no longer exists.", "status":
  404, "name": "DocumentScopeError", "code": "scope_missing" }`), and `"DocumentsNotFoundError"`.
  A model's error (a `ModelRequestError`, or any error with a `kind`, from an ingest or a hook of
  yours that asks a model) has its `kind`, as in the `EventError` of a question: `{ "message":
  "The model failed on its side (HTTP 503).", "status": 502, "kind": "server" }`. Until 0.9.0 the
  handler's `ingest.error` had no `kind`.
  So [`errorInfoOf`](./errors-and-retries.md#errorinfooferror) reads `ingest.error` as the
  handler answered the error: a store that failed, a chat that is gone, a model's error by its
  kind, each with the status of the JSON answer. An error that is none of these is `"unknown"`
  there, with its status (a hook of yours that threw a `409`). The event carries no wait
  (`retryAfterMs`), and no system error's code for a store: the JSON answer's `Retry-After` and the
  store's message hold them.
- **`onUploaded` runs before `ingest.finish`.** The event waits for it. When it throws, the
  document is deleted, and the stream ends with `ingest.error` holding the error's answer instead
  ([the hooks](#the-hooks-onuploaded-and-onremoved)). New in 0.9.0.
- **The status is `200` whatever happens next.** Once the stream has started, a failure can only be
  an `ingest.error` event.
- **A client that goes away stops the ingest**, as in step 7: nothing is stored, nothing more is
  written, and a file of the spool or of `prepareUpload` is removed. A document stored before the
  client left (the ingest had ended, and the events were still being written), or by an `ingest` of
  your own that does not stop on its `signal`, still goes to `onUploaded`, once, with
  `clientGone: true`, and the file of `prepareUpload` stays with it.
- **The handler still never rejects.**

How to read the stream in the browser: [web app](../guides/web-app.md#upload-with-progress).

#### get(request, response, id)

The request: route `GET` to it; the handler does not check the method. `id` is the document ID,
taken from your route. Nothing else is read but what `getOwner` and `getScope` read. It calls
`files.getMeta(id, { owner, scope })`.

| Status | Body | When |
|---|---|---|
| `200` | The [`DocumentSummary`](./library.md#documentsummary) | The document is there, has not expired, has the owner `getOwner` returned (or no owner, under `requireOwner: false`), and has no scope or the scope `getScope` returned. |
| `404` | `{ "error": "This file is no longer available.", "code": "documents_missing", "category": "missing" }` (`code` and `category` since 0.99.13) | `id` is not a document ID, was never uploaded, has expired or been deleted, or belongs to another owner or another scope; or, under `requireOwner`, has no owner. |
| `401` | `{ "error": "Sign in first." }` | The library has `requireOwner` (the default since 0.99.9), and `getOwner` returned `undefined` (or `null`). New in 0.9.0. |
| 400 to 599 | `{ "error": <the error's message> }` | `getOwner` or `getScope` threw an error with that `status` or `statusCode`. |
| `503` | `{ "error": "The document store could not be read (EIO). Try again." }`, with `Retry-After: 5` | The store could not be read: the message of its [`DocumentStoreError`](./library.md#documentstoreerror), with the code of the system error behind it, when there is one. Since 0.9.0, the status of that error; before, `500` "The file could not be looked up (EIO).". `Retry-After` is new in 0.9.0. |
| `500` | `{ "error": "The file could not be looked up (empty owner)." }` | The library has `requireOwner`, and `getOwner` returned `""` or spaces only; "(owner is not a string)" for an object, as for the upload. `files.getMeta` is not called. New in 0.9.0. |
| `500` | `{ "error": "The file could not be looked up (invalid scope)." }` | `getScope` returned a scope that is not valid; "(no scope)" for none under `requireScope`. New in 0.9.0. |
| `500` | `{ "error": "The file could not be looked up." }` | `getOwner` or `getScope` threw an error without a status. |

#### remove(request, response, id)

The request: route `DELETE` to it; the handler does not check the method. `id` is the document
ID, taken from your route. It deletes the document through `files.delete(id, { owner, scope })`,
which removes it from the store: its text, its index and any kept original, as far as your store's
`delete` does. Then it calls `onRemoved`, when the document was deleted.

| Status | Body | When |
|---|---|---|
| `200` | `{ "deleted": true }` | The document was deleted, and `onRemoved`, when there is one, did not throw. |
| `200` | `{ "deleted": false }` | This owner has no such document in this scope: `id` is not a document ID, was never uploaded, has expired or been deleted, or belongs to another owner or another scope. Also when the store's `delete` returned `false`. It never answers `404`. `onRemoved` is not called. |
| `403` | `{ "error": "This request came from a page of another site, and was refused.", "category": "unknown" }` | `refuseCrossSite` is on, and a page of another site sent it. `getOwner` and `files.delete` are not called. New in 0.99.13. |
| `401` | `{ "error": "Sign in first." }` | The library has `requireOwner` (the default since 0.99.9), and `getOwner` returned `undefined` (or `null`). New in 0.9.0. |
| 400 to 599 | `{ "error": <the error's message> }` | `getOwner`, `getScope` or `onRemoved` threw an error with that `status` or `statusCode`. When `onRemoved` threw, the document is deleted all the same. |
| `503` | `{ "error": "The document store could not be read (EIO). Try again." }`, with `Retry-After: 5` | The look-up before the delete could not read the store, as for `get`. Since 0.9.0. |
| `503` | `{ "error": "The document could not be deleted (EIO). Try again." }`, with `Retry-After: 5` | The store's `delete` failed: `files.delete` threw a `DocumentStoreError` of operation `"delete"`, with the code of the store's error when it has one. Since 0.9.0: it was `500` "The file could not be deleted (EIO).". |
| `500` | `{ "error": "The file could not be deleted (empty owner)." }` | The library has `requireOwner`, and `getOwner` returned `""` or spaces only; "(owner is not a string)" for an object, as for the upload. `files.delete` is not called. New in 0.9.0. |
| `500` | `{ "error": "The file could not be deleted (invalid scope)." }` | `getScope` returned a scope that is not valid; "(no scope)" for none under `requireScope`. New in 0.9.0. |
| `500` | `{ "error": "The file could not be deleted." }` | `getOwner`, `getScope` or `onRemoved` threw an error without a status. |

Since 0.10.0 the delete has a time limit: the library's `storeTimeoutMs` (30 s by default), for the
look-up, the wait for the turn of the library's deletes (one at a time) and the store's `delete`
together, so that the answer comes within it. A store that does not answer within it is answered
`503` `{ "error": "The document could not be deleted (ETIMEDOUT). Try again." }` (or "The document
store could not be read (ETIMEDOUT). Try again." for the look-up), with `Retry-After: 5`; the
delete goes on alone. While the process has `maxStuckStoreCalls` calls stuck, the answer is the same `503`,
with code `STORE_STUCK`, at once. Before, a store that never answered left the request unanswered.

#### preview(request, response, id)

New in 0.99.14. Only with `preview: { onPreview }` in the options: the cited lines of a document,
for a chip's hover card, through [`files.readLines`](./library.md#filesreadlinesid-range-access-options).
Route `GET` to it, such as `GET /api/documents/:id/lines?from=12&to=14&version=…`; `to` defaults to
`from`, and `version` is the source's (`CitedSource.version`).

`from` and `to` are lines of the document's stored text: send the source's `lines` (new in
0.99.19), not its `from` and `to`, which for rows of a workbook are the rows' numbers. In the
browser, `sourceLinesQuery(source)` of `llm-large-files/client` gives the query, and
`fetchSourceLines(source, { url })` asks the route and gives each of its answers as a state
([For a page that draws chips](./ask.md#for-a-page-that-draws-chips)).

```ts
import { createDocumentHandlers } from "llm-large-files/node";

// `files`, `currentUserId`, `scopeOf` and `maskIds` (the function you pass to onToolResult) are yours.
const documents = createDocumentHandlers(files, {
  getOwner: (request) => currentUserId(request),
  getScope: (request) => scopeOf(request),
  preview: { onPreview: maskIds }, // or null: the lines as stored
});
app.get("/api/documents/:id/lines", (req, res) => documents.preview!(req, res, req.params.id));
```

`preview: true`, `{}`, an `onPreview` left out, or a `files` without `readLines` is a `TypeError`
when the handlers are made: a preview goes through a hook you chose, or through none because you
said so. Every answer has `Cache-Control: private, no-store`.

| Status | Body | When |
|---|---|---|
| `200` | `{ document: { id, name }, version, lines: [{ n, text }], truncated }` | The lines, at most 50 and 8 KB. |
| `404` | the body of `get` for a missing document | Never stored, deleted, expired, another owner's or another scope's: one answer, byte for byte. |
| `409` | `{ "error": …, "code": "changed", "category": "missing" }` | `version` is not the document's: it was replaced since the answer. No text. |
| `403` | `{ "error": …, "code": "preview_refused" }` | `onPreview` rejected the lines. No text. |
| `500` | `{ "error": "The preview could not be made.", "category": "unknown" }` | `onPreview` threw, or returned another shape. No text. |
| `400` | `{ "error": … }` | `from` or `to` is not a whole number of 1 or more. |
| `401` | `{ "error": "Sign in first." }` | No owner, under `requireOwner`. |
| `503` | as for `get`, with `Retry-After: 5` | The store could not be read. |

#### list(request, response)

New in 0.99.9. The request: route `GET` to it, such as `GET /api/documents`, the path of the
upload's `POST`; the handler does not check the method or the path. Nothing is read from the
request but what `getOwner` and `getScope` read: no query parameter, header or body of its own, so
the scope comes only from `getScope`. It calls `files.list({ owner, scope })`
([`files.list`](./library.md#fileslistaccess)) and answers the summaries of exactly that owner and
scope, the oldest first, then by ID. There is no paging: one store call reads every document of that
owner and scope.

| Status | Body | When |
|---|---|---|
| `200` | `{ "documents": [DocumentSummary, …] }` | Listed. The array may be empty. A summary holds no owner, scope, `appData`, `sha256` or `original`. |
| `401` | `{ "error": "Sign in first." }` | `getOwner` returned `undefined` (or `null`) under `requireOwner`, the default; or, under `requireOwner: false`, the request has neither an owner nor a scope: its list would hold every document stored without an owner, whose IDs work like passwords. `files.list` is not called. |
| 400 to 599 | `{ "error": <the error's message> }` | `getOwner` or `getScope` threw an error with that `status` or `statusCode`. |
| `404` | `{ "error": "This chat no longer exists." }` | The store threw a `DocumentScopeError` `"scope_missing"`: the chat's folder is gone. |
| `503` | `{ "error": "The document store could not be read (EIO). Try again." }`, with `Retry-After: 5` | The store could not be read, or did not answer within `storeTimeoutMs`, or too many calls are stuck (`STORE_STUCK`), as for `get`. |
| `500` | `{ "error": "The files could not be listed (empty owner)." }` | `getOwner` returned `""` or spaces only, under every rule (a list hands out IDs, as an upload stores them); "(owner is not a string)" for an object. `files.list` is not called. |
| `500` | `{ "error": "The files could not be listed (invalid scope)." }` | `getScope` returned a scope that is not valid; "(no scope)" for none under `requireScope`. |
| `500` | `{ "error": "The files could not be listed." }` | `getOwner` or `getScope` threw an error without a status; the store has no `list` (the library's `TypeError`); or a `LargeFiles` of your own has no `list`. |

#### handlers.stats()

```ts
type DocumentHandlerStats = { memoryBytes: number; spooledBytes: number; uploadsInFlight: number };
```

New in 0.10.0. Counters of these handlers, for metrics and alerts. It reads counters only, and
never waits.

| Field | What it holds |
|---|---|
| `memoryBytes` | The bytes of the bodies of uploads held in memory now, as counted against `maxPendingUploadBytes` (also when that is `Infinity`). |
| `spooledBytes` | The bytes of the files of the spool now (`uploadSpool`), as counted against `maxSpooledUploadBytes` (also when that is `Infinity`). A file saved to the `path` of `prepareUpload` is not counted. |
| `uploadsInFlight` | The uploads these handlers are answering now, from the request to the answer, `onUploaded` included. |

With [`files.stats()`](./library.md#filesstats) it feeds a readiness probe: fail it when this pod
is saturated (uploads in flight past a bound), not when the shared store hangs for a moment
([Deployment](../guides/deployment.md#a-store-that-stops-answering)).

## How errors are answered

The three handlers answer an error by one rule, [`uploadAnswerOf`](#uploadansweroferror). Since
0.9.0 it reads the library's errors by their brand (`IngestError.is` and the others), so it also
knows them when another copy of the package made them:

| Error | Status | `{ "error": … }` |
|---|---|---|
| [`IngestError`](./library.md#ingesterror): a file that could not be read | Its `status`: 422, 413 for `"too_large"`, 409 for `"exists"`, 503 for `"busy"` (with `Retry-After`, its `retryAfterMs` in seconds) | Its message, written for the user. A `413` gets the size message of `upload`. A file of code `"unreadable"` gets "This file could not be read. It may be damaged, or not of the type its name says.": its message is a parser's, or an extractor's of your own (new in 0.9.0). |
| [`DocumentStoreError`](./library.md#documentstoreerror): the store failed, did not answer within `storeTimeoutMs` (code `ETIMEDOUT`, new in 0.10.0), or was not called because too many calls are stuck (`STORE_STUCK`, new in 0.10.0) | 503, with `Retry-After: 5` | Its message, which names what failed and a code, never a path or a host. |
| [`DocumentScopeError`](./library.md#documentscopeerror) `"scope_missing"`: the chat's folder is gone | 404 | "This chat no longer exists." |
| `DocumentScopeError` `"scope_invalid"` or `"scope_required"`: the server's mistake | 500 | What failed: "Upload failed.", "The file could not be looked up.", "The file could not be deleted." |
| A model's error (`ModelRequestError`, or any error with a `kind`) | The status of [`errorInfoOf`](./errors-and-retries.md#errorinfooferror) (429 for `"rate_limit"`, with `Retry-After` when the provider named a wait; 502, 503, 504, 413 or 500 for the others) | `errorInfoOf`'s words ("The model was busy (HTTP 429)."), never the provider's, which can name a project or a key. |
| Any other `Error` whose `status`, or else `statusCode`, is a whole number from 400 to 599 (`http-errors`) | That status. A `503` whose error has a `retryAfterMs` gets `Retry-After`. | Its message, or what failed when it is empty. |
| A Node system error (a `code` and a `syscall`), such as a path `ingest({ source: { path } })` does not read: a link (`ELOOP`), a folder (`EISDIR`), a pipe (`EINVAL`), a file that is not there (`ENOENT`) | 500 | What failed, with the code: "Upload failed (ELOOP).". Never the path, which Node's own messages name. The code is given only when it reads as one (capitals, digits and `_`); a host a driver put in `code` is left out: "Upload failed." (new in 0.9.0). |
| A Node system error that says the disk or a service could not answer just now: `ETIMEDOUT` (a volume that did not answer, or a path upload whose read did not answer within `ingestTimeoutMs`), `ECONNRESET`, `ECONNREFUSED`, `EPIPE`, `EAI_AGAIN`, `EAGAIN`, `EBUSY`, `EMFILE`, `ENFILE`, `ESTALE`, `EHOSTUNREACH`, `ENETUNREACH`; or a full disk, `ENOSPC` and `EDQUOT` | 503, with `Retry-After: 5`, or `Retry-After: 30` for a full disk. New in 0.10.0: it was 500 | "Upload failed (ETIMEDOUT).", as for the row above. |
| Anything else: a plain `Error`, a value that is not an `Error` | 500 | What failed: "Upload failed.". Never the error's own message, which can name paths and hosts of your server. |

Until 0.9.0, `upload` answered any `Error` from `files.ingest` without a status `422` with its
message, as a file that could not be read. A `LargeFiles` of your own whose `ingest` threw a
database driver's error sent its host to the browser (S12). A store that failed was answered
without `Retry-After`.

### `ErrorBody`

```ts
type ErrorBody = { error: string; code?: string; category: ErrorCategory; retryAfterMs?: number };
```

New in 0.99.13, a type from `llm-large-files/node`. The JSON body of every error the handlers
answer (a status of 400 or more), on every route. Before 0.99.13 the body was `{ error }` alone, in
English, so a page in another language could not tell a legacy `.doc` from an empty file. The
`error` words and every status are as they were: a client that reads only `error` is not affected.

| Field | What it holds |
|---|---|
| `error` | The words of the answer, as in the tables above. |
| `code` | The `code` that [`errorInfoOf`](./errors-and-retries.md#errorinfooferror) gives the same error: an `IngestErrorCode` (`"legacy_office"`, `"empty"`, `"unreadable"`, `"too_large"`…), a `ModelErrorKind` for a model's error, `"documents_missing"`, a store's code. Left out when `errorInfoOf` has none. |
| `category` | The `category` of `errorInfoOf`: `"ingest"`, `"store"`, `"missing"`, `"model"`, `"unknown"`… |
| `retryAfterMs` | How long to wait before trying again, when the answer sets `Retry-After`: 5000 for a store that failed, with `Retry-After: 5`. |

Two kinds of answer are not read by `errorInfoOf` of the error, which would take their status for a
model's (a `403` would read as a key the model refused): the handlers' own refusals ("Sign in
first.", a file with no name, a body that stopped arriving, a cross-site request), and an error
with a `status` that a hook of yours threw (`http-errors`). They get `category: "unknown"` and no
`code`, as the upload's `ingest.error` event tells them. A file over `maxUploadBytes` is
`"ingest"` and `"too_large"`, whether the handler or `ingest` refused it.

```text
{ "error": "This is a Word, Excel or PowerPoint file of before 2007 (.doc, .xls, .ppt), … attach that.", "code": "legacy_office", "category": "ingest" }
{ "error": "The document could not be stored (EIO). Try again.", "code": "EIO", "category": "store", "retryAfterMs": 5000 }
```

Map `code`, then `category`, to your own words, and fall back on `error`.

### uploadAnswerOf(error)

```ts
declare function uploadAnswerOf(error: unknown): UploadAnswer;
```

New in 0.9.0. The answer the upload handler gives an error, by the table above, for a route of your
own that ingests files: a multipart form, the Fetch API's `Request`, a job in the background. It
never throws, and reads the errors of every copy of the package. The upload limit's own message of
a `413` is not in it: say it yourself, or keep the error's. It gives no `category`: for a body like
the handlers' [`ErrorBody`](#errorbody), add `errorInfoOf(error).category`, and its `code` for an
error that is not an `IngestError`.

```ts
import type { ServerResponse } from "node:http";
import { uploadAnswerOf } from "llm-large-files/node";

/** Answers an error of files.ingest as createDocumentHandlers would. */
export function answerUploadError(response: ServerResponse, error: unknown): void {
  const { status, error: message, code, retryAfterMs } = uploadAnswerOf(error);
  if (status >= 500) console.error("An upload failed", error); // the error itself, for your log
  const headers: Record<string, string> = { "Content-Type": "application/json; charset=utf-8" };
  if (retryAfterMs !== undefined) headers["Retry-After"] = String(Math.max(1, Math.ceil(retryAfterMs / 1_000)));
  response.writeHead(status, headers).end(JSON.stringify({ error: message, ...(code ? { code } : {}) }));
}
```

### `UploadAnswer`

```ts
type UploadAnswer = { status: number; error: string; code?: IngestErrorCode; retryAfterMs?: number };
```

| Field | What it holds |
|---|---|
| `status` | The HTTP status: 400 to 599. |
| `error` | The `error` of the JSON body ([`ErrorBody`](#errorbody)). Safe to show: it never holds a path, a host or a provider's words. An `"unreadable"` file is told in fixed words, as `errorInfoOf` tells it (new in 0.9.0). What it does hold is the message of an error that has a `status` (one your hooks threw) and of an `IngestError` of another code: keep hosts out of those. Since 0.99.10 the message of an error with a `status` of its own goes without the user name and password of a URL in it (`https://…`), and without the value of a URL parameter named as a key, a token, a secret, a password or a signature: an SDK's error that escapes a hook can hold them. |
| `code` | For an `IngestError`: its code (`"too_large"`, `"busy"`…). |
| `retryAfterMs` | How long to wait before trying again, for the `Retry-After` header: 5,000 for a store that failed or a transient system error (30,000 for a full disk, since 0.10.0), an `IngestError`'s own for `"busy"`, a model's for a rate limit. |

To word an error in your users' language rather than with these messages, use
[`errorInfoOf`](./errors-and-retries.md#errorinfooferror) from the main entry.

Guide: [errors and reliability](../guides/errors-and-reliability.md), for the errors of a question
itself; [web app](../guides/web-app.md), for what to show in the browser.

## Isolated ingest

New in 0.8.0. The built-in extractors read a file in your server's process, in its heap: a file
built to exhaust a server (a zip bomb, a PDF whose objects take gigabytes) can run that heap out of
memory and stop every answer streaming on the server. `createIsolatedExtractors` reads PDF, DOCX,
PPTX and XLSX files in child processes instead, each with a heap limit and a kill timer, so that
such a file is refused and the server goes on. A worker thread does not reliably contain running
out of memory; a process does ([Security](../security.md#reading-pdfs-for-pages-and-pictures)).

### createIsolatedExtractors(options?)

```ts
declare function createIsolatedExtractors(options?: IsolatedExtractorOptions): IsolatedExtractors;
```

Starts nothing yet: a child process starts with the first file it is given. Pass its `extractors`
to `createLargeFiles`. Everything else stays as it is: `files.ingest`, the upload handler, events
and progress.

```ts
import { createServer } from "node:http";
import { createLargeFiles, FileDocumentStore } from "llm-large-files";
import { createDocumentHandlers, createIsolatedExtractors } from "llm-large-files/node";

const isolated = createIsolatedExtractors({ maxHeapMb: 512, concurrency: 2 });
const files = createLargeFiles({ store: new FileDocumentStore("./data"), extractors: isolated.extractors });
const documents = createDocumentHandlers(files, { getOwner: (request) => userIdOf(request) }); // your sign-in
const server = createServer(/* your routes, with documents.upload */).listen(3000);

// A SIGTERM listener replaces Node's own exit: stop the server there too, or it goes on serving.
// (On Windows no SIGTERM arrives: a kill ends the process.)
process.once("SIGTERM", () => {
  server.close(); // no new connections; requests under way go on
  void isolated.close(); // kills the children: the files they read are refused as "busy"
});
```

With nothing else open (a database pool, a timer of your own), the process then exits once the
requests under way end. To let the uploads under way finish before the children are killed, call
`close()` later, when the grace period of your platform runs out, as in
[Stopping a server](../guides/deployment.md#stopping-a-server).

What happens to a file of one of its formats:

1. `files.ingest` calls the isolated extractor, as it would the built-in one. When `concurrency`
   files are being read, the file waits, up to `maxQueue` files; past that it is refused at once
   as `"busy"`.
2. Its bytes are copied to a child process, with its name, MIME type, format and the limits of
   `createLargeFiles` (`maxTextBytes`, `maxPdfPages`, `scannedPdfPages`). The child reads it with the
   built-in extractor of its format, and sends its progress and then its text back. A file ingested
   from a path ([`IngestFromSource`](./library.md#ingestfromsource), new in 0.9.0) is sent as its
   path instead, made absolute when `ingest` was called (the child's own working folder plays no
   part): the extractors have `readsPath`, so the child reads the file itself, once, at most
   `maxUploadBytes + 1` bytes (a larger one is refused as `"too_large"`), opened without following
   a link at its name, and sends back its size and SHA-256 with the text. The server reads none of
   the file, and holds none of it while it waits for a child. When the store keeps a copy of the
   file (`keepOriginals` without `IngestInput.original`), the server reads it, and the bytes are
   sent as before. So it is with `permissions: true` (new in 0.99.18): a child under the permission
   model reads no file of a user, the extractors have no `readsPath`, and the server reads the
   file, within `maxUploadBytes`, and sends its bytes ([The permission model](#the-permission-model)).
3. The rest of the ingest runs in your server, as without it: the text is normalized, profiled,
   indexed and stored. A file costs its bytes copied to the child (none from a path) and its text
   copied back.
4. A child reads one file at a time. It is replaced by a new one after `maxFilesPerChild` files,
   since some parsers keep memory for the life of their process (`@cantoo/pdf-lib` keeps every name
   it reads), and stopped after `idleMs` with nothing to read. An idle child does not keep your
   process alive.

When the ingest's signal aborts (`ingestTimeoutMs`, or a client that went away), the child that
reads the file is killed, and a file that waits leaves the queue. The children load the same
optional dependencies (`unpdf`, `jszip`, `@cantoo/pdf-lib`) the server would, so install them on
the server. Text formats, HTML included, are read in the server, in slices, by default.

The refusals of the children. Each is an [`IngestError`](./library.md#ingesterror), with your
numbers in its message:

| `code` | Message | When |
|---|---|---|
| `"out_of_memory"` | `report.pdf needed more memory than is allowed for reading one file (512 MB). It may be built to exhaust the server, so it is not read. Split it, or save it as plain text, and attach that.` | The child ran out of its heap, `maxHeapMb`: it ended with `SIGABRT` or exit code 134, or its standard error says so. Since 0.99.10 the standard error is read to its end first (a second at most), and only what the child wrote while it read this file counts: before, words that came after the exit were missed (on Windows, where the exit code alone does not tell), and a warning kept from an earlier file could tell a later death of any kind as this one. |
| `"timeout"` | `report.pdf took too long to read (more than 2 min). Split it, or save it as plain text, and attach that.` | The file took longer than `timeoutMs`. The child is killed, even in the middle of a PDF page that pdf.js reads in one block, which `ingestTimeoutMs` cannot cut short. |
| `"busy"` | `The server is reading other files right now. Try again in a moment.` | `concurrency` files are being read and `maxQueue` wait. `retryAfterMs` is 5,000: the upload handler answers `503` with `Retry-After: 5` ([upload](#uploadrequest-response)). |
| `"busy"` | `The server is shutting down. Try again in a moment.` | `close()` was called while the file waited or was read, or before it was sent. |
| `"unreadable"` | `report.pdf could not be read: its reader stopped (SIGSEGV).`, or `(exit code 1)` | The child ended another way. |
| `"unreadable"` | `report.pdf could not be read: its reader could not be reached.` | The file could not be sent to the child. |

The upload handler answers a file of code `"unreadable"` with fixed words, not these messages
(new in 0.9.0): "This file could not be read. It may be damaged, or not of the type its name says."
The messages stay on the error, for your log.

A child that stops before it is ready to read, so before it was sent the file, is the server's
trouble, not the file's: a `childScript` that is not there, an `execArgv` that Node does not know.
Such a file is refused with an `Error` that is not an `IngestError`, with `status` 500:
`The server could not start a reader for report.pdf (exit code 1).` The upload handler answers it
`500` with that message. The end of the child's standard error, which names paths of the server, is
its `cause` only. A child that Node's permission model refused (`permissions`, new in 0.99.18), at
its start or while it read a file, is told the same way, with its own words: `The server could not
read report.pdf: Node's permission model (permissions of createIsolatedExtractors) refused its
reader something it needs. The error's cause names it.` Its `cause` says what was refused, and of
which path ([The permission model](#the-permission-model)). The upload handler answers the error itself, so to log the cause there, wrap the
extractors before you hand them to `createLargeFiles`:

```ts
import { createLargeFiles, type ExtractInput } from "llm-large-files";
import { createIsolatedExtractors } from "llm-large-files/node";

// Assumed: store is your DocumentStore.
const isolated = createIsolatedExtractors();
const extractors = Object.fromEntries(Object.entries(isolated.extractors).map(([format, extract]) => [
  format,
  (bytes: Uint8Array, input: ExtractInput) => extract!(bytes, input).catch((error: unknown) => {
    if ((error as { status?: unknown }).status === 500) console.error("reader did not start", (error as Error).cause);
    throw error;
  }),
]));
const files = createLargeFiles({ store, extractors });
```

A file the built-in extractor refuses in the child is refused with the same message as in the
server, and the code of its words: a zip bomb or a PDF that would hold the server is `"hostile"`, a
PDF without text `"no_text"`, and so on ([`IngestError`](./library.md#ingesterror)).

**The heap limit.** Each child runs with `--max-old-space-size` set to `maxHeapMb`, and Node adds
its young generation above it: with 512, a heap limit of 560 MB on Node 22, 704 MB on Node
24 and 608 MB on Node 26 ([Deployment](../guides/deployment.md#memory-on-each-server)). The
server's own `NODE_OPTIONS` are not passed to the children: a `--max-old-space-size` there would
replace this one. The limit bounds the heap only: what a parser
unpacks outside it, such as a stream of a PDF, is not bounded by it. For uploads you do not trust,
give the server a memory limit of its own too, such as that of its container
([Security](../security.md#uploads)).

**The environment.** Since 0.99.10 a child is given a short list of the server's environment
variables, and no other: the server's keys and passwords (`DATABASE_URL`, `AWS_SECRET_ACCESS_KEY`,
a model's API key) are not in a process that reads files you do not trust. Before, a child had the
whole environment but `NODE_OPTIONS`. The list:

| What for | Variables |
|---|---|
| Where programs, libraries and temporary files are, and how memory is given out | `PATH`, `HOME`, `TMPDIR`, `TMP`, `TEMP`, `LD_LIBRARY_PATH`, `LD_PRELOAD`, `DYLD_LIBRARY_PATH`, `DYLD_FALLBACK_LIBRARY_PATH`, `LIBPATH`, `MALLOC_ARENA_MAX`, `MALLOC_CONF`, `GLIBC_TUNABLES` |
| The time zone and the language, so that a child reads dates and numbers as the server does | `TZ`, `TZDIR`, `LANG`, `LANGUAGE`, every `LC_*`, `ICU_DATA` |
| Node's own settings | `NODE_ENV`, `NODE_PATH`, `NODE_ICU_DATA`, `NODE_PRESERVE_SYMLINKS`, `NODE_COMPILE_CACHE`, `NODE_DISABLE_COMPILE_CACHE`, `NODE_SKIP_PLATFORM_CHECK`, `NODE_V8_COVERAGE`, `UV_THREADPOOL_SIZE`, `ELECTRON_RUN_AS_NODE` |
| Windows | `SystemRoot`, `SystemDrive`, `windir`, `COMSPEC`, `PATHEXT`, `USERPROFILE`, `HOMEDRIVE`, `HOMEPATH`, `APPDATA`, `LOCALAPPDATA`, `USERNAME`, `USERDOMAIN`, `NUMBER_OF_PROCESSORS`, `PROCESSOR_ARCHITECTURE`, `OS` |

The built-in extractors read none of the others. A child that needs one more (a runtime that does
not start without a variable of its own, a `childScript` of yours that reads its settings from the
environment) gets it from `env`, which adds to the list: `env: { MY_SETTING: "1" }`, or
`env: process.env` for the whole environment, as before. `undefined` takes a variable out of the
list. `NODE_OPTIONS` is never passed, from `env` either: give Node's options in `execArgv`. The
environment is read when a child starts.

#### The permission model

New in 0.99.18, and off by default: `permissions: true` turns it on. It becomes the default at 1.0.

Without it, a child runs with the rights of the server's user. Its environment holds no key
(above), but a parser that a file takes over can still read every file that user reads: the
documents and uploads of every user of the server, a `.env`, the token of a service account on the
disk. It can write files and start programs too.

With `permissions: true` each child starts under
[Node's permission model](https://nodejs.org/api/permissions.html#permission-model): `--permission`,
or `--experimental-permission` on Node 22.12, where the model has only that name. A child then:

- **reads only what it must load:** the package's own modules, and the top-most `node_modules`
  folder that they and the optional dependencies (`unpdf`, `jszip`, `@cantoo/pdf-lib`) are
  installed in. Outside any `node_modules` (a checkout, a linked package), the package.json above
  the modules too, that one file. With `childScript`, the folder of that script in place of the
  package's modules. All of it is worked out from the child script, as real paths, when
  `createIsolatedExtractors` is called;
- **writes no file, starts no process and no worker, and loads no native add-on;**
- **is never told a path.** A file ingested from a path is read by the server (once, within
  `maxUploadBytes`, hashed as it is read) and its bytes are sent to the child, as the bytes of any
  upload are. Without `permissions`, the child reads the path itself and the server reads none of
  the file: with it, the server holds that file's bytes while it hands them over, as it does for an
  upload given as bytes.

```ts
import { createLargeFiles, FileDocumentStore } from "llm-large-files";
import { createIsolatedExtractors } from "llm-large-files/node";

const isolated = createIsolatedExtractors({ permissions: true });
export const files = createLargeFiles({ store: new FileDocumentStore(process.env.DOCUMENTS_DIR!), extractors: isolated.extractors });
```

What it does not do:

- **It is not a sandbox.** Node's permission model stops code that runs as JavaScript in the child
  from reaching what it was not given. It is not built to hold code that breaks out of the
  JavaScript engine itself. For files from people you do not trust at all, it comes on top of a
  container or a sandbox of the operating system for the ingest, not in place of one.
- **It does not close the network.** On the versions of Node this was run on (24), a child under
  the model can still open a connection. What it holds is the file it is reading, not other
  users' files and not the server's keys: limit what the server may connect to at the network, if
  that matters to you.
- **It follows links.** A link inside an allowed folder to a file outside it is read: keep
  `node_modules` free of links to folders that hold anything but code.
- **It bounds no memory and no time:** those are `maxHeapMb` and `timeoutMs`, as before.

A child that the model refuses fails its file, not the server. When a module the child must load
is in a folder the model does not allow (an install layout this does not know, or a `childScript`
that imports from elsewhere), no file can be read: each one fails with a `500` whose `cause`
names what was refused, "Node's permission model refused the reader FileSystemRead of
/srv/app/vendor/reader.js." Allow that folder yourself, in `execArgv`, which is passed after the
library's own flags: `execArgv: ["--allow-fs-read=/srv/app/vendor"]`. Try an upload of each format
after you turn it on. When `execArgv` already holds `--permission` (you set the model up
yourself), the flag is not added twice, and the folders above still are. Allow there only what is
outside those folders: one inside them is allowed already, and on Node 22.12 a folder allowed
inside another one makes the outer one itself unreadable, so that a dependency in that
`node_modules` no longer loads its own (DOCX, PPTX and XLSX files then fail). The library passes
none of its own inside another, nor inside one of yours. A refusal that comes
while a file is read (a parser that reaches for another file) is told the same way, and is worth a
look in your log: the file may have asked for it.

### `IsolatedExtractorOptions`

```ts
type IsolatedExtractorOptions = {
  maxHeapMb?: number;
  timeoutMs?: number;
  concurrency?: number;
  maxQueue?: number;
  formats?: DocumentFormat[];
  pdf?: PdfExtractorOptions;
  maxFilesPerChild?: number;
  idleMs?: number;
  execArgv?: string[];
  permissions?: boolean; // new in 0.99.18
  env?: Record<string, string | undefined>; // new in 0.99.10
  childScript?: string | URL;
};
```

| Option | Type | Default | What it does |
|---|---|---|---|
| `maxHeapMb` | `number` | 512 | The heap of each child process, in MB, given as `--max-old-space-size`. A file that needs more is refused (`"out_of_memory"`), and the server goes on. From 1 to 1,048,576, and finite; a fraction is cut to a whole number. Node reads `--max-old-space-size=0` as its default heap, so a value below 1 is refused rather than cut to 0. |
| `timeoutMs` | `number` | 120,000 | The most time one file may take, in milliseconds. Past it, its child is killed and the file refused (`"timeout"`). 0 sets none, and so does a value past what a timer can wait (2,147,483,647 ms, 24.8 days), `Infinity` included, as for `ingestTimeoutMs`. With both at their defaults, the `ingestTimeoutMs` of `createLargeFiles` usually ends the ingest first, and its signal kills the child too. |
| `concurrency` | `number` | 2 | How many files are read at once, each in a child process of its own. At least 1. A library sends the readers at most its `maxConcurrentIngests` files at once (2 by default, since 0.8.2): for more children at work, raise that too. |
| `maxQueue` | `number` | 8 | How many files may wait for a child. Past it, a file is refused at once as `"busy"`. 0: none waits. |
| `formats` | `DocumentFormat[]` | `["pdf", "docx", "pptx", "xlsx"]` | The formats read in child processes: by default those whose parsers a hostile file can exhaust. `extractors` has an entry for each. |
| `pdf` | [`PdfExtractorOptions`](./library.md#pdfextractoroptions) | `{}` | Options of the built-in PDF extractor in the children, as for [`createPdfExtractor`](./library.md#createpdfextractoroptions). |
| `maxFilesPerChild` | `number` | 50 | How many files one child reads before it is replaced by a new one. At least 1. |
| `idleMs` | `number` | 30,000 | A child with nothing to read is stopped after this many milliseconds. 0, or a value past what a timer can wait (`Infinity` included), keeps the children until `close()`. Either way an idle child does not keep your process alive. |
| `execArgv` | `string[]` | `[]` | Further Node options for the children, after the heap limit and, with `permissions`, after the flags of the permission model: an `--allow-fs-read` here adds a folder to those a child may read. |
| `permissions` | `boolean` | `false` (it becomes `true` at 1.0) | Runs each child under Node's permission model: it reads only the modules it must load, writes nothing, and starts no process, worker or native add-on; a file ingested from a path is read by the server and sent as bytes. A parser that a file takes over then reads no other user's files and no secret on the disk. Anything but `true` or `false` throws a `TypeError`. See [The permission model](#the-permission-model) for what it covers, what it does not, and what to do when a child cannot start under it. New in 0.99.18. |
| `env` | `Record<string, string \| undefined>` | none | Environment variables for the children, added to the short list of the server's own they are given ([The environment](#createisolatedextractorsoptions)): a variable here is added or replaces the server's, and `undefined` takes one out. `process.env` passes the whole environment, as before 0.99.10. `NODE_OPTIONS` is never passed. Anything but an object throws a `TypeError`. New in 0.99.10. |
| `childScript` | `string \| URL` | The `ingest-child.js` shipped next to the module | The script the children run: a path, a `file:` URL, or a string of one. For a bundler that moves files: `import.meta.resolve("llm-large-files/node/ingest-child.js")` gives the one in the installed package ([Bundlers](../guides/deployment.md#nodejs-esm-and-require)). |

A number option that is not a number, NaN, below 0, or 0 where it must be above 0, throws a
`RangeError` when `createIsolatedExtractors` is called: "maxHeapMb must be a number above 0, and is
NaN.", or "timeoutMs must be a number above or equal to 0, and is -1.". So does a `maxHeapMb` below
1, above 1,048,576 (1 TB, past which Node reads the flag wrong) or not finite: "maxHeapMb must be a
number from 1 to 1,048,576 (1 TB), and is 0.5.". A heap below about 32 MB cannot start a reader
that reads ordinary files: every file is then refused.

### `IsolatedExtractors`

```ts
type IsolatedExtractors = {
  extractors: Partial<Record<DocumentFormat, Extractor>>;
  stats(): { running: number; queued: number; children: number };
  close(): Promise<void>;
};
```

| Member | What it is |
|---|---|
| `extractors` | One extractor for each of `formats`, to pass to `createLargeFiles({ extractors })`. Each has `readsPath: true` (new in 0.9.0): a file ingested from a path is read by the child. A wrapper of one (as above) reads no paths unless it sets `readsPath` too and passes `ExtractInput` on as it is. To add one of your own for another format: `{ ...isolated.extractors, text: myText }`. |
| `stats()` | The files being read (`running`), the files waiting (`queued`) and the child processes alive (`children`): for a health check or a metric. |
| `close()` | Kills every child process, and refuses the files waiting, those being read and those sent while it runs as `"busy"` ("The server is shutting down. Try again in a moment."). Resolves once the children have exited, also when nothing else keeps your process open, so code after `await isolated.close()` runs. Files sent after that start new children. Call it when the server stops, next to the server's own `close()`: a SIGTERM listener replaces Node's own exit ([above](#createisolatedextractorsoptions)). |

## Uploads your application keeps

### fileOriginals(root)

```ts
declare function fileOriginals(root: string): OriginalsReader;
```

New in 0.9.0. Reads back the uploads your application keeps under the folder `root`, by their ref
(`IngestInput.original.ref`), for `createLargeFiles({ originals })`
([`OriginalsReader`](./library.md#originalsreader)). With it, a kept PDF is read from your upload,
not from a second copy in the store.

```ts
import path from "node:path";
import { createLargeFiles, FileDocumentStore } from "llm-large-files";
import { fileOriginals } from "llm-large-files/node";

const VOLUME = process.env.DOCUMENTS_DIR!;
const files = createLargeFiles({
  store: new FileDocumentStore(VOLUME, { scopes: { depth: 2 } }),
  keepOriginals: ["pdf"],
  originals: fileOriginals(VOLUME),
});

// Your route saved the upload at <VOLUME>/user-42/chat-7/uploads/upload-3f9a.
const ref = "user-42/chat-7/uploads/upload-3f9a";
await files.ingest({ name: "report.pdf", source: { path: path.join(VOLUME, ref) }, original: { ref }, owner: "user-42", scope: ["user-42", "chat-7"], id: "upload-3f9a" });
```

- A ref is a path relative to `root`. One that leads out of it (an absolute path elsewhere, `..`
  that climbs out), or that is empty, longer than 1,024 characters or holds a NUL, throws
  `TypeError("The ref of an original must be a relative path to a file inside the folder of fileOriginals.")`.
  The library passes it on as a `DocumentStoreError` with that `TypeError` as `cause`. The message
  does not repeat the ref.
- No link below `root` is followed, at any level: the real path of the file must be the path the
  ref names, under the real path of `root`. A file reached through a link reads as missing
  (`undefined`), as does one that is not there, or a folder. `root` itself may be a link. The file
  is opened without following a link at its name, where the platform can (not on Windows), which
  closes the moment between the check and the read for the file itself; a folder swapped for a
  link in that moment is not seen.
- A file is read once, and no more than one byte past the size it had at ingest
  (`OriginalReadContext.bytes`): a file that has grown is not read whole, and the library finds it
  changed.
- It only reads. It never writes, moves or deletes a file: removing the uploads, with their chat or
  on your own schedule, is yours to do.
- Errors other than a file that is not there (`EACCES`, `EIO`) are thrown as they are, and the
  library passes them on as a `DocumentStoreError`.

## Server-Sent Events

New in 0.7.0. Two functions send the events of a question (`askStream`, or
[`eventStream`](./events.md#eventstreamrun-options) over `askGemini`) or of an ingest to a browser,
one Server-Sent Events message per event. The events themselves are in the
[events reference](./events.md). The guide [web app](../guides/web-app.md#the-event-stream) has a
whole route and the browser code that reads it.

### writeSseEvents(response, events, options?)

```ts
declare function writeSseEvents<E extends { type: string; seq: number }>(
  response: ServerResponse,
  events: AsyncIterable<E>,
  options?: SseWriteOptions<E>,
): Promise<void>;
```

Sends `events` on `response` as Server-Sent Events, and ends the response after the last one. Any
iterable of objects with a `type` and a `seq` works: an `askStream`, an `eventStream`, or an async
generator of your own.

| Parameter | Type | Default | What it does |
|---|---|---|---|
| `response` | `ServerResponse` | required | The response to write on. Express's `res` is one. |
| `events` | `AsyncIterable<E>` | required | The events. Pass an `askStream` or an `eventStream` itself, not a generator around it: see [when the client goes away](#when-the-client-goes-away). |
| `options` | [`SseWriteOptions<E>`](#ssewriteoptions) | `{}` | The keep-alive, extra headers, what to send for each event, and whether to end the response. |

**What it writes.** When no headers are sent yet, it sets these and writes a `200` at once
(`flushHeaders()`), so the browser's `fetch` resolves before the first event:

| Header | Value |
|---|---|
| `Content-Type` | `text/event-stream; charset=utf-8` |
| `Cache-Control` | `no-cache, no-transform` |
| `Connection` | `keep-alive` (not on HTTP/2, which has no such header: since 0.99.10) |
| `X-Accel-Buffering` | `no` |

Then `headers` from the options are set on top: a name replaces the header above whatever its case
(`cache-control` replaces `Cache-Control`). A header you set on the response before the call
(`res.setHeader`, a CORS middleware) is kept, unless it has one of these names. The status is
always `200`. When the headers are already sent (you called `writeHead` yourself), it writes none
and leaves yours as they are.

Each event then becomes one message:

```text
id: 7
event: tool.start
data: {"type":"tool.start","callId":"call_1","tool":"search_document","args":{"document_id":"doc_3f9c…","query":"timeout","mode":"exact"},"label":"Search app.log (exact) for “timeout”","documentId":"doc_3f9c…","round":1,"seq":7,"runId":"run_8d2c41f07a9e3b65","time":1795374541651}
```

- `id` is the message's `id`, or else the event's `seq`.
- `event` is the message's `event`, or else the event's `type`.
- `data` is the message's `data` as JSON, always on one line. U+2028 and U+2029, which JSON leaves as
  they are, are written `\u2028` and `\u2029`: the same JSON, which a client that splits the stream
  on every Unicode line break still reads whole. `undefined` is sent as `null`.
- A line break in an `id` or an `event` becomes a space, so that it cannot end the field early.

What is sent for an event comes from `map`, [`sseMessageOf()`](#ssemessageofevent) by default. A
`: keep-alive` comment goes out every `heartbeatMs` (15 seconds by default) while the stream is
open; browsers and readers skip comments, and proxies see traffic. None is written while it waits
for the client.

**When the client reads slowly.** When `response.write()` returns false, it waits for `drain`
before it takes the next event. The question or the ingest does not wait: its events wait in
memory, in the `eventStream`, until they are read.

**When it resolves, and when it rejects.**

| What happens | What it does |
|---|---|
| The events end | Ends the response (unless `end: false`) and resolves. |
| The client goes away, or someone else ends the response | Stops reading, calls the iterator's `return()` and resolves. Nothing more is written. |
| The response is already ended or destroyed when it is called | Writes nothing, calls `return()` and resolves. |
| `map` throws | Calls `return()`, ends the response (unless `end: false`), and rejects with that error. |
| The iterable throws | Ends the response (unless `end: false`) and rejects with that error. It does not call `return()` of an iterator that failed. An `askStream` or an `eventStream` never throws: a run that fails ends with its `run.error` or `ingest.error` event, and the promise resolves. |
| A header cannot be set (an invalid name or value in `headers`) | Calls `return()`, destroys the response without a status line, and rejects with that error. |
| A `response.write()` throws: for an event, or for a keep-alive (a response that a middleware wraps) | Calls `return()`, ends the response (unless `end: false`), and rejects with that error. Since 0.99.10 for a keep-alive too: thrown from its timer, the error was an uncaught exception of the process. |

#### When the client goes away

When the response closes before the end (the user pressed Stop, closed the tab or lost the
connection) or `finish`es because something else ended it, `writeSseEvents` stops reading at once,
even while it waits for the next event, and calls `return()` on the iterator it was reading:

- **An `askStream` or an `eventStream` passed in directly** stops its run at once: its signal
  aborts with an `AbortError` ("The events stopped being read."), the request under way stops, and
  no tool call starts. The stream's `result` rejects with that error, and
  [`partialResultOf(error)`](./ask.md#partialresultoferror) gives what the question found. The
  `run.error` event is not sent: nobody reads.
- **An async generator that wraps one** (to rename events or skip some) is only stopped when it
  next yields. A question that waits on a long model request goes on, and costs, until then. To
  change what is sent, use `map` and pass the stream itself; return `undefined` from `map` to skip
  an event. If you wrap it anyway, stop the run yourself:

```ts
import type { ServerResponse } from "node:http";
import { askStream, type AskEvent, type AskOptions } from "llm-large-files";
import { writeSseEvents } from "llm-large-files/node";

export async function sendWithoutRequests(res: ServerResponse, options: AskOptions): Promise<void> {
  const stream = askStream(options);
  // The generator only notices the client left when it next yields: stop the question yourself.
  res.once("close", () => stream.abort());
  async function* withoutRequests(): AsyncGenerator<AskEvent> {
    for await (const event of stream) if (!event.type.startsWith("request.")) yield event;
  }
  await writeSseEvents(res, withoutRequests());
}
```

The same with `map`, which needs no listener of its own:

```ts
import type { ServerResponse } from "node:http";
import { askStream, type AskOptions } from "llm-large-files";
import { sseMessageOf, writeSseEvents } from "llm-large-files/node";

export async function sendWithoutRequests(res: ServerResponse, options: AskOptions): Promise<void> {
  await writeSseEvents(res, askStream(options), {
    map: (event) => (event.type.startsWith("request.") ? undefined : sseMessageOf(event)),
  });
}
```

### afterSeqOf(request)

```ts
declare function afterSeqOf(request: { headers: Record<string, string | string[] | undefined> }): number | undefined;
```

The `seq` of the last event a request already has, read from its `Last-Event-ID` header.
`writeSseEvents` gives each message its event's `seq` as `id:`, so a page that reads the stream
again can say where it stopped. Pass the number as `afterSeq` to
[`registry.askStream`](./ask.md#question-ids): the request then gets the events after it.
`undefined` when the header is absent or is not a whole number of 0 or more. New in 0.99.18.

```ts
import { afterSeqOf, writeSseEvents } from "llm-large-files/node";

// In your chat route: `questions` is your question registry, `options` what the question asks.
// A page that sends POST with fetch puts the number in the body instead: take whichever came.
const stream = questions.askStream({ ...options, afterSeq: afterSeqOf(request) ?? body.afterSeq });
await writeSseEvents(response, stream);
```

### sseMessageOf(event)

```ts
declare function sseMessageOf<E extends { type: string; seq: number }>(event: E): SseMessage;
```

The default `map` of [`writeSseEvents()`](#writesseeventsresponse-events-options): what is sent for
an event. Call it from a `map` of your own to change one event and send the others as they are.

It returns `{ event: <type>, id: <seq>, data }`. The `data` is the event itself, `type`, `seq`,
`runId` and `time` included, for every event but two, which it sends smaller:

| Event | `data` |
|---|---|
| `run.finish` | `{ type, seq, runId, questionId, time, result }`, where `result` holds only `answered`, `text`, `finish`, `finishReason`, `blockReason`, `citations`, `steps`, `evidence`, `turns`, `usage`, `missing` and `questionId`. Not `toolTurns`, `plan`, `budget`, `lastUsage` or `modelText` (new in 0.99.13: it holds the citations that `showCitations: false` hid). |
| `run.error` | `{ type, seq, runId, questionId, time, error, partial }`, where `error` is the event's [`EventError`](./events.md#errors-eventerror) and `partial` holds only `steps`, `evidence`, `usage` and `missing` of the partial result. Without a partial result, `partial` is left out of the JSON. |
| Any other event, ingest events included | The event as it is: a notice's `documentIds` and `ingest.finish`'s `app` included. |

A field that is `undefined`, such as `finishReason`, `blockReason` or `missing`, is left out of the
JSON. `missing` lists the documents a question answered without (`onMissingDocuments: "drop"`); it
is sent since 0.9.0, as `AskResult.missing` is new in 0.9.0. `questionId`
([`AskOptions.questionId`](./ask.md#question-ids)) is kept in both events and in the result of
`run.finish` since 0.99.9; it is there only for a question that has one. Since 0.99.13 the keys of
both results come from the library's table of where each key of `AskResult` goes
([`EventResult`](./events.md#documents-eventresults-and-eventresult)): a key with no place in it is
never sent. A `retry`, `request.end` or `run.error` error is the library's words, never a token
client's or a metadata server's address ([`EventError`](./events.md#errors-eventerror)).

`toolTurns` are left out even when the question ran with `eventResults: true`: keep them on the
server, from the stream's `result` or from `partialResultOf(error)`
([conversations](../guides/conversations.md)). `eventResults: true` does put each tool result in
its `tool.end` event (`result`), and `sseMessageOf` sends that event as it is: leave
`eventResults` off for a stream to a browser, or drop `result` in a `map` of your own.

```ts
import type { AskEvent } from "llm-large-files";
import { sseMessageOf, type SseMessage } from "llm-large-files/node";

/** run.error in the app's own words; every other event as sseMessageOf sends it. */
export function mapForPage(event: AskEvent): SseMessage {
  if (event.type !== "run.error") return sseMessageOf(event);
  const message = event.error.kind === "rate_limit" ? "The assistant is busy. Try again in a minute." : event.error.message;
  return sseMessageOf({ ...event, error: { ...event.error, message } });
}
```

### `SseMessage`

```ts
type SseMessage = {
  event?: string;
  data: unknown;
  id?: string | number;
};
```

One message, as a `map` returns it.

| Field | Type | Default | What it does |
|---|---|---|---|
| `event` | `string` | the event's `type` | The `event:` field: the name a browser's `EventSource` dispatches on. |
| `data` | `unknown` | required | Any JSON value, sent as JSON on one `data:` line. |
| `id` | `string \| number` | the event's `seq` | The `id:` field. |

### `SseWriteOptions`

```ts
type SseWriteOptions<E> = {
  heartbeatMs?: number;
  headers?: Record<string, string | number | string[]>;
  map?: (event: E) => SseMessage | undefined;
  end?: boolean;
};
```

The options of [`writeSseEvents()`](#writesseeventsresponse-events-options).

| Option | Type | Default | What it does |
|---|---|---|---|
| `heartbeatMs` | `number` | `15000` | Milliseconds between two `: keep-alive` comments, which keep proxies and load balancers from closing a quiet stream. 0 sends none, and so does a time past what a timer can wait (2,147,483,647 ms, 24.8 days), `Infinity` included: since 0.99.10 (Node's timer took such a time for 1 ms, and a comment went out every millisecond). The timer does not keep the process alive. |
| `headers` | `Record<string, string \| number \| string[]>` | none | Headers to send besides the event-stream ones, or in their place: a name replaces one of them whatever its case. Used only when no headers are sent yet. |
| `map` | `(event: E) => SseMessage \| undefined` | [`sseMessageOf`](#ssemessageofevent) | What to send for an event. Return `undefined` to skip it. A throw stops the run and rejects. |
| `end` | `boolean` | `true` | False keeps the response open after the last event, for something you write after it, or to end it yourself once the question is saved. You must then end it: `if (!res.writableEnded && !res.destroyed) res.end()`. |

Guide: [web app](../guides/web-app.md), with the route, the browser code that reads the events,
keep-alive comments and proxies; [deployment](../guides/deployment.md#streamed-answers-behind-proxies),
for timeouts and buffering on the way to the browser.
