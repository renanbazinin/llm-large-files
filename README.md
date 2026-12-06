# llm-large-files

Let an LLM answer questions about **books, logs, and other files larger than its request limit or
context window**.

Your users upload a 50 MB log or a 900-page book. Your model connector accepts 10 MB per request
and 1M tokens of context. This package bridges the gap:

- **Files that fit** go into the prompt whole, with their lines numbered. A table sent whole still
  gets tools, so its counts and sums are exact.
- **Files that don't** become a short summary card, and the model gets tools to **search**,
  **read line ranges**, or **read the whole file in parts** (map-reduce). Answers cite line numbers.
- **Pictures in a PDF** are not in its text. The model can **look at the real pages** when it
  needs to: a chart, a photo, a scan. A model without PDF input sees them as images, and a small
  PDF or deck with pictures can go to the model as the file itself (both opt-in).

It's a small library, not a framework: no model SDK, no server, and no UI are required. One tool
loop, `askWithFiles`, works with any model through an adapter. Adapters for **Gemini and Vertex
AI**, **any OpenAI-compatible endpoint** and **Claude** are included, and so are Node HTTP handlers.

```bash
npm install llm-large-files
```

While versions are 0.99.x, the candidates for 1.0, any of them may need changes in your code: pin
the exact version (`npm install --save-exact llm-large-files`) and read the
[changelog](CHANGELOG.md) before you raise it.

## Quickstart

With Gemini on Vertex AI, and an access token from Application Default Credentials
(`npm install google-auth-library`; on your own machine, `gcloud auth application-default login`):

```ts
import { readFile } from "node:fs/promises";
import { GoogleAuth } from "google-auth-library";
import { createLargeFiles, FileDocumentStore } from "llm-large-files";
import { askGemini, vertexAi } from "llm-large-files/gemini";

const files = createLargeFiles({ store: new FileDocumentStore("./data/large-files") });
const userId = "user-42"; // the signed-in user: every call names its owner

// When a user uploads a file:
const doc = await files.ingest({ name: "app.log", bytes: await readFile("./app.log"), owner: userId });

// When they ask about it:
const auth = new GoogleAuth({ scopes: "https://www.googleapis.com/auth/cloud-platform" });
const endpoint = vertexAi({
  project: process.env.GOOGLE_CLOUD_PROJECT!,
  model: "gemini-3.8-flash",
  accessToken: async ({ refresh }) => { // asked for on each request
    const client = await auth.getClient();
    if (refresh) client.setCredentials({ ...client.credentials, expiry_date: 1 }); // after a 401: the cached token was refused
    return (await client.getAccessToken()).token!;
  },
});
const result = await askGemini({
  files,
  endpoint,
  owner: userId,
  documentIds: [doc.id],
  messages: [{ role: "user", text: "What caused the outage, and when? Cite lines." }],
  onText: (delta) => process.stdout.write(delta), // optional: the answer as it streams
});
```

`result.steps` lists the tool calls in order, such as
`Search app.log (exact) for “failover” — 12 matching lines`, with the loop's own notices among
them (`Older tool results were shortened to make room in the request`). Show it under the answer so
users can see where the answer came from, as plain text: the steps quote what the model sent.

Using the **Gemini API** with a key, or an **enterprise gateway**? Swap the endpoint:

```ts
import { geminiApi, type GeminiEndpoint } from "llm-large-files/gemini";

const withKey = geminiApi({ apiKey: process.env.GEMINI_API_KEY!, model: "gemini-3.8-flash" });

// Your own proxy of Generate Content. Its headers are sent exactly as given.
const viaGateway: GeminiEndpoint = {
  url: "https://llm-gateway.example.com/v1/gemini:generateContent",
  streamUrl: "https://llm-gateway.example.com/v1/gemini:streamGenerateContent?alt=sse", // without it, no streaming
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.GATEWAY_KEY}` },
};
```

## Any model

`askGemini` is `askWithFiles` with a Gemini model. With another provider, name the model yourself:

```ts
import { askWithFiles } from "llm-large-files";
import { openAiCompatible } from "llm-large-files/openai";
import { anthropic } from "llm-large-files/anthropic";

