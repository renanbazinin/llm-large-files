# Upgrading to 0.99

This page takes an application from 0.10.x to 0.99.9. Read [Requirements](#requirements),
[Does my code compile?](#does-my-code-compile) and
[Owner checks are on by default](#owner-checks-are-on-by-default) first: most applications change
one line, or none. Every change is in the [changelog](../CHANGELOG.md). Later 0.99 versions are at
the end: [From 0.99.12 to 0.99.13](#from-09912-to-09913),
[From 0.99.13 to 0.99.14](#from-09913-to-09914), [From 0.99.14 to 0.99.15](#from-09914-to-09915),
[From 0.99.15 to 0.99.17](#from-09915-to-09917), [From 0.99.17 to 0.99.18](#from-09917-to-09918)
and [From 0.99.18 to 0.99.19](#from-09918-to-09919).
For 0.99.10 to 0.99.12, the
**Upgrading** part of each version in the changelog says what to change.

0.99.9 is the candidate for 1.0, without a promise yet that the API stays as it is. Any 0.99.x
version may need changes in your code, though its number is a patch: 0.99.13, 0.99.14, 0.99.15,
0.99.17 and 0.99.18 each did, and the **Upgrading** part of each says what. So pin the exact version
(`npm install --save-exact llm-large-files@0.99.17`), and read that part before you raise it: a
range such as `^0.99.15`, which `npm install` writes by default, takes the next 0.99.x on your next
install. The library is safe by default: every call names its owner. Options
kept for one version in 0.10.0 are removed. Everything else is new and optional.

## Contents

- [Requirements](#requirements)
- [Does my code compile?](#does-my-code-compile)
- [Owner checks are on by default](#owner-checks-are-on-by-default)
- [Removed options](#removed-options)
- [Stored documents and rounds](#stored-documents-and-rounds)
- [Upload handlers](#upload-handlers)
- [Behavior to check](#behavior-to-check)
- [Rolling deploys](#rolling-deploys)
- [New and optional](#new-and-optional)
- [From 0.99.12 to 0.99.13](#from-09912-to-09913)
- [From 0.99.13 to 0.99.14](#from-09913-to-09914)
- [From 0.99.14 to 0.99.15](#from-09914-to-09915)
- [From 0.99.15 to 0.99.17](#from-09915-to-09917)
- [From 0.99.17 to 0.99.18](#from-09917-to-09918)
- [From 0.99.18 to 0.99.19](#from-09918-to-09919)

## Requirements

- **Node 22.12 or later, as before**, and the same ranges of the optional peers `jszip`, `unpdf`
  and `@cantoo/pdf-lib`. The package keeps its six entry points: there is nothing to install for
  0.99.9 unless you draw pages as images.
- **A new optional peer, `@napi-rs/canvas`** (`^0.1.69 || ^1.0.0`), for pages drawn as images only.
  With unpdf 2 it needs Node 24 or later: unpdf 2 declares it, and npm installs it on Node 22 only
  with an `EBADENGINE` warning, unsupported. Nothing else needs it, and nothing installs it for you
  ([Page images and the files themselves](#page-images-and-the-files-themselves)).
- **What a store holds is unchanged.** `DocumentMeta` keeps `metaVersion: 1`, `ToolTurn` keeps
  `version: 1`, and the files of `FileDocumentStore` keep their names and format. Servers of 0.10.x
  and 0.99.9 read what the other stores. Documents and rounds stored before 0.9.0, without a
  version, are read as before ([Stored documents and rounds](#stored-documents-and-rounds)).

## Does my code compile?

Most code does. A call without an owner compiles, and throws at run time: see
[Owner checks are on by default](#owner-checks-are-on-by-default). These do not compile:

| Code of yours | The error | What to write |
|---|---|---|
| A mock typed `CreatedLargeFiles` or `ReturnType<typeof createLargeFiles>` without `list`, `touch` and `update` (TS2739) | They are required members since 0.99.9 | Add them, or type the mock `LargeFiles`, whose members they stay optional on |
| A `DocumentHandlers` made by hand, such as a mock (TS2741) | `list` is required | Add `list`, or type the mock as the part you use |
| `inlineTables` or `numberInline` in the options of `askWithFiles` or `askGemini` (TS2353), or `Pick<AskOptions, "inlineTables" \| "numberInline">` (TS2344) | Both options were removed | Delete them. Tables sent whole always get the tools, and files sent whole are always numbered ([The way back to 0.9's text](#the-way-back-to-09s-text)) |
| An adapter object typed `ModelAdapter` that has `estimateTokens` (TS2353) | `ModelAdapter.estimateTokens` was removed | Delete it. Set `capabilities.tokenScale` for a model that counts tokens differently |

Code that compiles and still needs a look:

- **`files.list!(…)`, `files.touch!(…)` and `files.update!(…)`** compile as before; the `!` can go.
- **A `LargeFiles` of your own handed to `createDocumentHandlers`** without `access` counts as
  requiring an owner: it throws a `TypeError` without `getOwner`. Give `getOwner`, or pass
  `access: { requireOwner: false, requireScope: false }` on it.
- **A `LargeFiles` of your own whose `ingest` returns a copy** of the metadata its library gave
  loses the mark of a document `dedupe` gave back: the upload handlers then take it for a new one,
  and delete it when `onUploaded` throws, as in 0.10.2. Return the object `ingest` gave.
- **Options spread in from another object, or code in JavaScript:** `inlineTables: "text"`,
  `numberInline: false` or any value but `"tools"` and `true` is a `TypeError` before any request.
- **A class that implements `ModelAdapter` with an `estimateTokens` method** compiles. The loop
  never called it, and does not now.

## Owner checks are on by default

`requireOwner` is now `true` unless you pass `false`. Every call that reads or changes documents
must name its owner: `ingest`, `getMeta`, `getOriginal`, `delete`, `list`, `touch`, `update`,
`prepare`, `toolsFor`, `askWithFiles`, `askStream`, `askGemini`, and `tools`, which then needs
`access`. A call without one throws, before the store is asked anything:

    TypeError: owner is required: requireOwner is on (the default). Pass the user's ID as owner, or create the library with requireOwner: false to allow calls without one.

Its start is that of 0.9.0 to 0.10.x, for code that looks for it. Only `false` turns the checks
off: any other value (`"false"` from an environment file, `0`) leaves them on.

Documents stored without an owner, by any earlier version, now read as missing: `getMeta` gives
undefined, `delete` gives false, a question lists them as missing (`DocumentsNotFoundError` by
default), `list` leaves them out, and `touch` and `update` give undefined. Nothing is deleted: they
stay in the store until they expire. `sweep` takes no owner, and removes expired documents of
every owner, those without one included.

Choose one of two paths.

### Keep 0.10's behavior: `requireOwner: false`

For an application with one user (a script, a command-line tool), or one that lets anyone with a
document's ID use it:

```ts
const files = createLargeFiles({ store, requireOwner: false });
```

Everything then works as in 0.10, documents without an owner included. The upload handlers need no
`getOwner`.

### Name the owner on every call

```ts
const meta = await files.ingest({ name, bytes, owner: userId });
const result = await askGemini({ files, endpoint, documentIds: [meta.id], messages, owner: userId });
const tools = files.tools([meta], { access: { owner: userId } });
const documents = createDocumentHandlers(files, { getOwner: (request) => userIdOf(request) });
```

In the upload handlers, a request whose `getOwner` gives `undefined` or `null` is answered `401`
`{"error":"Sign in first."}`, before its body is read. Without `getOwner`, `createDocumentHandlers`
throws a `TypeError`:

    TypeError: createDocumentHandlers needs getOwner: the library requires an owner on every call (requireOwner, on by default). Give getOwner, or create the library with requireOwner: false.

A `LargeFiles` of your own handed to it without `access` counts as requiring an owner: give
`getOwner`, or pass `access: { requireOwner: false, requireScope: false }`.

Documents stored without an owner are refused until you store them again with one:

- **Wait.** With the default `ttlMs` (72 hours), they expire within 3 days, and `sweep` removes
  them.
- **Ask users to attach the files again.** Each new upload is stored with its owner.
- **Store them again yourself**, when you can read the file again (its kept original, or your own
  copy). Use a second library with the checks off for the old documents:

  ```ts
  const legacy = createLargeFiles({ store, requireOwner: false });
  for (const old of await legacy.list({ scope })) {           // the documents of that scope without an owner
    const bytes = await legacy.getOriginal(old.id, { scope }); // or your own copy of the file
    if (!bytes) continue;
    const userId = ownerOf(old.id);                            // from your own records
    const stored = await files.ingest({ name: old.name, mimeType: old.mimeType, bytes, owner: userId, scope, ...(old.appData ? { appData: old.appData } : {}) });
    await legacy.delete(old.id, { scope });
    await recordNewId(old.id, stored.id);                      // the ID changes
  }
  ```

  Under an application ID (`ingest({ id })`), delete the old document first, then ingest under the
  same ID: `ifExists: "replace"` never replaces a document of another owner. Keep the bytes until
  the new ingest has succeeded.

### Tests

A test that is not about owners can make its library with `requireOwner: false`. A test of what
users see should pass the owner, as your server does. `documentStoreChecks` passes owners already:
the checks of a store of your own run as before.

## Removed options

0.99.9 removes the two options of `askWithFiles` and `askGemini` that 0.10.0 kept for one version,
and `ModelAdapter.estimateTokens`, deprecated since 0.6.0. TypeScript refuses the options, and an
adapter object typed `ModelAdapter` that declares `estimateTokens`. Code in JavaScript, or options
spread in from another object, still reach the loop: a removed option with a value that would
change something is a `TypeError` before any request, and an `estimateTokens` member is ignored, as
it always was.

### The way back to 0.9's text

0.10.0 kept two options for one version, to send what 0.9 sent
([Going back to 0.9's text](./upgrading-0.10.md#going-back-to-09s-text)). 0.99.9 removes both from
`askWithFiles` and `askGemini`:

| Removed | What happens now |
|---|---|
| `inlineTables: "text"` | A table sent whole always gets `search_document`, `read_document` and `aggregate_table` |
| `numberInline: false` | Files sent whole always have numbered lines, and the citation line when no file is searched |

A question asked without them sends what 0.10.2 sent, byte for byte. Nothing misses the cache at
the upgrade for this reason.

**Who:** apps that pass either option.

**What happens:** TypeScript refuses both. At run time, any value but `"tools"` and `true` is a
`TypeError` before any request:

> inlineTables was removed in 0.99.9, and is "text": a table sent whole always gets the tools that
> count it, as "tools" did. Leave it out.

> numberInline was removed in 0.99.9, and is false: the lines of files sent whole are always
> numbered, as true did. Leave it out.

**What to do:** delete the options. To bound what a table sent whole costs, you have two choices:

- Set `limits.toolTurns` or `limits.inputTokens`. Limits sized for one request (`toolTurns: 1`,
  `requests: 1`) make one request without the tools, its lines numbered.
- Lower `budget.inlineTokens`, so the table is searched instead of sent whole
  ([Tables sent whole](./guides/costs-and-limits.md#tables-sent-whole)).

No option gives 0.9's text back. A loop of your own keeps `PrepareOptions.numberInline` and
`inlineTables`, off by default.

### `ModelAdapter.estimateTokens`

It was deprecated in 0.6.0 and never called: the loop sizes every request with the library's
`estimateTokens`, scaled by `capabilities.tokenScale`.

**Who:** adapters of your own that declare it.

**What to do:** delete it. Set `capabilities.tokenScale` instead, for example 1.33 for a tokenizer
that counts a third more ([Capabilities](./guides/own-adapter-and-loop.md#capabilities)).

## Stored documents and rounds

0.99.9 reads every shape stored since 0.2; from 0.99.9 on, each version reads at least the shape
of the version before it. 0.99.9 changes neither shape: `DocumentMeta.metaVersion` and
`ToolTurn.version` stay 1, as from 0.9.0 to 0.10.2, and metadata and rounds without a version
(stored before 0.9.0) are read as before. Every build of the library reads, in its tests, the files
that `FileDocumentStore` of 0.8.2, 0.9.0 and 0.10.2 wrote and the `toolTurns` they returned.

A later version that changes a shape raises `DOCUMENT_META_VERSION` or `TOOL_TURN_VERSION`, and
still reads the shape before it. A version refuses what is stored in a shape newer than its own,
with an error that says so:

| What is stored | Where | What happens |
|---|---|---|
| Metadata of a newer `metaVersion` | `getMeta`, `getOriginal`, `delete`, `prepare`, the tools, `askWithFiles`, and `ingest` with `ifExists: "replace"` | A `DocumentStoreError` of code `"NEWER_VERSION"`, status 503, retryable in `errorInfoOf`. The document is never taken for missing, and never replaced |
| The same | `files.list` and ingest's `dedupe` | Left out, without an error: `dedupe` ingests a new copy |
| A round of a newer `version` | `askWithFiles` (and `askStream` and `askGemini`), and since 0.99.9 `compactToolTurns`, `geminiToolTurns`, `openAiToolTurns` and `anthropicToolTurns` | A `TypeError` that names the version, before any request |

> A stored tool round (toolTurns) has version 2: a newer version of llm-large-files made it, and
> this one reads up to version 1. Leave it out of messages.

Since 0.99.9 `files.list` also leaves out metadata whose `metaVersion` is NaN, which `getMeta`
refuses.

**Who:** apps whose servers of two versions share a store or answer one chat.

**What to do:** nothing for 0.99.9. When a later version raises a number, let a `NEWER_VERSION` call
be tried again on a newer server, and leave a refused round out of `messages`, or ask on a newer
server ([Servers of two versions](./guides/deployment.md#servers-of-two-versions)).

## Upload handlers

Owner checks change who may call them (above). The rest is new and optional:

- **`handlers.list(request, response)`** answers a `GET` with the documents of the request's owner
  and scope, the oldest first, as `{ "documents": [summary, …] }`: route `GET /api/documents` to
  it for a chat's file panel. A request with neither an owner nor a scope (possible only under
  `requireOwner: false`) is answered `401` "Sign in first.": its list would hand out the IDs of
  every document stored without an owner
  ([`list`](./reference/node.md#listrequest-response)).
- **`prepareUpload` can return `dedupe` and `appData`**, the server's own values, passed to
  `ingest`. With `dedupe: true`, a file uploaded again into the same chat answers `201` with the
  document stored before, and `onUploaded` is told `reused: true`: do not record it twice. Such a
  document is never deleted by the handlers, even when `onUploaded` throws, and the file saved to
  `path` for that upload is removed. An upload given a document whose own upload is still in its
  `onUploaded` waits for it (at most 30 seconds), and is answered `409` when that hook failed or
  the document is gone. `appData`
  is checked before the body is read, kept in the metadata, and never answered. Build both on the server, not from what the client sent
  ([Web app](./guides/web-app.md#the-same-file-twice-and-your-own-data-dedupe-and-appdata)).

## Behavior to check

### Performance budgets in CI

Nothing to change. CI now holds ingest and search to bars of time and memory on every pull request
([Performance budgets](./measurements.md#performance-budgets-0999)). The package, its defaults and
the requests it sends are not changed by it: `npm run perf` is a script of the repository, not of
the package.

### Image files from a tool set of your own

`anthropic()` sends a file that a tool returns as an `image` block when its `mimeType` is an image
type; it sent every file as a `document` block, which the Messages API takes for PDF only.
`openAiCompatible({ pdfInput: true })` sends one as an `image_url` part, not a `file` part. The
library's own tools returned no image before 0.99.9.

**Who:** apps whose own tools return images through `executeWithFiles`-style answers to these
adapters. **What to do:** nothing; the new blocks are the ones the providers document for images.

### Readers of stored rounds refuse a newer round

`geminiToolTurns`, `openAiToolTurns`, `anthropicToolTurns` and `compactToolTurns` throw the
`TypeError` of `askWithFiles` for a round whose `version` is above `TOOL_TURN_VERSION` (1), or is
not a number (NaN, or a string such as `"1"`, as a database column of text gives it back). They
converted it as a round of version 1. No round that 0.99.9 or an earlier version stored, kept as it
was returned, is refused.

**Who:** apps that convert stored rounds while servers of a newer version answer the same chats,
and apps whose database gives `version` back as text.
**What to do:** store `version` as the number it was
([Stored documents and rounds](#stored-documents-and-rounds)).

## Rolling deploys

- **Owner checks.** While servers of 0.10 and 0.99.9 share a store, set `requireOwner` explicitly
  on both if your application ever ingests without an owner. A 0.10 server checks no owner by
  default, and a 0.99.9 server reads a document stored without one as missing: a chat answered by
  both in turn would find its files on one and not on the other. Once every server runs 0.99.9, the
  setting can go back to the default. An application that passes owners on every call needs
  nothing.
- **Stored shapes.** Servers of 0.10.x and 0.99.9 share a store and conversations: neither changes
  what is stored. From 0.99.9 on, a version that changes the shape of `DocumentMeta` or `ToolTurn`
  raises `DOCUMENT_META_VERSION` or `TOOL_TURN_VERSION` and still reads the shape before it. The
  older server refuses what a newer one wrote in a newer shape:
  - a document, with a `DocumentStoreError` of code `"NEWER_VERSION"` (503: retry on a newer
    server);
  - a stored round, with a `TypeError` that names its version. Since 0.99.9 this also comes from
    `geminiToolTurns`, `openAiToolTurns`, `anthropicToolTurns` and `compactToolTurns`
    ([Servers of two versions](./guides/deployment.md#servers-of-two-versions)).
- **Text versions** (0.99.15). A document keeps the text the version that stored it wrote. A
  0.99.14 server that reads an XLSX, DOCX or PDF uploaded by 0.99.15 (`textVersion: 2`):
  - names only its sheet, page or slide in a source;
  - drops from `aggregate_table` the rows a workbook hides, which 0.99.15 writes `Row 12 (hidden): | … |`
    and 0.99.14 does not read as rows: they are missing from its counts and sums, with nothing said;
  - says nothing of a workbook 0.99.15 stored in part. 0.99.14 does not know `meta.partial`, and
    its `aggregate_table` reads the `[Not read: …]` line as no row, so its numbers cover the rows
    kept as if they were the whole sheet, with no `coverage`, no `partial_note` and no line on the
    card. A call on a sheet that was not read at all gets "No table … in this file" or "The table
    is empty.", not the error that says the sheet was not read.

  **Finish the rollout before new workbooks are uploaded**: a workbook uploaded by a 0.99.15
  server while 0.99.14 servers still answer questions can get those answers. A 0.99.15 server reads
  the documents of 0.99.14 as they are, and says that a new upload reads them better.
- **Workbook rounds** (0.99.17). A round stored by 0.99.17 holds a workbook's reads, passages and
  overviews without "N|". A 0.99.15 server that reads it sends it back as it is, next to numbered
  text of its own in the same request, as stored rounds of 0.10 were mixed in decision 42. A
  0.99.17 server replaces each workbook result of a round stored by 0.99.15 by a short stand-in,
  and the model calls the tool again if it needs it (OLD-ROUNDS). Documents stored by 0.99.17
  read on 0.99.15 as they are (it ignores `hasTable` and `pageLabels`). Finish the rollout before
  long chats over workbooks resume.
- **Removed files** (0.99.17). `ToolTurn` keeps `version: 1`, so an older server accepts a round
  stored by 0.99.17. Stored rounds of a removed file go as stand-ins only on 0.99.17
  (`history.unplanned`): on an older server they go as stored, the file's text with them. Finish
  the rollout before long chats resume.

## New and optional

- **`handlers.list`**: the files of a chat at a `GET` route ([Upload handlers](#upload-handlers)).
- **`prepareUpload` returning `dedupe` and `appData`**, and **`UploadedContext.reused`**
  ([Upload handlers](#upload-handlers)).
- **`openAiResponses()`**: OpenAI's Responses API, for reasoning models that call the document
  tools ([The OpenAI Responses API](#the-openai-responses-api)).
- **Page images** for models without PDF input, and **small visual files sent as themselves**
  ([Page images and the files themselves](#page-images-and-the-files-themselves)).

### Page images and the files themselves

Nothing to change. Both are off until an adapter declares them, and the requests of a question
without them are byte for byte those of 0.10.2: the same tool declarations, system text and
capabilities. Only a tool set of your own that returns images sees a change
([Image files from a tool set of your own](#image-files-from-a-tool-set-of-your-own)).

- **A model without PDF input** (vLLM, DeepSeek, most servers behind Chat Completions) can now look
  at pages as images. It needs Node 24, `npm install unpdf@2 @napi-rs/canvas`, and:

  ```ts
  import { openAiCompatible } from "llm-large-files/openai";

  const model = openAiCompatible({ baseUrl: "https://api.deepseek.com/v1", model: "deepseek-v4-flash", apiKey: process.env.DEEPSEEK_API_KEY!, imageInput: true });
  ```

  With unpdf 1, which Node 22 runs, each look answers "Showing pages as images needs unpdf 2 or
  later, which runs on Node 24 or later." and the model answers from the text. On Node 22, unpdf 2
  installs with an `EBADENGINE` warning; it drew pages in our test on Node 22.23.5, but neither
  unpdf nor CI supports it.
- **Small visual files as the files themselves**: keep their originals (`keepOriginals: ["pdf"]`,
  and `"pptx"` for decks), then declare what the model reads:

  ```ts
  import { gemini, geminiApi } from "llm-large-files/gemini";

  // On the Gemini API, formats: ["pdf", "pptx"]. On Vertex AI, ["pdf"] only.
  const model = gemini(geminiApi({ apiKey: process.env.GEMINI_API_KEY!, model: "gemini-3.5-flash-lite" }), { documents: { formats: ["pdf"] } });
  ```

  On Vertex AI list `"pdf"` only: Vertex refused an Office file with HTTP 400 on Gemini 3 models.
  Each such file costs its pages again on every question (about 530 tokens a page on Gemini,
  3,500 on Claude). With an explorer, both models must declare it.
- **An adapter of your own** compiles as it is. Declare `toolFileTypes` or `documents` only once it
  places image tool files and `ModelTextMessage.files` (first in the turn); until then the loop
  sends it neither.
- **A loop of your own**: `ToolOptions.pageImages` gives one image file per page
  (`result.images` names them), and `prepare({ nativeDocuments })` lists in `native` the files to
  send before the text ([Your own tool loop](./guides/pdfs.md#your-own-tool-loop)).

### Question IDs

Nothing to change: question IDs are new and optional, and the requests are the same with and
without them.

- **`AskOptions.questionId`** labels a question for its retries. Every event
  (`EventBase.questionId`) and the result (`AskResult.questionId`) carry it, and nothing of it
  reaches the model.
- **`createQuestionRegistry()`** keeps a request sent again from paying twice: run the question
  through its `ask()` or `askStream()`, with the same `owner`, `scope` and `questionId` on the
  retry. Create one registry per process, at startup
  ([Question IDs](./reference/ask.md#question-ids),
  [When the stream breaks](./guides/web-app.md#when-the-stream-breaks-a-question-id)).
- **A request that joins a running question** gets its events from then on: no `run.start`, and a
  first `seq` above 1. A page that reads such a stream shows `result.text` of `run.finish` in place
  of the text it got.
- **Does my code compile?** Yes. Only a type built from `keyof EventBase` or `keyof AskResult` sees
  a new optional key, `questionId`.


### The OpenAI Responses API

Nothing to change: `openAiCompatible()` sends what it sent in 0.10.2. If you call GPT-5.4 or later
through it with `reasoning_effort: "none"` so that tool calls work, `openAiResponses()` lets the
model reason while it calls the tools:

```ts
import { openAiCompatible, openAiResponses } from "llm-large-files/openai";

const apiKey = process.env.OPENAI_API_KEY!;
// 0.10.x: Chat Completions, tool calls without reasoning.
const before = openAiCompatible({ apiKey, model: "gpt-5.5", contextTokens: 1_050_000,
  body: { reasoning_effort: "none" }, analysisBody: () => ({ reasoning_effort: "low" }) });
// 0.99.9: the Responses API, which reasons while it calls the tools.
const after = openAiResponses({ apiKey, model: "gpt-5.5", contextTokens: 1_050_000,
  body: { reasoning: { effort: "medium" } }, analysisBody: () => ({ reasoning: { effort: "low" } }) });
```

- `body` and `analysisBody` take fields of the Responses API: `reasoning: { effort }` for
  `reasoning_effort`, `max_output_tokens` for `max_completion_tokens`.
- `maxTokensField`, `systemRole`, `answerWithoutTools` and `pdfInput` are not options of
  `openAiResponses()`: part reads send `max_output_tokens`, the system text goes in
  `instructions`, the request for the answer sends `tool_choice: "none"`, and pages go where
  `toolFilePlacement` says (`"none"` by default).
- Errors are `OpenAiRequestError`, as before, and usage fills the same fields.
- Stored rounds (`toolTurns`) need no change: they hold no provider's form, and the rounds of one
  adapter go to the other.
- Azure OpenAI: `baseUrl: "https://{resource}.openai.azure.com/openai/v1"`, `headers: { "api-key": key }`
  or an Entra ID token as `apiKey`, and `model` is the deployment name.
- It has not been run live. Try it on a staging deployment before you move traffic to it
  ([OpenAI's Responses API](./guides/openai-compatible.md#openais-responses-api)).

## From 0.99.12 to 0.99.13

Most applications change nothing, or add one field to their mocks. What is stored does not change:
`DocumentMeta` keeps `metaVersion: 1` and `ToolTurn` keeps `version: 1`, so servers of 0.99.12 and
0.99.13 share a store and chats. Every change is in the [changelog](../CHANGELOG.md).

### Types that changed

| Code of yours | The error | What to write |
|---|---|---|
| An `AskResult` built by hand (a mock, a fixture), a `run.finish` event or a `run.error` `partial` built by hand, or a `Record<keyof AskResult, …>` | TS2741: `modelText` is missing. It is required since 0.99.13 | Add `modelText`. It equals `text` unless citations were hidden |
| A switch over every `NoticeCode` that ends in a `never` check (TS2322), or a `Record<NoticeCode, …>` (TS2739) | Two new codes, `"read_incomplete"` and `"citations_only"` | Add both cases ([`NoticeCode`](./reference/events.md#noticecode-and-noticedisplay)) |

```ts
import type { AskResult } from "llm-large-files";

declare const recorded: AskResult;
// 0.99.12 compiled without modelText.
const mock: AskResult = { ...recorded, text: "The fee is 5%.", modelText: "The fee is 5% (contract.txt L12)." };
```

Everything else in the types is new and optional (below).

### Behavior to check in 0.99.13

- **JSON error bodies.** Each JSON refusal of the Node handlers is now
  `{ error, code?, category, retryAfterMs? }`, with the same `error` and status as before. **Who:**
  tests that compare a body whole, such as `toEqual({ error: "Sign in first." })`, which is now
  `{ error: "Sign in first.", category: "unknown" }`. **What to do:** compare the fields you mean.
  A page can choose its words by `code` ([`ErrorBody`](./reference/node.md#errorbody)):

  ```ts
  import type { ErrorBody } from "llm-large-files/node";

  declare const response: Response;
  const body = (await response.json()) as ErrorBody;
  const shown = body.code === "legacy_office" ? "קובץ Word ישן: שמרו אותו כ-docx ונסו שוב." : body.error;
  ```

- **Tool errors in events.** `tool.end.error` and the steps say "No such column …" or "Ambiguous column …" with a count
  for a column error of `aggregate_table`, and "start_line N is past the end of the file, which
  has M lines." for a read past the end of a workbook. The model still gets the whole message.
  **Who:** apps or tests that show or pin these texts
  ([Tool errors that quote the document](./reference/events.md#tool-errors-that-quote-the-document)).
- **`read_document` past the end.** A `start_line` past the last line is refused, where it read
  the last line. **Who:** tool sets or tests of your own that relied on the clamp
  ([`read_document`](./reference/tools.md#read_document)).
- **Key, token and header functions that throw.** A connection that failed is retried, so the
  function can be called up to 4 times for one request. Any other failure is kind `"auth"`, status
  0, not retried, and told "The model refused the key or token it was sent.". The thrown error's
  message is the library's, and the function's own error is its `cause`. A whole-file read that
  fails this way sends the model that sentence in place of "The model request failed." (Gemini) or
  "The model could not be reached." (OpenAI and Claude). **Who:**
  apps that log `error.message` to see why a token could not be had. **What to do:** log
  `error.cause` ([A key or token function that fails](./guides/errors-and-reliability.md#a-key-or-token-function-that-fails)).
- **Node's 300 s limits.** A model request that Node's `fetch` cuts after 300 s without headers or
  body data is now a timeout, sent again once, not "could not be reached" sent again 3 times.
  **What to do:** to wait the adapters' full 600 s, give `fetch` longer limits
  ([Node's own time limits](./reference/errors-and-retries.md#nodes-own-time-limits)).
- **A raw socket error from an adapter of your own.** When your adapter or `generateText` fails
  with an error that has a connection code (`ECONNRESET`…) and no `kind`, `request.end` and
  `run.error` now say "The model could not be reached." (kind `"unreachable"`), never "could not
  be read from storage". `errorInfoOf` on the thrown error is unchanged. **Who:** pages that match
  the old words.
- **A Vertex token refresh after a 401** is now one `retry` event with `reason: "auth_refresh"`.
  **Who:** pages or metrics that count `retry` events as failures. **What to do:** skip those with
  a `reason`.
- **Whole-file reads that lose parts** say so: in the read's last request, in a note of the tool
  result, in a step that ends ", incomplete", and in a `read_incomplete` notice. The stand-in of
  any incomplete read (cut short, notes left out, notes only, or parts failed), sent when room is
  made or through `compactToolTurns`, keeps the fields and the note that say so. When every part is
  read and the read is complete, what is sent is byte for byte as before
  ([A read that lost parts](./reference/tools.md#a-read-that-lost-parts)).
- **Answers made only of citations**, under `showCitations: false`, are shown with the cited lines
  in words ("line 8", "שורה 8"), with a `citations_only` notice. They were shown empty. **Who:**
  pages that treat an empty `text` as no answer
  ([Citations the user does not see](./reference/ask.md#citations-the-user-does-not-see)).
- **Parallel reads before the first request.** A question reads the metadata and text of its
  documents up to 8 at a time. **Who:** a store of your own that cannot take calls in parallel.

### New and optional in 0.99.13

- **`AskResult.modelText`**: send it back as the assistant turn, and show `text`. With
  `showCitations: false`, 16 of 16 recorded follow-ups send their recorded requests from a history
  built with it, against 7 of 16 with `text`
  ([Conversations](./guides/conversations.md#storing-a-conversation-and-asking-the-next-question)).
- **`touchOnUse: true`** keeps a chat's files while the chat still uses them: with the default 72
  hours, a file used at 47 hours is still there at 73. A touch that fails is let go: the question
  goes on, and that file keeps the expiry it had
  ([Missing documents](./reference/ask.md#missing-documents)).
- **`refuseCrossSite: true`** on `createDocumentHandlers` refuses uploads and deletes that another
  site's page made a browser send. It becomes the default in 1.0
  ([Uploads from another site's page](./security.md#uploads-from-another-sites-page)).
- **The chatbot guide** turns on all three, names the files that are gone, and keeps the history
  small: the first request of question 15 of a chat drops from 276,271 to 66,086 estimated tokens
  ([A chatbot in one page](./guides/chatbot.md)).

## From 0.99.13 to 0.99.14

An application that does not ask for `citationMarkers` changes nothing: what it sends a model, what
it shows and what its SSE route sends a browser are those of 0.99.13. What is stored does not
change either: `DocumentMeta` keeps `metaVersion: 1` (its new `textVersion`, `lineSplits` and
`notesLines` are optional, and 0.99.13 ignores them), and `ToolTurn` keeps `version: 1`. Every
change is in the [changelog](../CHANGELOG.md).

### Types that changed

| Code of yours | The error | What to write |
|---|---|---|
| A `Record<keyof AskResult, …>` | TS2739: `anchors`, `sources` and `lineTalk` are missing | Add the three keys. An `AskResult` built by hand needs none of them: they are optional |
| A switch over every `AskEvent` type that ends in a `never` check | TS2322: `"citation"` is not handled | Add the case ([`citation`](./reference/events.md#citation)) |

### Behavior to check in 0.99.14

- **`showCitations: false` is `citationMarkers: "remove"`**, which hides more forms (lead-ins,
  square brackets, lists, a run at the end of a parenthesis) and puts a citation the answer needs
  into words where it stood ("שורה 8 בגיליון לקוחות") instead of deleting it. A list item made of
  citations alone is now put into words in place ("- line 2"), where 0.99.13 left the answer to the
  "citations only" rule. It also sends `citation` events, which the default SSE map passes to the
  browser with each source's file name and locator. **Who:** apps that pin the shown text in tests,
  and apps that must keep file names out of the browser: ask with `sources: "off"`
  ([A chat with files as knowledge](./guides/chatbot.md#a-chat-with-files-as-knowledge-and-no-chips)).
- **The evidence of a whole-file read has `lines: [[1, N]]`.** A test that compares
  `result.evidence` whole needs it.

### New and optional in 0.99.14

- **Chips:** `citationMarkers: "remove"` or `"token"`, `result.anchors`, `result.sources`, and
  the `citation` event ([Sources and chips](./reference/ask.md#sources-and-chips)).
- **Hover cards:** `files.readLines` and the preview route, `preview: { onPreview }`
  ([Quotes and previews](./security.md#quotes-and-previews)).
- **`llm-large-files/client`** for the browser, and **`result.lineTalk`** for your logs.
- **The chatbot guide** stores chips per turn, mounts the preview route, and has a recipe for a
  group chat with no sources ([A chatbot in one page](./guides/chatbot.md#chips)).

## From 0.99.14 to 0.99.15

0.99.15 makes the numbers of tables right, and two of its defaults change answers on purpose:
total rows are left out of sums, and dates written day and month first are read as dates, day
first unless a column proves otherwise. What is stored keeps `metaVersion: 1` (its new fields are
optional, and 0.99.14 ignores them), and `ToolTurn` keeps `version: 1`. Every change is in the
[changelog](../CHANGELOG.md).

### Types that changed

| Code of yours | The error | What to write |
|---|---|---|
| A `Record<keyof DocumentMeta, …>` | TS2740: `dateOrder`, `partial`, `filledCells`, `totalHints`, `tableJoins`, `runningLines`, `tableGaps`, `textNumberCells`, `formulaZeros`, `dateFormats` and `tableProfile` are missing | Add the keys. A `DocumentMeta` built by hand needs none of them: they are optional |
| A `Record<keyof ExtractedText, …>` | TS2740: the same keys but `dateOrder` and `tableProfile` | Add the keys |
| A `Record<keyof LargeFilesOptions, …>` or `Record<keyof IngestInput, …>` | TS2741: `dateOrder` is missing | Add the key |
| A `Record<keyof …>` of an adapter's options (`GeminiModelOptions`, `GeminiOwnOptions`, `OpenAiCompatibleOptions`, `OpenAiResponsesOptions`, `AnthropicOptions`) | TS2741: `outputLimits` is missing | Add the key |

### Behavior to check in 0.99.15

- **Total rows are left out of `aggregate_table`'s metrics**, and listed with their values. The
  model can pass `include_total_rows: true` to count them
  ([Total and subtotal rows](./reference/tools.md#total-and-subtotal-rows)). **Who:** tests that
  pin an aggregate's numbers over a sheet with a total row.
- **Dates are read in each column's order, day first by default.** For users who write month
  first, set the fallback, or the order of a file you know:

  ```ts
  import { createLargeFiles, FileDocumentStore } from "llm-large-files";

  export const files = createLargeFiles({
    store: new FileDocumentStore(process.env.DOCUMENTS_DIR!),
    dateOrder: "month-first", // 03/04/2026 is March 4 when no cell of the file shows the order
  });

  // owner and bytes: from the upload. A system you know writes its exports day first.
  await files.ingest({ name: "ledger.csv", bytes, owner, dateOrder: "day-first" });
  ```

  A cell that proves an order (`25/04/2026`) always wins over the fallback; an order given at
  ingest, or by the model's `date_order`, wins over the cells ([Dates](./reference/tools.md#dates)).
- **Numbers a workbook stores as text are left out of its sums**, as Excel's SUM leaves them out,
  and always reported (`numbers_stored_as_text`), so an amount column stored as text never sums to
  a silent 0 ([Numbers](./reference/tools.md#numbers)).
- **A PDF's tables may be numbered differently.** A table joined across pages counts once, so the
  tables after it are one lower, and two tables with the same columns one under the other on a page
  count as two, so the tables after them are one higher: "table 2" may name another table than in
  0.99.14. The result says so (`pages`, `tables_split`). Tables of other formats are neither joined
  nor split ([Two tables in one run of rows](./reference/tools.md#two-tables-in-one-run-of-rows)).
- **Documents stored by 0.99.14 keep their text.** `aggregate_table` and `read_document` tell the
  model, in `older_version_note`, that uploading the file again reads it as 0.99.15 does. Nothing
  is read again. Merged labels, hidden rows, formats, PDF joins and the text-stored numbers need a
  new upload.
- **Rolling deploys:** a 0.99.14 server that reads a workbook uploaded by 0.99.15 names only its
  sheet in a source, its `aggregate_table` drops the rows Excel hides (`Row 12 (hidden):`), and it
  gives no read-in-part note for a workbook 0.99.15 stored in part, whose numbers it gives as if
  the sheet were whole. Finish the rollout before new workbooks are uploaded
  ([Rolling deploys](#rolling-deploys)).
- **The request bytes change:** new arguments of `aggregate_table` and `search_document` (their
  declarations grow by 1,082 bytes, about 300 tokens), two corrected sentences, two words in the
  tool guide ("it reads every row it has"), a profile of the tables on the card of a CSV file
  or a workbook, and the new lines of a workbook's text. Prompt caches miss once for each
  conversation. Record again the request bodies your tests pin.
- **A workbook past `maxTextBytes` is read in part**, not refused; `meta.partial` says what was not
  read ([A file read in part](./reference/tools.md#a-file-read-in-part)).
- **With data loss prevention:** the card of a CSV file or a workbook names the commonest values of
  its columns and their smallest and largest, a workbook's text holds its cell notes, and tool
  results have new fields that quote cells. A hook that masks every string of a result covers them;
  cards skip the hook ([Security](./security.md#tool-results-ontoolresult)).

### New and optional in 0.99.15

- **`dateOrder`** on `createLargeFiles` and `ingest`
  ([`LargeFilesOptions`](./reference/library.md#largefilesoptions),
  [`IngestInput`](./reference/library.md#ingestinput)).
- **What the model can ask for:** `include_total_rows`, `show_rows`, `join_pages` and `date_order`
  on `aggregate_table`, `include_prefixed` on `search_document`
  ([`aggregate_table`](./reference/tools.md#aggregate_table)).
- **Metadata** an application may read: `meta.partial` for a workbook read in part, and the table
  fields of [`DocumentMeta`](./reference/library.md#documentmeta).
- **`createOutputLimits()`**, for tests whose adapters must not share what part reads learned
  ([Testing](./guides/testing.md#part-reads-that-learn-a-limit)).

## From 0.99.15 to 0.99.17

0.99.17 changes what the model sees: a workbook goes as Excel's rows with no line number, the model
is asked to cite with a mark, `[[app.log:L1203]]`, in place of a citation in a sentence, tool
results say where they are in the user's units, the notes of a whole-file read are checked, and
cards go through `onToolResult`. It also bounds what a
chat costs and takes removed files out of its history. What is stored keeps `metaVersion: 1` and
`ToolTurn` keeps `version: 1`. Every change, with what to do, is in the
[changelog](../CHANGELOG.md); the ones most applications meet are these.

### Types that changed

| Code of yours | The error | What to write |
|---|---|---|
| A `Record<keyof DocumentMeta, …>` | TS2739: `hasTable` and `pageLabels` are missing | Add the keys. A `DocumentMeta` built by hand needs neither: they are optional |
| A `Record<keyof AskOptions, …>` | TS2739: `history` and `remarks` are missing | Add the keys |
| A `Record<keyof ChatTurn, …>` | TS2739: `attachments` and `usedDocumentIds` are missing | Add the keys |
| A `Record<keyof AskResult, …>` | TS2739: `usedDocumentIds` and `remarks` are missing | Add the keys. An `AskResult` built by hand needs neither |
| A `Record<keyof Evidence, …>` | TS2739: `failedParts` and `skippedParts` are missing | Add the keys |
| A `Record<keyof AskLimits, …>` | TS2741: `answerWithinMs` is missing | Add the key |
| A `Record<keyof CitedSource, …>` | TS2741: `removed` is missing | Add the key |
| A `Record<keyof ExtractedText, …>` | TS2741: `pageLabels` is missing | Add the key |
| A `Record<keyof PrepareOptions, …>` | TS2741: `onCard` is missing | Add the key |
| A `Record<keyof ToolResultContext, …>` | TS2741: `card` is missing | Add the key |
| A `switch` over `NoticeCode` that ends in a `never` check | TS2322: `"remark"` is not assignable to `never` | Add the case |
| An import of `CitationHider`, `hideCitations`, `CitationHiderOptions`, `HiderEntry`, `HiderPlace`, `HiderNumber`, `attributedCitations` or `AttributedCitation` | TS2305: the module has no such exported member | Removed, with the reading of citations written in a sentence. Set `citationMarkers` on `askWithFiles` ([below](#behavior-to-check-in-09917)) |
| A `Record<NoticeCode, …>` | TS2741: `remark` is missing | Add the key |

A type with two keys more gives TS2739, and TS2741 once you have added one of them; a type with one
key more gives TS2741.

### Behavior to check in 0.99.17

- **The model cites with marks, and the library reads marks only.** It is asked for
  `[[app.log:L1203]]` and `[[sales.xlsx:Sales:Row 8]]` where 0.99.15 asked for `(app.log L1203)`
  ([The citation mark](./reference/ask.md#the-citation-mark)). What to check:
  - **The default shows what it showed.** With `citationMarkers: "keep"` each mark is shown in
    brackets with its file's name, `(app.log L1203)`. But `result.text` is then no longer the
    model's own text: `result.modelText` holds the marks. Send `modelText` back as the assistant
    turn, show `text`, and expect both in a test that compared them.
  - **`hideCitations` and `CitationHider` are gone.** `citationMarkers: "remove"` (or
    `showCitations: false`) takes the marks out as the answer streams. Code that hid citations in
    a stored text keeps the shown `text` with the turn instead: there is no function for it now.
  - **No citation is put into words.** With `"remove"`, a mark that a sentence used as its place
    ("from line [[app.log:L17280]]") leaves the sentence without it; `anchor.kind` is always
    `"removed"`, and `lineTalk.kept.count` 0. With `"token"` the chip stands there
    ([what is left as it comes](./reference/ask.md#citations-the-user-does-not-see)).
  - **`checkCitations` finds nothing in a text of 0.99.15**, whose citations are in brackets.
    Give it `modelText` of this version.
  - **Chats stored by 0.99.15** hold `(app.log L12)` in their answers. They go back to the model
    as stored, and are shown as stored. In a live check, follow-ups after such an answer wrote
    marks in 40 of 42 citations; the two others copied the old form, and were shown as written,
    with no chip.
  - **A chip is where its mark stood**: it may now be at the start of a line, or inside emphasis.
- **Cards go through `onToolResult`.** A hook sees one more call per searched file per question,
  with `card: true` and `call.id` `"card"`, shaped like a `get_document_overview` result with a
  `table_profile` field it does not have. A hook that throws on shapes it does not know now fails
  the question; one that counts, bills or logs calls counts cards too. To keep 0.99.15's cards,
  return undefined for `context.card`:

  ```ts
  import { askWithFiles, type AskOptions, type AskResult } from "llm-large-files";

  // options are those of askWithFiles, with your onToolResult.
  export function ask(options: AskOptions): Promise<AskResult> {
    const hook = options.onToolResult;
    return askWithFiles({ ...options, ...(hook ? { onToolResult: (context) => (context.card ? undefined : hook(context)) } : {}) });
  }
  ```

  ([Cards](./security.md#cards)).
- **A workbook's text in `onToolResult` has no "N|"**: reads, passages, overviews and a search's
  context lines hold `Row 8: | … |` lines; `lines` says which lines they are. Previews keep "N|".
- **The closing request says "with citations"** (`FINAL_ANSWER_REQUEST`), and the citation sentence
  of the system text follows the formats of the question's files, with a mark as its example.
- **Stored rounds** of a workbook from before 0.99.17: each result with numbered lines is replaced
  by a short stand-in, and the model calls the tool again if it needs it; `compactToolTurns`
  replaces it whatever its size.
- **`aggregate_table` is offered only when a file holds a table** (`DocumentMeta.hasTable`); a
  document stored before 0.99.17 keeps the format rule until it expires.
- **A document left out of `documentIds` takes its history with it** (`history.unplanned`,
  `"forget"` by default): its stored calls go as "removed" stand-ins, and an assistant turn whose
  `usedDocumentIds` name it is withheld. Pass every document of the chat, or `history: { unplanned:
  "keep" }` or `"send"` ([Conversations](./guides/conversations.md)).
- **`AskResult.remarks` and a `remark` notice come whenever the model wrote a remark**, with
  `remarks` unset: a test that compares a result or the events whole must expect them.
- **A 429 that names no wait is sent again 4 times from 2 s** when `retries` is not given: a test
  that throws one with no `retry.sleep` of its own waits up to 30 s.
- **Older results are shortened in an order** (the reads a later read covers, then the oldest,
  the whole-file reads `history` keeps last), only when a request does not fit and only until it
  fits; stored rounds are planned at their stand-ins' size.
- **The request bytes change** in most questions, and also where a window runs tight, a read is cut
  by `toolResultCharacters`, or a chat holds a removed file or an attachment. Prompt caches miss
  once for each conversation. Record again the request bodies your tests pin.
- **Rolling deploys:** a round stored by 0.99.17 and read by 0.99.15 goes back without "N|" next to
  numbered text, and the stored rounds of a removed file go back as stored on an older server
  ([Rolling deploys](#rolling-deploys)).

### New and optional in 0.99.17

- **`onCard`** on `files.prepare`, where `askWithFiles` passes its `onToolResult`, with the type
  `CardContext` ([`CardContext`](./reference/ask.md#cardcontext)).
- **What the model can ask for:** `sheet`, `start_row` and `end_row` on `read_document` over a
  workbook ([Workbooks: rows, not lines](./reference/tools.md#workbooks-rows-not-lines)).
- **Metadata** an application may read: `DocumentMeta.hasTable` and `pageLabels`, a page
  locator's `pageLabel`, and the evidence fields `failedParts` and `skippedParts`
  ([`Evidence`](./reference/ask.md#evidence)).
- **`AskOptions.history`** and **`boundHistory`**; **`pruneToolTurns`**, **`pruneSources`** and
  **`assistantTurnOf`** for a history you keep yourself
  ([`HistoryOptions`](./reference/ask.md#historyoptions)).
- **`AskOptions.remarks`**, **`limits.answerWithinMs`**, and the library's
  **`maxConcurrentModelRequests`**
  ([Model requests at once](./guides/deployment.md#model-requests-at-once)).
- **`ChatTurn.attachments`** and **`ChatTurn.usedDocumentIds`**.

## From 0.99.17 to 0.99.18

0.99.18 is about what surrounds a question: what a page shows while it runs, what a server keeps
of it afterwards, and the Node layer. It sends the model nothing new: the requests of a question
are byte for byte those of 0.99.17. What is stored keeps `metaVersion: 1`, and a `ToolTurn` keeps
`version: 1`. One change breaks code: what `sweep` returns. Every change, with what to do, is in
the [changelog](../CHANGELOG.md); the ones most applications meet are these.

### Types that changed

| Code of yours | The error | What to write |
|---|---|---|
| A store of your own with `sweep(): Promise<number>` | TS2416: `Promise<number>` is not assignable to `Promise<DocumentMeta[]>` | Return the metadata of each expired document the sweep removed, `[]` for none ([`DocumentStore`](./reference/library.md#documentstore)) |
| `const removed: number = await files.sweep()` | TS2322: `DocumentMeta[]` is not assignable to `number` | `(await files.sweep()).length` for the count |
| A `switch` over `AskEvent` that ends in a `never` check | TS2322: the `run.snapshot` event is not assignable to `never` | Add the case. Only a request that joins a running question gets it |
| A `switch` over `IngestEvent` that ends in a `never` check | TS2322: the `ingest.queued` event is not assignable to `never` | Add the case |
| A `QuestionRegistryStats` built by hand | TS2741: `replayBytes` is missing | Add the key |
| A `Record<keyof AskOptions, …>` | TS2739: `texts`, `onPartRead` and `withSpan` are missing | Add the keys |
| A `Record<keyof AskResult, …>` | TS2741: `refusedReads` is missing | Add the key. An `AskResult` built by hand needs none |
| A `Record<keyof Evidence, …>` | TS2741: `time` is missing | Add the key |
| A `Record<keyof ToolOutput, …>`, `ToolCallHooks`, `ToolSet` or `ProgressEvent` | TS2741: `structured`, `onPartRead`, `label` or `detail` is missing | Add the key |
| A subclass of `GeminiRequestError` with a `code`, `details`, `reason`, `domain` or `metadata` of another type | TS2416 | Rename your field, or give it the type the class now has |

No export was removed.

### Behavior to check in 0.99.18

- **Sweep on a schedule.** `FileDocumentStore` and `MemoryDocumentStore` no longer remove an
  expired document when it is read: it reads as missing, and stays until `files.sweep()` removes
  it. In return each expired document is in the list of exactly one sweep, so the job that sweeps
  can delete your own files and records
  ([Sweeping expired documents](./guides/deployment.md#sweeping-expired-documents)). If you set
  `ttlMs: Infinity` only because expiry left your uploads behind, you can set a real time to live
  now.
- **A request that joins a running question gets the earlier events.** Through a question
  registry, its `onEvent` gets every event of the run from `run.start` first, or those after its
  `afterSeq`. A page that held its text back until `run.finish` for a request that joined can show
  it as it streams; a listener that counts events sees the earlier ones again
  ([when the stream breaks](./guides/web-app.md#when-the-stream-breaks-a-question-id)).
- **Tests that compare whole values.** Each evidence entry has `time`, `executeWithFiles` returns
  `structured`, each `text` event has `at`, and a `tool.end` with a step has `summary`. Expect
  them, or compare the fields you mean.
- **Gemini through `openAiCompatible()`.** The thinking that endpoint bills and does not report is
  now counted in `usage.outputTokens` and `thoughtTokens`.

### New and optional in 0.99.18

- **For a page:** `tool.end`'s `summary` ([`ToolSummary`](./reference/tools.md#toolsummary)),
  `texts: hebrewTexts` ([the words of events](./reference/events.md#the-words-of-events-uitexts)),
  `createRunView` and `applyAskEvent` in `llm-large-files/client`
  ([the run view](./reference/events.md#the-run-view-createrunview-and-applyaskevent)), and
  `afterSeq` for a request that reconnects.
- **For a server:** `auditRecordOf(result)` ([the audit record](./reference/ask.md#auditrecordofresult)),
  `onPartRead` ([the parts of a whole-file read](./security.md#the-parts-of-a-whole-file-read-onpartread)),
  `withSpan` and `llm-large-files/otel` ([Tracing](./reference/otel.md)), and record and replay in
  `llm-large-files/testing` ([Recorded replies](./guides/testing.md#recorded-replies)).
- **For the Node layer:** `ingestWaitMs` and the `ingest.queued` event, and
  `createIsolatedExtractors({ permissions: true })`, which becomes the default at 1.0
  ([The permission model](./reference/node.md#the-permission-model)).

## From 0.99.18 to 0.99.19

0.99.19 is about citations that reach the screen as chips. Four ways of writing a citation that
models use are read as the marks they are, a page that draws chips gets helpers for it, and the
hover card of a workbook row reads the right row. It sends the model nothing new: the requests of
the 118 recorded eval cases are byte for byte those of 0.99.18. Code written for 0.99.18 compiles
as it is, and no export was removed. Every change, with what to do, is in the
[changelog](../CHANGELOG.md); the ones most applications meet are these.

### Types that changed

| Code of yours | The error | What to write |
|---|---|---|
| A `Record<keyof CitedSource, …>` | TS2739: `lines` and `whole` are missing | Add the keys. A `CitedSource` built by hand needs none: both are optional |

### Behavior to check in 0.99.19

- **A hover card asks the preview route for `source.lines`,** not for `from` and `to`. For a row
  of a workbook, `from` is the row's number and not its line's: a card that asked by `from` and
  `to` showed another row. Use `fetchSourceLines(source, { url })` or `sourceLinesQuery(source)`
  of `llm-large-files/client`, or send `source.lines` yourself, and show no lines for a source
  without them ([Chips and hover cards](./guides/chips.md)).
- **Four shapes in an answer are citation marks now:** one square bracket on each side
  (`[note.txt:L2]`), a range written as two marks (`[[app.log:L1172]]–[[app.log:L1186]]`), a whole
  mark alone in an inline code span, and the document's ID alone (`[[doc_1ba7…]]`). Each was shown
  as the model wrote it, and is now shown as a mark is: in parentheses with `"keep"`, a chip with
  `"remove"` or `"token"`. What stays as written is in
  [The citation mark](./reference/ask.md#the-citation-mark).
- **Tests that compare whole values, or the order of events.** Each source has `lines`; a chip's
  `citation` event may come one `text` event later than before, since a mark is given one
  character after it closed. The text and the chips of the result are the same.
- **Send `modelText` back as the assistant turn,** as since 0.99.17. With chips, `text` holds no
  marks, and a model that reads its own answers without them stops writing them.

### New and optional in 0.99.19

- **For a page that draws chips:** `citationsOf`, `answerPieces`, `tokenPieces`, `sourceCard`,
  `fetchSourceLines`, `sourceLinesQuery` and `sourcesList` in `llm-large-files/client`
  ([the reference](./reference/ask.md#for-a-page-that-draws-chips)), and a full page in React
  ([Chips and hover cards](./guides/chips.md)).
- **In a source:** `lines`, the lines a preview reads, and `whole`, for a citation of the file
  alone.