// OpenAI, Azure OpenAI, DeepSeek, LiteLLM, vLLM, Ollama, OpenRouter: anything that speaks Chat Completions.
const deepseek = openAiCompatible({ baseUrl: "https://api.deepseek.com/v1", apiKey: process.env.DEEPSEEK_API_KEY!, model: "deepseek-v4-pro" });
// Claude. `fallbacks` lets another model answer when a safety classifier declines the request.
const claude = anthropic({ apiKey: process.env.ANTHROPIC_API_KEY!, model: "claude-opus-5-5", fallbacks: "default" });

const withClaude = await askWithFiles({
  files,               // `files`, `doc` and `userId` are those of the quickstart
  owner: userId,
  model: claude,       // writes the answer
  explorer: deepseek,  // optional: a second model, of any provider, that searches and reads
  documentIds: [doc.id],
  messages: [{ role: "user", text: "What caused the outage, and when? Cite lines." }],
  onText: (delta) => process.stdout.write(delta),
});

withClaude.answered;  // false when the last reply had no text (a blocked prompt, a reply cut off before any text, a tool call that could not be read): show your own message
withClaude.usage;     // { requests: 5, inputTokens: 32662, cachedInputTokens: 6086, outputTokens: 750, thoughtTokens: 0, byModel: { … } }
withClaude.evidence;  // [{ tool: "read_document", documentId, document: "app.log", lines: [[34100, 34110]] }, …]
withClaude.toolTurns; // pass these back in `messages`, between this question and its answer: a follow-up then needs no new search
```

How to keep a chat's history, tool turns included, across requests and servers:
[Conversations](docs/guides/conversations.md).

Every model gets the same loop. A failed request is sent again when another try can help (a lost
connection, HTTP 408, 409, 429 or 5xx), never for a quota that ran out or once text was shown. With
the built-in adapters, a model silent for 10 minutes before its reply (`firstByteTimeoutMs`) or 5
minutes inside it (`idleTimeoutMs`) is cut off and asked once more. A request the provider refuses
as too large is made smaller, or the files are planned again for a window a little smaller than the
one it names. An empty first reply, an unreadable tool call, or an answer that comes back without
text is asked for again, a repeated call gets a pointer to the result already shown, and by default
each file is read whole at most once a question.

A question that fails throws `DocumentsNotFoundError` for a file that expired, was deleted, or
belongs to another `owner`, `DocumentStoreError` when the store cannot be read or does not answer
within 30 s (`storeTimeoutMs`), or a
`ModelRequestError` whose `kind` (`"rate_limit"`, `"quota"`, `"timeout"`, `"context_overflow"`, …)
tells you what to show the user. `partialResultOf(error)` gives what it found and paid for:
[Errors and reliability](docs/guides/errors-and-reliability.md).

A model that has no adapter needs one object with an `id`, its `capabilities` (at least `toolFiles`
and `pageTokens`) and a `send` method, plus `generateText` to read whole files in parts:
[your own adapter](docs/guides/own-adapter-and-loop.md).

## Add it to a web app

```ts
import express from "express";
import { createDocumentHandlers } from "llm-large-files/node";

const app = express();
// `files` is the quickstart's. getOwner names the signed-in user (here, set on req.user by your
// auth middleware): each upload is then theirs alone.
const documents = createDocumentHandlers(files, {
  getOwner: (req) => (req as typeof req & { user?: { id: string } }).user?.id,
  refuseCrossSite: true, // another site's page cannot upload or delete in the user's name (new in 0.99.13)
});
app.post("/api/documents", documents.upload); // mount before express.json(): the body is the raw file
app.get("/api/documents", documents.list); // the user's documents, the oldest first (new in 0.99.9)
app.get("/api/documents/:id", (req, res) => documents.get(req, res, req.params.id));
app.delete("/api/documents/:id", (req, res) => documents.remove(req, res, req.params.id));
```

The browser uploads the raw file (`file` comes from an `<input type="file">`):

```ts
const response = await fetch("/api/documents", {
  method: "POST",
  headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(file.name) },
  body: file,
});
const summary = await response.json(); // 201: { id, name, format, lines, estimatedTokens, expiresAt, … }
// Otherwise { error, code?, category, retryAfterMs? } (code and category since 0.99.13): error is in English,
// and code ("legacy_office", "empty", "too_large"…) lets the page answer in the user's language.
```

When the user asks, stream the question to the page with `askStream` (new in 0.7.0): typed events
in order, from `run.start` through each tool call, its progress and the text as it is written, to
`run.finish` or `run.error`. Errors in events are told in words for users, and no text of the
documents is in them:

```ts
import { askStream } from "llm-large-files";
import { writeSseEvents } from "llm-large-files/node";

app.post("/api/chat", express.json(), async (req, res) => {
  const stream = askStream({
    files, model: claude, // `claude` is the adapter of "Any model"
    owner: (req as typeof req & { user?: { id: string } }).user?.id,
    documentIds: [String(req.body.documentId)],
    messages: [{ role: "user", text: String(req.body.question) }],
  });
  await writeSseEvents(res, stream); // one SSE message per event; stops the question if the page leaves
});
```

Pass the upload's `id` in `documentIds` and the same user as `owner`: a document
that has an owner is missing for anyone else. Owner checks are on by default (since 0.99.9): a
request whose `getOwner` returns `undefined` is answered 401 "Sign in first.", and a call without an
owner throws. A library made with `requireOwner: false` takes anonymous uploads. Never return an
empty string: it would be one owner shared by every caller without a user, and the upload is
answered 500. Reading the events in the browser, the upload's own progress, and
cancelling are in the [web app guide](docs/guides/web-app.md); every event is in
[Events](docs/reference/events.md). There's also a
[one-file demo server](https://github.com/renanbazinin/llm-large-files/blob/main/examples/server.ts) and a [command-line script](https://github.com/renanbazinin/llm-large-files/blob/main/examples/ask-cli.ts): from a
clone of this repository, run `npm install` and `npm run build`, then run them with Node 22.18 or a
later 22.x, or Node 23.6 or later.

**Uploads you do not trust.** These handlers read each upload in your server's process. Ingest
limits the text, the pages and the time of one file, refuses the zip bombs and the PDFs built to
hold a server that its checks recognize, and pauses for other requests between pages and slices of
its work. It does not refuse every file built to hurt a server. While a file is read, it takes
memory from your server's heap. Some steps run in one block, and no other request is answered
meanwhile. pdf.js reads one page of a PDF in one block: up to about 1.5 s for a page of a small
file that passes the page check, longer in a large file. `@cantoo/pdf-lib` reads one object of a
PDF in one block, about 0.1 to 0.35 s for each MB of it. Neither it nor pdf.js checks the memory
an object takes before building it: a crafted PDF of 732 bytes, whose object stream unpacks to
4 MB of empty dictionaries, ran a heap of 512 MB out of memory at ingest. What a stream unpacks to
is outside the heap: one of 1.6 KB took 1.6 GB of memory with 20 MB of heap. If your users can
upload files you do not trust, read them in child processes with a heap limit and a kill timer:
pass `createIsolatedExtractors().extractors`, from `llm-large-files/node`, to `createLargeFiles`
([isolated ingest](docs/reference/node.md#createisolatedextractorsoptions)). Give the server a
memory limit too, as [Deployment](docs/guides/deployment.md#uploads-and-ingest) shows, and do not
offer `view_pages` on their documents. What is refused, and what still holds the server:
[Security](docs/security.md#uploads).

## Pictures, charts and scans in PDFs

A large PDF goes to the model as text, and text cannot show a chart. Keep the uploaded PDFs, and
the model gets a tool, `view_pages`, that hands it the pages it asks for as a small PDF:

```bash
npm install unpdf @cantoo/pdf-lib  # Node 24; for Node 22, see Requirements
```

```ts
// In place of the quickstart's files:
const files = createLargeFiles({
  store: new FileDocumentStore("./data/large-files"),
  keepOriginals: ["pdf"], // off by default: a kept file takes disk space until it expires and is swept
});
setInterval(() => files.sweep().catch(console.error), 60 * 60 * 1000).unref(); // removes expired documents and their files
// askGemini needs no change. A step then reads: Look at report.pdf pages 12-14
```

`unpdf` reads the text of a PDF, and `@cantoo/pdf-lib` cuts its pages. With `askWithFiles`,
`view_pages` is offered only when every model of the question can be sent the same kind of file:
`gemini()` and `anthropic()` take PDF by default, `openAiCompatible()` only with `pdfInput: true`.
So the question above, with DeepSeek exploring, is not offered `view_pages` at all. When every
model of the question reads images and no PDF, each page goes as an image with
`openAiCompatible({ imageInput: true })`, on Node 24 with `unpdf` 2 and `@napi-rs/canvas`
([Pages as images](docs/guides/pdfs.md#pages-as-images)). Next to `gemini()` or `anthropic()`,
which take PDF, no kind of file is shared, and `view_pages` is still not offered.

Asked which bar of a chart is tallest, `gemini-3.5-flash-lite` said from the text that it could
not see the chart; with `view_pages` it looked at the page and answered correctly. It did not look
at a page for any of ten questions that the text answers. On Gemini a page costs about 530 tokens;
`anthropic()` counts 3,500 for Claude by default. Scans, tables, limits: [PDFs](docs/guides/pdfs.md).

## One model to explore, another to answer

Your application chooses the model: it is the `model` of the endpoint, and the package has no
default. That model does both halves of the work on a large file. It explores the file (searches,
reads, looks at pages), and then it answers. You can name a second model for the first half:

```ts
// In place of the quickstart's endpoint:
const endpoint = vertexAi({
  project: process.env.GOOGLE_CLOUD_PROJECT!,
  model: "gemini-3.8-flash",                        // writes the answer
  explorerModel: process.env.GEMINI_EXPLORER_MODEL, // optional: searches and reads
  accessToken: async ({ refresh }) => { // `auth` is the quickstart's
    const client = await auth.getClient();
    if (refresh) client.setCredentials({ ...client.credentials, expiry_date: 1 }); // after a 401: the cached token was refused
    return (await client.getAccessToken()).token!;
  },
});
```

Left out or empty, nothing changes: one model does both. With an explorer, the many requests of a
search through a large file go to that model, which can be a cheaper or faster one, and `model`
gets what the tools returned and writes the answer in one request. In eleven live checks with
`gemini-3.5-flash-lite` exploring, the other model answered every one correctly from what it found.
What each model gets, and what it costs: [An explorer model](docs/guides/explorer-model.md).

## What it handles

| | |
|---|---|
| **Formats** | Text, Markdown, logs (UTF-8 and UTF-16, and Hebrew, Arabic, Cyrillic, Japanese and Western European text in its older encoding), JSON/JSONL, CSV/TSV, HTML (the text a browser shows), DOCX (headings, clause numbers, tables, notes and comments), PPTX (slides in show order, tables, speaker notes), XLSX (every sheet, a line per row, with its row number), PDF (text layer, with tables rebuilt so empty cells stay empty; pages with a picture are marked, and the model can look at the pages themselves; scans of up to 30 pages when PDFs are kept) |
| **Logs** | Detected automatically; the card shows level counts, the time range, and the most frequent errors grouped by shape (`timeout after <n>ms to <ip>`) |
| **Books and documents** | An outline of headings with line numbers, including Markdown, "Chapter 12", numbered sections, and Hebrew chapter titles; for a PDF, Hebrew included, the lines set in larger type (new in 0.10.0) |
| **Counting** | Exact counts of matching lines, per hour, per code or per message shape, in one search; exact sums, averages and groups over the rows of a CSV, an Excel sheet or a table of a document with `aggregate_table`, which reads every row and runs no code. Since 0.10.0 a table small enough to be sent whole gets these tools too. Since 0.99.15 total rows are left out and listed, dates are read in each column's order (day first by default, `dateOrder` for month first), numbers stored as text are reported, merged labels are filled, and a PDF table across pages is one table |
| **Citations** | Answers cite line numbers, of files sent whole too (numbered since 0.10.0); `result.citations` checks each against what the tools showed, Hebrew forms ("שורה 12") included, and lists them; `showCitations: false` keeps them out of what the user sees |
| **Every language** | Search finds a Hebrew word with any prefix letter, a whole word too (since 0.99.15), words written with or without accents, quotes or gershayim either way; regex `\w` and `\b` know every script |
| **Limits** | One budget covers tokens *and* request bytes, so files fit both your context window and your connector's payload limit. It assumes 1M tokens and 10 MB: set `budget.contextTokens` for your model's window (an adapter's `contextTokens` can only make it smaller) |
| **Reliability** | Retries, waits on a silent model, recovery from a request too large, error kinds, answers that say when a filter or the output limit stopped them, and a time limit on every store call, so a network volume that hangs does not hold a server: see [Errors and reliability](docs/guides/errors-and-reliability.md) |
| **Models** | Gemini and Vertex AI, any OpenAI-compatible endpoint, Claude, or an adapter of your own. Two models of different providers can share a question |
| **Cost** | Usage summed over every request of a question, for each model, with ceilings on whole-file reads, requests and input tokens; since 0.10.0 every question has a ceiling on input tokens by default |
| **Privacy** | Documents belong to an `owner`, checked on every call by default; other users can't plan, read, or delete them |
| **Hostile uploads** | Limits on the text, pages and time of one file; zip bombs and PDFs built to exhaust a server are refused when the checks recognize them, with a code (`"hostile"`); ingest pauses for other requests between pages and slices. Not every hostile file is refused, and some steps hold the server for a while: read untrusted uploads in child processes with `createIsolatedExtractors`, which refuses a file that runs out of memory or time while the server goes on ([Security](docs/security.md#uploads)) |
| **Storage** | In memory, on disk with expiry, or your own store (Redis, S3, a database) |

## Live results

With `gemini-3.8-flash` on the Gemini API, a 5 MB log of 60,000 lines, well over the 1M window
(a generated log of that size is about 3.3M tokens by today's estimate), got the right root cause
of an outage, citing the right lines, in about 60 s over 11 tool calls.
For 0.10.0, an eval of Hebrew and English questions ran three times each on `gemini-3.5-flash-lite`
and `gemini-3.8-flash`: counts over tables sent whole were right in 24 of 24 on both. Every live
result with its date, model and setup, and what has not been run live, such as the
Claude adapter: [Measurements](docs/measurements.md).

## Documentation

- [Documentation index](docs/README.md): where to start, which entry point to use, a glossary, and every page in one line.
- [Getting started](docs/getting-started.md): install, a quickstart that runs, and the integration in short steps.

Guides, one task each:

- [A chatbot in one page](docs/guides/chatbot.md): the whole integration in about 190 lines: Vertex AI, a folder per user and chat, the history in a database.
- [Gemini and Vertex AI](docs/guides/vertex-and-gemini.md): endpoints, access tokens, thinking, whole-file reads, pages, gateways, Vertex quotas and errors.
- [OpenAI-compatible endpoints](docs/guides/openai-compatible.md): OpenAI, Azure OpenAI, DeepSeek, OpenRouter, vLLM, Ollama, LiteLLM, llama.cpp.
- [Claude](docs/guides/anthropic.md): setup, thinking, streaming, conversations that may only grow, gateways.
- [An explorer model](docs/guides/explorer-model.md): a cheaper model that explores the files while another answers.
- [Web app](docs/guides/web-app.md): uploads, answers and progress streamed over Server-Sent Events, cancelling.
- [Chips and hover cards](docs/guides/chips.md): an answer with a chip after each claim and a card with the cited lines, in React.
- [Conversations](docs/guides/conversations.md): the history you keep, tool turns included, across requests and servers.
- [Storage](docs/guides/storage.md): the store contract, owners, a layout per user and per chat session, retention.
- [Deployment](docs/guides/deployment.md): several servers, memory, sweeps, proxies and timeouts for streams, upgrades.
- [Errors and reliability](docs/guides/errors-and-reliability.md): every error and what to show the user, retries, waits, deadlines.
- [Costs and limits](docs/guides/costs-and-limits.md): the limits of a question, the budget per model, usage per user or session.
- [PDFs](docs/guides/pdfs.md): formats and optional packages, tables, pictures, `view_pages`, scans, extractors and OCR.
- [Your own adapter or loop](docs/guides/own-adapter-and-loop.md): a model without an adapter, or a tool loop of your own.
- [Testing](docs/guides/testing.md): testing your integration without a real model.

Reference, one page per module:

- [`llm-large-files`: the library and its documents](docs/reference/library.md): `createLargeFiles`, stores, budget, extractors.
- [`llm-large-files`: the tool loop](docs/reference/ask.md): `askWithFiles`, its options and result, the adapter contract.
- [`llm-large-files`: errors, retries, streams](docs/reference/errors-and-retries.md): `ModelRequestError` and its kinds, `withRetry`, `parseSseJson`.
- [`llm-large-files`: the tools](docs/reference/tools.md): every tool the model sees, its arguments, results and limits.
- [`llm-large-files`: events](docs/reference/events.md): `askStream`, the events of a question and of an ingest, `eventStream`.
- [`llm-large-files/gemini`](docs/reference/gemini.md): `askGemini`, `gemini()`, `geminiApi()`, `vertexAi()`.
- [`llm-large-files/openai`](docs/reference/openai.md): `openAiCompatible()`, `openAiResponses()` (new in 0.99.9) and their options.
- [`llm-large-files/anthropic`](docs/reference/anthropic.md): `anthropic()` and its options.
- [`llm-large-files/node`](docs/reference/node.md): `createDocumentHandlers`, its routes and responses, `createIsolatedExtractors`.
- [`llm-large-files/testing`](docs/reference/testing.md): `fakeModel` and `fakeFetch`, for your tests (new in 0.9.0), and `recordingFetch` and `replayFetch`, which record what a real model answered and replay it (new in 0.99.18).
- `llm-large-files/client`: what a page in the browser needs, with no Node import: `readEvents`, `createRunView` and `applyAskEvent` (the state of a running question, built from its events; new in 0.99.18), `insertCitationTokens`, `describeLocator`, `answerInfoOf`, `errorInfoOf` (new in 0.99.14, [sources and chips](docs/reference/ask.md#sources-and-chips)).
- [`llm-large-files/otel`](docs/reference/otel.md): `otelSpans(api)`, OpenTelemetry spans for a question, its model requests and its tool calls, made with the OpenTelemetry API you pass in (new in 0.99.18). The package still has no dependency.

[Changelog](CHANGELOG.md): what each version changed, and what to change in your code when you upgrade.
[Upgrading to 0.99](docs/upgrading-0.99.md) takes an application from 0.10.x step by step, and
[Upgrading to 0.10](docs/upgrading-0.10.md) from 0.9.0.

Also: [How it works](docs/how-it-works.md), [Security](docs/security.md),
[Troubleshooting](docs/troubleshooting.md) and [Measurements](docs/measurements.md). For
maintainers: [Contributing](https://github.com/renanbazinin/llm-large-files/blob/main/CONTRIBUTING.md) and [Publishing](docs/publishing.md).

## Requirements

Node.js 22.12 or newer. The package is ESM, and CommonJS code can `require()` it. For DOCX, PPTX
and XLSX install `jszip`, for PDF install `unpdf`, and to mark and show the pages of a PDF, and
refuse a page built to hold the server before it is read, install `@cantoo/pdf-lib`. All three are
optional:

```bash
npm install jszip unpdf @cantoo/pdf-lib        # Node 24 and later
npm install jszip unpdf@1 @cantoo/pdf-lib      # Node 22
```

On Node 24 and later, `npm install unpdf` installs unpdf 2, which asks for Node 24. On Node 22, the
pdf.js of unpdf 1.5.0 to 1.6.0 would stop the whole process. Such an unpdf is refused at the first
PDF, with a message that says what to install. To show pages as images to a model without PDF
input, install `unpdf` 2 and `@napi-rs/canvas` too, on Node 24 or later (`npm install unpdf@2
@napi-rs/canvas`): the canvas is optional as well.

## License

[MIT](LICENSE)
