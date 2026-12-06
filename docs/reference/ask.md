# The tool loop and the adapter contract

This is the reference for the part of `llm-large-files` that asks the questions: `askWithFiles`
and `askStream`, their options, limits and result, the conversation they take, the contract a model
adapter implements, usage totals and evidence. It is for you if you call `askWithFiles`, write or
wrap an adapter, or run a tool loop of your own. Sections link to the guide that explains the
task, where there is one.

```ts
import {
  askWithFiles, askStream, partialResultOf, DocumentsNotFoundError, UsageMeter, TOOL_TURN_VERSION,
  evidenceOf, mergeRanges, stubResult, compactToolTurns, boundHistory, pruneToolTurns, pruneSources,
  assistantTurnOf, DEFAULT_INPUT_TOKENS, answerInfoOf, checkCitations,
  EXPLORER_INSTRUCTION, FINAL_ANSWER_REQUEST, FINAL_ANSWER_AFTER_PAGES, FINAL_ANSWER_WITHOUT_TOOLS,
  createQuestionRegistry, QUESTION_ID_PATTERN, QuestionConflictError,
} from "llm-large-files";
import type {
  AskOptions, AskLimits, AskResult, MissingDocumentsAction, MissingDocumentsContext,
  ToolResultContext, ToolResultVerdict, CardContext, CitationCheck, LineCitation, AnswerInfo,
  HistoryOptions, RemovedSource, AssistantTurnRecord, AssistantTurnOptions,
  QuestionAskOptions, QuestionRegistry, QuestionRegistryOptions, QuestionRegistryStats,
  ChatMessage, ChatTurn, ToolTurn,
  ModelAdapter, ModelCapabilities, ModelRequest, ModelMessage, ModelTextMessage, ModelToolRound,
  ModelPart, ToolCall, ToolAnswer, SendHooks, ModelReply, GenerateText, GenerateUsage,
  ToolFileType, DocumentsCapability, NativeDocumentFormat,
  ModelUsage, UsageTotals, Evidence, NumberRange, AskEvent, EventStream,
} from "llm-large-files";
```

`llm-large-files/gemini` re-exports `DocumentsNotFoundError`, `partialResultOf`, `ChatTurn` and the
four message constants. They are the same values, documented here.

Contents:

- **The question:** [`askWithFiles(options)`](#askwithfilesoptions),
  [`askStream(options)`](#askstreamoptions), [`AskOptions`](#askoptions),
  [`AskLimits`](#asklimits), [`AskResult`](#askresult),
  [`partialResultOf(error)`](#partialresultoferror),
  [`DocumentsNotFoundError`](#documentsnotfounderror), [missing documents](#missing-documents),
  [`MissingDocumentsAction`](#missingdocumentsaction),
  [`MissingDocumentsContext`](#missingdocumentscontext),
  [`DEFAULT_INPUT_TOKENS`](#default_input_tokens),
  [`ToolResultContext` and `ToolResultVerdict`](#toolresultcontext-and-toolresultverdict),
  [`CardContext`](#cardcontext),
  [`CitationCheck`](#citationcheck), [`AnswerInfo`](#answerinfo),
  [question IDs](#question-ids) (`QUESTION_ID_PATTERN`, `createQuestionRegistry`,
  `QuestionConflictError`)
- **What the loop adds to its requests:** [`EXPLORER_INSTRUCTION`](#explorer_instruction),
  [`FINAL_ANSWER_REQUEST`](#final_answer_request),
  [`FINAL_ANSWER_AFTER_PAGES`](#final_answer_after_pages),
  [`FINAL_ANSWER_WITHOUT_TOOLS`](#final_answer_without_tools)
- **The conversation:** [`ChatMessage`](#chatmessage), [`ChatTurn`](#chatturn),
  [`ToolTurn`](#toolturn)
- **The adapter contract:** [`ModelAdapter`](#modeladapter),
  [`ModelCapabilities`](#modelcapabilities), [`ModelRequest`](#modelrequest),
  [`ModelMessage`](#modelmessage), [`ModelTextMessage`](#modeltextmessage),
  [`ModelToolRound`](#modeltoolround), [`ModelPart`](#modelpart), [`ToolCall`](#toolcall),
  [`ToolAnswer`](#toolanswer), [`SendHooks`](#sendhooks), [`ModelReply`](#modelreply),
  [`GenerateText`](#generatetext), [`GenerateUsage`](#generateusage),
  [`ToolFileType`, `DocumentsCapability` and `NativeDocumentFormat`](#toolfiletype-documentscapability-and-nativedocumentformat)
- **Usage:** [`ModelUsage`](#modelusage), [`UsageTotals`](#usagetotals),
  [`UsageMeter`](#usagemeter)
- **Evidence and ranges:** [`Evidence`](#evidence), [`NumberRange`](#numberrange),
  [`evidenceOf(call, result)`](#evidenceofcall-result), [`mergeRanges(ranges)`](#mergerangesranges),
  [`stubResult(call, result, hadFiles?)`](#stubresultcall-result-hadfiles),
  [`compactToolTurns(turns)`](#compacttoolturnsturns),
  [`boundHistory(messages, history)`](#boundhistorymessages-history),
  [`HistoryOptions`](#historyoptions),
  [`pruneToolTurns(turns, liveIds)`](#prunetoolturnsturns-liveids),
  [`pruneSources(sources, liveIds)`](#prunesourcessources-liveids) (`RemovedSource`),
  [`assistantTurnOf(record, liveIds, mode?, options?)`](#assistantturnofrecord-liveids-mode-options)
  (`AssistantTurnRecord`, `AssistantTurnOptions`)

The rest of the main entry is on three other pages: [library and documents](./library.md)
(`createLargeFiles`, the budget, stores, extractors, document types), [errors and
retries](./errors-and-retries.md) (`ModelRequestError` and its kinds, `withRetry`, timeouts,
`parseSseJson`) and [tools](./tools.md) (each tool the model sees, `TOOL_NAMES`, `ToolResult`,
`ToolFile`, `ToolDeclaration`). The events of a question and of an ingest (`AskEvent`,
`IngestEvent`, `EventError`, `eventStream`) are on [events](./events.md).

## The question

### askWithFiles(options)

```ts
declare function askWithFiles(options: AskOptions): Promise<AskResult>;
```

Answers the last user message of `options.messages` from the documents `options.documentIds`,
with any model that has an adapter. Documents that fit go into the prompt whole; the others are
shown as a card, and the model reaches them through tools. The loop runs the model's tool calls
within `limits` and ends with a request that must be answered in text, so a question ends with an
answer or with `answered: false`.

What it does, in order:

1. **Fits the budget to the models.** It takes the library's budget, with the fields of
   `options.budget` in place of its own, and fits it to what the adapters declare:
   `contextTokens`, `maxRequestBytes`, `tokenScale`, `outputTokens` (see
   [`ModelCapabilities`](#modelcapabilities)). `result.budget` is the outcome.
2. **Plans the documents** with `files.prepare`, for the room the conversation leaves. Documents
   that are missing are settled by `onMissingDocuments` before any model request: by default the
   question throws `DocumentsNotFoundError` ([missing documents](#missing-documents)).
3. **Sends one request without tools** to `model` when every document went in whole, no PDF can be
   looked at, and no table sent whole gets the tools, and returns its reply. So it does when the
   tools are there only for tables sent whole and not one tool turn fits (`limits.toolTurns: 1`,
   `limits.requests: 1`, or a ceiling with room for one request): one request without the tools,
   with no notice (since 0.10.0).
4. **Otherwise runs tool rounds.** The model that explores (`explorer`, or `model` without one)
   gets the tools; `model` does when no file is searched and the tools are there for tables sent
   whole (since 0.10.0). Of each turn's calls, the loop runs at most `limits.callsPerTurn`, up to
   four at a time, each result fitted to the room left in the request, and sends the results back.
   Tools run in at most `limits.toolTurns - 1` model turns. Before each tool request it checks the
   ceiling of the question ([`AskLimits`](#asklimits)): when what was spent, that request and the
   answer's request would pass it, the next request is the answer.
5. **Ends with the answer.** A reply with text and no tool call is the answer, when there is no
   explorer. A turn whose tool call could not be read (`finish: "malformed_call"`) is not, even
   with a remark in it (since 0.10.0). Otherwise (out of turns, room or `limits`, a reply with no
   text, an explorer that is done) `model` gets one more request: the tools listed,
   `toolChoice: "none"`, and one of the [`FINAL_ANSWER_*`](#final_answer_request) lines as a user
   turn at the end. When its reply has no text (it is empty, or holds a tool call the model was
   told not to make), that request is sent once more with a note after the line, which is not
   kept: "Your last reply had no text. No tool can be called in this reply: write the answer now,
   in text, from what is above." Not after a refusal (`blockReason`), a reply `"filtered"` or
   `"other"`, or one `"cut"` with nothing in it; not once `limits.requests` or the ceiling of input
   tokens is reached; and not when the question already made its two second tries (see
   [`ModelReply`](#modelreply)). New in 0.6.0. When the tools are there only for tables sent whole,
   a turn with no call whose reply is `"filtered"` or `"other"` with no text, or `"cut"` before any
   text, ends the question without this request, as the request of step 3 would end (since 0.10.0).
6. **Says how the answer ended.** `result.finish` is the `finish` of the reply whose text is the
   answer, or of the last reply when none answered. A `"filtered"` answer has an `answer_filtered`
   notice, a `"cut"` one an `answer_cut` notice, before `run.finish`; `filteredAnswer: "drop"`
   drops a filtered answer. `result.citations` checks the answer's line citations against the
   evidence. [`answerInfoOf`](#answerinfo) turns the result into the reason to show. New in 0.10.0.

A call of a tool the question does not have is not run, and takes no room in the request: it is
answered `Unknown tool “name”. The tools are: search_document, read_document, …`, and its
`tool.end` has outcome `"refused"`. Until 0.10.0 it was run, and given room at the cap of a
result, so a turn of such calls shortened the results of earlier turns for nothing.

The room for tool results is counted in tokens (since 0.10.0): each result at its document's own
characters per token (`characters` / `estimatedTokens`, from 0.8 to 4), not at 2 for every file. A
table of numbers takes about one token a character, and its results took twice their room. A
result that would still pass the room (a guess that came out low, or a tool set of your own that
does not keep to `maxResultCharacters`) is cut, in call order, before the model gets it.

A request that fails is sent again by the rule of `retry` (see
[`withRetry`](./errors-and-retries.md#withretryrun-options)), but never once text of its reply was
shown. A request the provider refuses as too large (`kind: "context_overflow"`) is never sent again
as it was: it is made smaller. Older tool results are shortened, at most twice a question, and
never when a model of the question is `appendOnly`. When that does not mend it, and no tool call
was answered and no text was shown yet, the documents are planned again, once, for a smaller window
worked out from the provider's numbers. A request larger than the tokens a minute (or a day) that
the provider allows (OpenAI's and Groq's TPM, HTTP 429 or 413) is this kind too, with that
allowance as the window, and its steps say so.
[How it works](../how-it-works.md#a-request-too-large-for-the-model) explains each step.

New in 0.9.0: the first request of a question is not sent to be refused. When the stored rounds of
earlier questions make it larger than the room it has in tokens, by the loop's own estimate (the
window less half of `reservedTokens`), their results are shortened first, in the same steps, until
it fits. The request is then what 0.8.2 sent again after the provider refused it, without the
refused request before it. Only tokens are counted here, as in that recovery: a request is not
shortened for its bytes alone. This is done for an `appendOnly` model too: a stored round has no
thinking in it, and nothing of the question was sent yet. Before, such a question failed on Claude.
`steps` says "Older tool results were shortened to make room in the request", once: a question
planned again shortens them again without saying so twice.

**Returns** an [`AskResult`](#askresult).

**Throws:**

| Error | When | [`partialResultOf`](#partialresultoferror) |
|---|---|---|
| `Error`: "budget.… must be a number above 0, and is …", or "budget.reservedTokens (…) must be smaller than budget.contextTokens (…)…" (the same for `mapChunkTokens`) | A field of `options.budget` is not a number above 0, or the fields cannot work together. Before any request. See [`resolveBudget`](./library.md#resolvebudgetbudget-limits). | undefined |
| `Error`: "The last message must be the user's." | `messages` is empty, or its last message is not a user turn. | undefined |
| `RangeError`: "limits.… must be a number, and is NaN. Leave it out for the default.", or `TypeError`: "limits.… must be a number, and is …" | A field of `options.limits` is NaN, or not a number. Before any request. New in 0.7.1. | undefined |
| [`DocumentStoreError`](./library.md#documentstoreerror) | The store could not be read while the documents were planned. The documents are not gone: try again. A store that fails during a tool call is not thrown: the model gets the message as the tool's `error`. | undefined |
| What a tool call rejected with | The tool set's `executeWithFiles` rejected: the question ends with it, and the model gets nothing of it. The calls of the turn still running stop. A store call that timed out inside a tool is thrown this way. | What the question had done |
| What `onToolResult` threw, or `TypeError`: "onToolResult returned …: it must return { result }, { reject: "why" } or undefined." | The hook threw, its promise rejected, or it returned another shape. The result is not sent. The message names the type of what it returned, the length of a string and the keys of an object, never a value (since 0.99.17: a string was quoted whole). New in 0.10.0. | What the question had done |
| [`DocumentsNotFoundError`](#documentsnotfounderror) | A document of `documentIds` was never stored, has expired or been deleted, or belongs to another `owner` or `scope`, and `onMissingDocuments` is `"throw"` (the default) or returned it; or a retry or replace of `onMissingDocuments` did not bring it back. Before any request. | undefined |
| `TypeError`: "onMissingDocuments must be "throw", "drop" or a function, and is …", or "onMissingDocuments returned …: it must return …" | `onMissingDocuments` is something else, or its function returned something else. New in 0.9.0. | undefined |
| What the function of `onMissingDocuments` threw | It threw, or its promise rejected. Before any request. New in 0.9.0. | undefined |
| `TypeError`: "questionId must be a string of 1 to 128 characters: …" | `questionId` is given and is not a question ID ([question IDs](#question-ids)). Before any request, after `run.start`, which then has no `questionId`. New in 0.99.9. | undefined |
| `TypeError("owner is required: requireOwner is on (the default). Pass the user's ID as owner, or create the library with requireOwner: false to allow calls without one.")`, `TypeError("scope is required: requireScope is on")` | The library requires an owner (the default since 0.99.9) or a scope ([`LargeFilesOptions`](./library.md#largefilesoptions)), and the question has none. Before any request. New in 0.9.0. | undefined |
| [`DocumentScopeError`](./library.md#documentscopeerror) | `scope` is not a valid scope, or the store threw one. Before any request when the scope is not valid. New in 0.9.0. | undefined |
| [`ModelRequestError`](./errors-and-retries.md#modelrequesterror), or the adapter's subclass (`GeminiRequestError`, `OpenAiRequestError`, `AnthropicRequestError`) | A chat request failed, and was not worth another try, still failed after `retry.retries` more, asked for a longer wait than `retry.maxDelayMs`, or had already shown text. A `context_overflow` that the recovery above did not mend. | What the question had done |
| Any other error of an adapter | Thrown as it came. An error without a numeric `status` is not sent again. | What the question had done |
| What a listener threw | `onEvent`, `onText`, `onActivity` or `onStep` threw. The question stops: the calls of the turn still running stop, and no request follows. New in 0.7.0 for a throw during a whole-file read (`onActivity` on its progress, `onEvent` on its events): 0.6.0 reported it to the model as the tool's error, and went on. | What the question had done, when the error is an object and the question was under way |
| The signal's reason | `signal` aborted. Nothing is sent or retried after that, no part of a whole-file read either. It is thrown at once, also while an adapter (or a part reader) that does not look at the signal is still at work, and also when the adapter then fails with its own error. Text that such an adapter sends later is not shown. Since 0.10.0 also while `files.prepare`, a tool call or `onToolResult` waits: on a store that hangs, with any `LargeFiles`. | What the question had done, when the reason is an object that no other question threw too (see [`partialResultOf`](#partialresultoferror)) |

When the documents were planned again after an overflow and the second plan fails before it sends
anything, the first overflow error is thrown, with what the first try had done. A whole-file part
read that fails does not end the question: the tool reports it to the model.

```ts
import { GoogleAuth } from "google-auth-library";
import { askWithFiles, DocumentsNotFoundError, partialResultOf, type AskResult, type ChatMessage, type LargeFiles } from "llm-large-files";
import { gemini, vertexAi } from "llm-large-files/gemini";

const auth = new GoogleAuth({ scopes: "https://www.googleapis.com/auth/cloud-platform" });
const accessToken = async ({ refresh }: { refresh: boolean }) => {
  const client = await auth.getClient();
  if (refresh) client.setCredentials({ ...client.credentials, expiry_date: 1 }); // after a 401: the cached token was refused
  return (await client.getAccessToken()).token!;
};
const project = process.env.GOOGLE_CLOUD_PROJECT!;

const model = gemini(vertexAi({ project, model: "gemini-3.8-flash", accessToken }));         // writes the answer
const explorer = gemini(vertexAi({ project, model: "gemini-3.5-flash-lite", accessToken })); // searches and reads

// files is your createLargeFiles(); userId, documentIds and messages are the chat being answered.
export async function answer(files: LargeFiles, userId: string, documentIds: string[], messages: ChatMessage[], signal: AbortSignal): Promise<AskResult> {
  try {
    const result = await askWithFiles({
      files, model, explorer, documentIds, messages, signal,
      owner: userId,
      limits: { toolTurns: 12, inputTokens: 2_000_000 },
      onText: (delta) => process.stdout.write(delta),
      onActivity: (status) => console.error(status),
      onStep: (line) => console.error(`Done: ${line}`),
    });
    if (!result.answered) console.error(result.blockReason ? `Declined: ${result.blockReason}` : "No answer: show your own message.");
    return result;
  } catch (error) {
    if (error instanceof DocumentsNotFoundError) console.error("Upload again:", error.ids);
    const partial = partialResultOf(error); // what the question found and paid for before it failed
    if (partial) console.error(`${partial.usage.requests} requests were answered before it failed`);
    throw error;
  }
}
```

`askGemini` (in [`llm-large-files/gemini`](./gemini.md)) is this function with Gemini models made
for you. Guides: [web app](../guides/web-app.md) (streaming, progress, cancelling),
[conversations](../guides/conversations.md), [explorer model](../guides/explorer-model.md),
[errors and reliability](../guides/errors-and-reliability.md).

### askStream(options)

```ts
declare function askStream(options: AskOptions): EventStream<AskEvent, AskResult>;
```

New in 0.7.0. [`askWithFiles`](#askwithfilesoptions) as a stream of its events, for a page that
shows the question as it goes. It starts the question at once and returns an async iterable of
[`AskEvent`](./events.md#askevent)s, in order: `run.start` first, then the plan, the requests, the tool
calls, the text and the notices, and last `run.finish` or `run.error`. Each event is also the one
`onEvent` would get.

| Member | What it is |
|---|---|
| `[Symbol.asyncIterator]()` | The events, read with `for await`. They wait in memory until they are read. The loop ends after the last event. It does not throw when the question fails: read the `run.error` event, or await `result`. Leaving the loop early (`break`, `return`, a throw) stops the question. It can be read once: a second `for await` throws `TypeError("These events can be read once.")`. |
| `result` | `Promise<AskResult>`: what `askWithFiles` returns, `toolTurns` included. It rejects with the question's error, and [`partialResultOf`](#partialresultoferror) works on that error. Awaiting it is optional: it never goes unhandled. |
| `abort(reason?)` | Stops the question. The stream ends after its last event, `run.error`. Without a reason, the question throws a `DOMException` named `"AbortError"`. |

The options are those of `askWithFiles`, with three differences:

- `streamText` defaults to `true`: the model is asked for the answer as it is written, and `text`
  events come as it arrives. Pass `streamText: false` to ask for each reply whole.
- `signal` still stops the question, as does `abort()` or leaving the loop.
- `onEvent`, when given, gets each event too, after the stream. A throw from it ends the question
  with that error, and the stream still ends with the `run.error`; a throw on `run.finish` leaves
  the stream ending with `run.finish`, and `result` rejects with it.

```ts
import { askStream, partialResultOf, type AskOptions, type ToolTurn } from "llm-large-files";

// options are those of askWithFiles. Returns the tool rounds to keep with the conversation.
export async function showQuestion(options: AskOptions): Promise<ToolTurn[]> {
  const stream = askStream(options);
  for await (const event of stream) {
    if (event.type === "tool.start") console.error(`${event.label}…`);
    if (event.type === "tool.progress") console.error(`${event.message}…`);
    if (event.type === "text") process.stdout.write(event.delta);
    if (event.type === "run.error") console.error(`\nFailed: ${event.error.message}`); // safe to show
  }
  try {
    return (await stream.result).toolTurns;
  } catch (error) {
    console.error(error); // the provider's own words, for your logs
    return partialResultOf(error)?.toolTurns ?? [];
  }
}
```

To send the events to a browser as Server-Sent Events, pass the stream itself to
[`writeSseEvents`](./node.md#writesseeventsresponse-events-options): it stops the question when the
client goes away. An async
generator that wraps the stream stops it only when it next yields; change what is sent with the
`map` option instead. What each event holds, and what goes over the wire: [events](./events.md).
[`eventStream`](./events.md#eventstreamrun-options) makes the same kind of stream around any
function that takes an `onEvent` and a `signal`.

### `AskOptions`

The options of `askWithFiles`.

| Option | Type | Default | What it does |
|---|---|---|---|
| `files` | [`LargeFiles`](./library.md#largefiles) | required | The library that holds the documents, plans them and makes the tools. |
| `model` | [`ModelAdapter`](#modeladapter) | required | The model that answers. Without `explorer`, it also makes the tool calls and reads whole files in parts. |
| `explorer` | `ModelAdapter \| undefined` | none | A second model, of any provider, that makes the tool calls (search, read, look at pages) and reads whole files in parts. `model` then writes the answer from what the tools returned. Its requests get [`EXPLORER_INSTRUCTION`](#explorer_instruction), and its text is not shown. Left out, or the same object as `model`: one model does both. A question in which no file is searched and the tools are there for tables sent whole does not use it: `model` runs the tools (since 0.10.0). |
| `documentIds` | `string[]` | required | The documents this question may use. Duplicates count once. One that is missing throws [`DocumentsNotFoundError`](#documentsnotfounderror), unless `onMissingDocuments` says otherwise. |
| `messages` | [`ChatMessage[]`](#chatmessage) | required | The conversation, oldest first. The last message must be the user's question. The loop works on copies: your array is not changed. |
| `documentPlacement` | `"first" \| "last"` | `"first"` | Where document text and cards go. `"first"`: at the start of the first user turn, where they stay as the conversation grows, so the provider's prompt cache can reuse them on every follow-up question. `"last"`: after the text of the latest user turn; they then move on every turn and are billed in full each time. |
| `system` | `string` | none | Your system instruction. It is trimmed, and the guide to the document tools is added after it when a document is reached through tools or has pages to look at. |
| `owner` | `string` | none; required unless the library has `requireOwner: false` (since 0.99.9) | The user (or tenant) asking. A document ingested with another owner is treated as missing, and so is one ingested without an owner, under `requireOwner` (the default). Without `owner`, the question throws a `TypeError` before any request; under `requireOwner: false`, only documents ingested without one can be used. |
| `scope` | [`DocumentScope`](./library.md#documentscope) | none | The scope of the question, such as `[userId, chatId]`. Every store call of the question carries it, and a document ingested with another scope is treated as missing. The tools check the owner and scope the store holds against `owner` and `scope` (`ToolOptions.access`). New in 0.9.0. |
| `onMissingDocuments` | `"throw" \| "drop" \| ((missing: string[], context: MissingDocumentsContext) => MissingDocumentsAction \| Promise<MissingDocumentsAction>)` | `"throw"` | What to do when documents of `documentIds` are missing: expired, deleted, never stored, or of another owner or scope, which look the same. Settled before any request. `"throw"`: [`DocumentsNotFoundError`](#documentsnotfounderror), as before 0.9.0. `"drop"`: the question is answered without them. A function: it gets the missing IDs, and says what to do. See [missing documents](#missing-documents). New in 0.9.0. |
| `limits` | [`AskLimits`](#asklimits) | `{}` | The limits of this question: tool turns, calls per turn, whole-file reads, ceilings on tokens and requests. |
| `retry` | [`RetryOptions`](./errors-and-retries.md#retryoptions) | `{ retries: 3, baseDelayMs: 500, maxDelayMs: 60_000 }`; a 429 that names no wait: 4 retries from 2 s (since 0.99.17) | How a failed model request is sent again: chat requests and whole-file part reads. `{ retries: 0 }` turns it off. |
| `budget` | `Partial<`[`Budget`](./library.md#budget)`>` | the library's | Budget fields for this question, in place of the library's. Fields given nowhere follow the context window. The budget is then fitted to the models either way: `result.budget` shows it. |
| `wholeDocumentAnalysis` | `boolean` | `true` | Offer `analyze_whole_document`, which reads a whole file in many model requests. It is offered only when the model that explores has `generateText` and a document reached through tools is small enough to be read in about `budget.maxMapChunks` parts or fewer. `false` withholds it. The tool guide names it only when it is offered, and a card offers it only for a file that is small enough. With `false`, or a model that explores without `generateText`, a card says that its file can be searched and read by line ranges, not that it can be analyzed whole or is too large for that. |
| `viewPages` | `boolean` | `true` | Offer `view_pages` for PDFs whose original file is kept (`keepOriginals`). It is offered only when no model of the question has `capabilities.toolFiles: "none"`, and all of them take one kind of file (`capabilities.toolFileTypes`: one small PDF, or, since 0.99.9, each page drawn as an image). It changes nothing for a library that keeps no originals. |
| `nativeDocuments` | `boolean` | `true` | Send small visual files sent whole (a PDF with a picture or a scanned page, a deck) as the files themselves too, before their text, when every model of the question declares `capabilities.documents` and their original is kept. It changes nothing unless an adapter declares `documents`; `false` sends text only. Another value is a `TypeError` before any request ([The file itself](../guides/pdfs.md#the-file-itself-for-small-visual-files)). New in 0.99.9. |
| `showCitations` | `boolean` | `true` | Whether the user sees the answer's citations. Since 0.99.14 `false` is `citationMarkers: "remove"`, and `true` is `"keep"`; given both, they must agree. `true`: each is shown in brackets, `(report.docx L188-L200)`. `false`: the model is asked to cite all the same (the requests are those of `true`), and `result.citations` checks and lists the citations (`cited`), but they are taken out of `onText`, the `text` events and `result.text`, each with the spaces before it. Since 0.99.17 the model cites with marks, `[[report.docx:L188-L200]]`: text from a `[[` is held back until its `]]`, the end of its line or 300 characters, so a mark never shows for a moment. What is no whole mark stays as the model wrote it: brackets with other words in them, a file that is not in the question, a mark inside code, and a line told in a sentence ("line 12 of the contract says"). Since 0.99.13 [`AskResult.modelText`](#askresult) keeps the answer as the model wrote it, marks included: send that back as the assistant turn. An answer made only of citations is not shown empty: the lines it cited are shown in words ("line 8", "שורה 8"), with a `citations_only` notice. Another value is a `TypeError` before any request ([Citations the user does not see](#citations-the-user-does-not-see)). New in 0.99.12. |
| `citationMarkers` | `"keep" \| "remove" \| "token"` | `"keep"` | How the answer's citations are shown in `onText`, the `text` events and `result.text`. The model writes each as a mark, `[[app.log:L1203]]` (since 0.99.17). `"keep"`: each mark in brackets with its file's name, `(app.log L1203)`, `(sales.xlsx, Sales, Row 8)`, as answers held them until 0.99.17: no `anchors`, no `sources`, no `citation` events. `"remove"`: each mark taken out, with the spaces before it. Each one leaves a chip: [`result.anchors`](#askresult), [`result.sources`](#askresult) and a [`citation` event](./events.md#citation). No citation is put into words where it stood any more ([what is left as it comes](#citations-the-user-does-not-see)). `"token"`: as `"remove"`, with `⟦n⟧` (U+27E6, U+27E7) in each mark's place, for a page that renders Markdown ([`insertCitationTokens`](#insertcitationtokenstext-anchors)). The model is asked the same in every mode, and `result.modelText` is its own text. Another value is a `TypeError` before any request ([Sources and chips](#sources-and-chips)). New in 0.99.14. |
| `sources` | `"on" \| "off"` | `"on"` | `"off"` for a chat that shows no chips and no previews, such as a group chat with files as knowledge: the text is as with `citationMarkers: "remove"`, no `citation` event is sent, and `result.anchors` and `result.sources` are empty, so no event, `run.finish`, `run.error` or SSE message carries a file name, locator or quote of a source. `result.citations` keeps its meaning, and the model is asked as always. With `"off"`, `citationMarkers` defaults to `"remove"`; `"keep"`, `"token"` or `showCitations: true` is a `TypeError` before any request. New in 0.99.14. |
| `onText` | `(delta: string) => void` | none | The answer's text as it arrives. With it, `streamText` defaults to `true`, and the adapter streams when it can; otherwise the text of each reply comes once the reply is in: in one piece, or from `gemini()`, one piece for each text part. A remark the model wrote before a tool call comes too, and the text of a later reply then starts with `"\n\n"`. With an explorer, only the answering model's text comes. It is never taken back: where text is (`remarks: "hide"`, `filteredAnswer: "drop"`), only a `notice` event with `discardText` says so ([Taking text back](../guides/errors-and-reliability.md#taking-text-back-discardtext)). |
| `streamText` | `boolean` | `true` with `onText`, and in [`askStream`](#askstreamoptions); `false` otherwise | Whether to ask the model for the answer as it is written: the loop then passes `onText` to the adapter's `send` ([`SendHooks`](#sendhooks)), and an adapter that can stream does. A reply that fails after its first piece of text is not sent again: that text was shown. With `false`, the text of each reply comes once the reply is in, to `onText` and as `text` events, and a reply that fails can be sent again. A listener of the events alone (`onEvent` without `onText`) does not change how the model is asked. New in 0.7.0. |
| `onActivity` | `(text: string) => void` | none | Short-lived status, in English unless `texts` says otherwise: each tool call as it starts ("Search app.log (exact) for “timeout”…"), "Too large to read at once: app.log. Searching instead…", the progress of a whole-file read, a retry of a chat request ("The model did not answer (HTTP 503). Trying again in 2 s…", "The model could not be reached. Trying again…", or, for a reply that began and was cut off on its way, "The model's reply was cut off on its way. Trying again…"), and "Writing the answer…" before the request for the answer. Show it as plain text: a tool call's line can quote the model's words. The retries of a whole-file read's requests are not told here: they come only as `retry` events. |
| `onStep` | `(text: string) => void` | none | Each finished step, the same lines as `result.steps`, as they happen. |
| `onEvent` | `(event: AskEvent) => void` | none | Everything the question does, as typed events in order: `run.start`, the `plan`, each model request (`request.start`, `retry`, `request.end`), each tool call (`tool.start`, `tool.progress`, `tool.end`), the text, the notices, and last `run.finish` or `run.error`. See [events](./events.md). `onText`, `onActivity` and `onStep` still get the same strings, at the same moments. A model error in an event is told by its kind and status, never in the provider's words ([`EventError`](./errors-and-retries.md#errors-in-events-eventerror)). Tool results are left out unless `eventResults` is set. A throw from it ends the question with that error ([a listener that throws](./events.md#a-listener-that-throws)). New in 0.7.0. |
| `runId` | `string` | `"run_"` and 16 hex digits | The `runId` of every event of the question. Pass your own to find the events in your logs. New in 0.7.0. |
| `questionId` | `string` | none | A stable ID of this question, made by the client for the turn, such as a UUID, and the same when the request is sent again: 1 to 128 letters, digits, `.`, `_`, `:` or `-`, starting with a letter or a digit ([`QUESTION_ID_PATTERN`](#question-ids)). Every event of the question (`EventBase.questionId`) and its result carry it. On its own it only labels the question: [`createQuestionRegistry()`](#question-ids) runs questions by it. It is never sent to the model: the requests are the same with and without it. Another value is a `TypeError` before any request. New in 0.99.9. |
| `eventResults` | `boolean` | `false` | Put each tool result in its `tool.end` event (`result`), and `toolTurns` in the result that `run.finish` and `run.error` carry. Off by default: results hold the text of the documents, and events are often sent on to a browser. The result `askWithFiles` returns always has `toolTurns`. Either way, since 0.99.13, a tool error that quotes the document (the column names of a table, the sheet names of a workbook) reaches `tool.end.error` and the steps in the library's words, with a count; the model, and `result` with `eventResults`, get it whole ([what events carry](./events.md#tool-errors-that-quote-the-document)). New in 0.7.0. |
| `storeRounds` | `"full" \| "compact"` | `"full"` | How `result.toolTurns` holds the results of the question's calls. `"full"`: as the model had them. `"compact"`: each large result replaced by its stand-in ([`stubResult`](#stubresultcall-result-hadfiles)), as [`compactToolTurns`](#compacttoolturnsturns) makes it, so a stored question takes a few hundred bytes for most calls instead of up to 24,000 characters (the stand-in of a whole-file read keeps its notes, up to 6,000 characters). A later question sends the stand-ins, and the model reads again what it needs, at the price of a tool call. The requests of this question are the same either way. Another value is a `TypeError`. New in 0.10.2. |
| `history` | [`HistoryOptions`](#historyoptions) | none | How much of the stored tool rounds goes back to the model whole. `{ fullQuestions: 2, wholeReads: 2 }`: the rounds of the last 2 earlier questions as stored, and the newest 2 whole-file read results of the chat whole; every other result of an older question as its stand-in ([`stubResult`](#stubresultcall-result-hadfiles)), so a long chat's requests stop growing with it. Worked out from `messages` alone on every question; what you store stays full. Left out (or with neither count), every stored round goes back as stored. Its `unplanned` says what becomes of the history of a document this question does not plan: by default its stored calls go as a "removed" stand-in, and an assistant turn whose `usedDocumentIds` name it goes as a stand-in too. See [`HistoryOptions`](#historyoptions). New in 0.99.17. |
| `remarks` | `"show" \| "hide"` | `"show"` | Text the model writes in a request that goes on to call tools (or whose tool call could not be read, or a draft answer asked for again) is a remark: a `remark` notice names its request, and `result.remarks` lists it. `"show"` keeps it in `text` and `modelText`, as before. `"hide"` takes it out of both once its request ends: the notice then has `discardText: true` and `keepChars` (keep that many characters of the shown text, in UTF-16 code units), and the remark's chips and the sources only they open are dropped. Given (either value), `text` events carry their request's `purpose` and `result.remarks` is there even when empty. What is sent to the model does not change. The take-back is told only in events: a page that hides remarks listens to them (`onEvent`, `askStream`), since `onText` cannot take text back. White space alone is not a remark. A `TypeError` for another value. See [Taking text back](../guides/errors-and-reliability.md#taking-text-back-discardtext). New in 0.99.17. |
| `texts` | [`UiTexts`](./events.md#the-words-of-events-uitexts) | `englishTexts` | The words the question shows a user while it runs: the `label` of each tool call, its `step`, the messages of notices, retries and whole-file read progress, what `onActivity` and `onStep` get, and `result.steps`. `hebrewTexts` ships with the package; a pack of your own spreads one of them. An application with several languages passes the pack of each question's user. The error of a tool call stays as the model was sent it, in English. None of these words is sent to a model. A value that is not a pack is a `TypeError` before any request. New in 0.99.18. |
| `touchOnUse` | `boolean` | `false` | Touch the documents the question plans ([`files.touch`](./library.md#filestouchid-access)) once less than half of their time to live is left, so that a chat that still uses its files keeps them. With the default `ttlMs` of 72 hours, a file used 47 hours after its upload is kept 72 hours from then, and one used at 10 hours is not touched, with no store call. Each touched document costs 2 store calls (its metadata read, then written), 8 documents at a time, before the first model request; what is sent to the model does not change. A document found gone meanwhile is left alone. The touches are best effort: one that the store fails leaves that document's expiry as it was, and the question goes on. A library that `createLargeFiles` did not make is taken to have the default 72 hours, by `Date.now()`, and its `touch` is called; one without `touch` is a `TypeError`, and so is a store without `patchMeta`. A document that never expires (`ttlMs: Infinity`) is never touched. Another value is a `TypeError` before any request. Off by default: how long files are kept is the application's to say ([missing documents](#missing-documents)). New in 0.99.13. |
| `filteredAnswer` | `"keep" \| "drop"` | `"keep"` | What to do with an answer that a filter of the provider stopped (`result.finish` `"filtered"`). `"keep"` keeps its text, as in 0.9, with `answered: true` when it has some. `"drop"` gives `answered: false` and `text: ""`. Text that was already sent (`onText`, `text` events) cannot be taken back: the `answer_filtered` notice then has `discardText: true`, before `run.finish`, and the page takes the text away. Text of a reply that was not streamed is not sent at all. Any other value (`"Drop"`, `true`) is a `TypeError` before any request: it would keep an answer that was meant to be dropped. See [filtered and cut answers](../guides/errors-and-reliability.md#filtered-and-cut-answers). New in 0.10.0. |
| `onToolResult` | `(context: ToolResultContext) => ToolResultVerdict \| undefined \| Promise<ToolResultVerdict \| undefined>` | none | Called with the result of every tool call that ran, as soon as it is in (the hooks of one turn may run at the same time), before the model, the evidence, the steps and the events get it ([`ToolResultContext` and `ToolResultVerdict`](#toolresultcontext-and-toolresultverdict)). A call that was refused, not run, or answered with a pointer is not passed to it. What it throws, or a value of another shape, ends the question. For data loss prevention: [security](../security.md#tool-results-ontoolresult). Since 0.99.17 the card of each searched file goes through it too, with `card: true`: return undefined for `context.card` to send a card as it is ([`CardContext`](#cardcontext)). New in 0.10.0. |
| `onPartRead` | `(context: PartReadContext) => PartReadVerdict \| undefined \| Promise<PartReadVerdict \| undefined>` | none | Your say on each model request of a whole-file read (`analyze_whole_document`), which `onToolResult` does not see. Called twice a request: before it is sent (`context.stage` `"request"`, `text` the prompt with the part's lines, or the notes) and when its reply came (`"reply"`). The context also has `documentId`, `document`, `callId`, `purpose` (`"part"`, `"merge"`, `"final"`), `detail` and, for a part, `lines`. Return `{ text }` to put another text in its place, `{ reject: "why" }` to refuse the request, or nothing. A part refused counts as a part that could not be read: the model is told so with your reason, and the read's evidence lists its lines in `failedParts`. A hook that throws fails the question with what it threw. Guide: [the parts of a whole-file read](../security.md#the-parts-of-a-whole-file-read-onpartread). New in 0.99.18. |
| `withSpan` | [`WithSpan`](./otel.md#askoptionswithspan-for-another-tracer) | none | Tracing: a function of yours that the library runs its work inside. It is called for the question, for each model request (with its retries) and for each tool call that runs, with what the span is of; it starts a span, calls `run`, and ends the span when `run` settles, so the spans your own instrumentation opens meanwhile are children of the right one. [`otelSpans(api)`](./otel.md) of `llm-large-files/otel` makes it from the OpenTelemetry API you pass in. It is given no text of a document, and changes no request. New in 0.99.18. |
| `signal` | `AbortSignal` | none | Stops the question: the request under way is aborted through the adapter, tool calls stop, and nothing is sent again. `askWithFiles` then throws the signal's reason, at once: the loop does not wait for an adapter, or a part reader, that does not look at the signal. A request left running that way may be billed by the provider, and is not counted in the usage. Since 0.10.0 the loop does not wait either for `files.prepare`, a tool call or `onToolResult` once it aborts, and it passes the signal on with the access of the question (`PrepareOptions.signal`, `ToolOptions.access.signal`), for a library that ends its own waits for the store with it. |

`inlineTables` and `numberInline` were removed in 0.99.9: a table sent whole always gets the tools
that count it, and files sent whole are always numbered
([tables sent whole](../guides/costs-and-limits.md#tables-sent-whole)). Any value but `"tools"` and
`true` is a `TypeError` before any request
([Upgrading to 0.99](../upgrading-0.99.md#the-way-back-to-09s-text)).

Guides: [conversations](../guides/conversations.md) (`messages`, `documentPlacement`),
[storage](../guides/storage.md) (`owner`), [web app](../guides/web-app.md) (`onText`,
`onActivity`, `onStep`, `signal`), [PDFs](../guides/pdfs.md) (`viewPages`),
[costs and limits](../guides/costs-and-limits.md) (`limits`, `budget`). Reference:
[events](./events.md) (`onEvent`, `runId`, `eventResults`).

### `AskLimits`

The limits of one question: `AskOptions.limits`. Every field is optional. A field that is NaN
(what `Number(process.env.X)` gives for a variable that is not set) throws a `RangeError`, and one
that is not a number a `TypeError`, before any request: since 0.7.1, as a budget field does. NaN
used to fail every comparison, so it turned off the ceilings and the cap on whole-file reads, or
every tool. `Infinity` sets no ceiling.

| Field | Type | Default | What it does |
|---|---|---|---|
| `toolTurns` | `number` | 12 | The most model turns of the chat for one question, counting the answer and a second try after an empty or broken reply. Tools run in all but the last: if the model is still calling tools then, the last turn must be answered in text. With an explorer, the explorer has up to `toolTurns - 1` turns and `model` the last. A request the provider refused as too large takes no turn of its own: what is sent again after it is the same turn, so `result.turns` can be a little higher. When the answer comes back without text, it is asked for once more, and that request can be one past `toolTurns`; it is not made once `requests` or the ceiling of input tokens is reached. Truncated to a whole number; below 1 counts as 1. With 1, no tool runs and the only request is the answer. |
| `callsPerTurn` | `number` | 8 | The most tool calls of one model turn that are run. Each call beyond it is answered with an error ("Not run: one turn runs at most 8 tool calls. Send this call again if you still need it."), and `steps` says how many were not run. Truncated to a whole number; below 1 counts as 1. |
| `wholeDocumentReads` | `number` | 1 ([`MAX_WHOLE_DOCUMENT_READS`](./tools.md#max_whole_document_reads)) | How many times each document may be read whole (`analyze_whole_document`) in one question. One read of a large file is up to `budget.maxMapChunks` part requests and a few more. 0 refuses every whole-file read but still lists the tool: to withhold it, set `wholeDocumentAnalysis: false`. |
| `inputTokens` | `number` | see below | A ceiling on the input tokens of the question, over all its requests, part reads included, as the adapters report them (`usage.inputTokens`, cached tokens included), and by the library's estimate for a request that reports no input (`usage.estimatedInputTokens`, since 0.10.0). Checked before each tool request, looking ahead (since 0.10.0): when what was spent, that request and the answer's request, as the loop estimates them now, would pass it, no further tool request is made and the next request is the answer. So the question spends at most about one request past it: the answer's, with the results of the last turn in it. A whole-file read that would pass it is refused, with the numbers, before it starts: priced with its line numbers, prompts and merges of notes since 0.10.0. `Infinity`: no ceiling, as before 0.10.0. |
| `requests` | `number` | none | The same ceiling on model requests, chat requests and part reads together, as `usage.requests` counts them. Once `requests - 1` are used, no further tool request is made: the last request is kept for the answer. The calls of the reply that used it still run, but a whole-file read that needs more requests than are left is refused, and the reads of one turn share what is left. |
| `wholeReadsPerQuestion` | `number` | 2 | How many whole-file reads one question may make over all its documents, next to `wholeDocumentReads` for each one. A read that sent requests counts, one that read no part among them; a read refused before it starts does not. A read past it is refused: "Not run: one question makes at most 2 whole-file reads, and this one has made them. Use search_document and read_document on app.log." Truncated to a whole number. `Infinity` keeps the rule of 0.9, one read of each document. New in 0.10.0. |
| `answerWithinMs` | `number` | none | A soft deadline, in milliseconds from the call. Its cut-off is the deadline less a reserve: a quarter of it, at least 5 s and at most half (4,000 cuts off at 2 s, 12,000 at 7 s). From the cut-off no tool turn starts (a `budget_reached` notice: "No more tools: the question is near its time limit, so the answer is written from what was found."), a whole-file read asked for is refused, and a read under way starts no part or merge: it answers from its notes (`notes_only`), and its parts not read are named "not read: no time left" (`parts_not_read`, `Evidence.skippedParts`), never as failed. A part waiting for a turn of `maxConcurrentModelRequests` at the cut-off gives up, and a part read starts no retry wait past it. The answer's request runs even past the deadline, its retries bounded by `signal` only: keep a `signal` as the hard cap. `Infinity`: none. New in 0.99.17. [Errors and reliability](../guides/errors-and-reliability.md#a-deadline-for-the-answer). |

**The default ceiling** (new in 0.10.0). A question that sets no `inputTokens` has one: the larger
of [`DEFAULT_INPUT_TOKENS`](#default_input_tokens) (1,000,000) and `toolTurns` times the estimate
of its first request, plus room for its whole-file reads. Since 0.99.17 it counts the question's
own work: its first request is taken without the history it sends again (the turns and stored
rounds before the question, as they are sent), and each chat request counts against it its input
less that history part, measured again after any shortening. So the ceiling no longer grows with
the chat, and a question in a long chat meets it where the same question asked first would; the
history's own cost is bounded by `history`, not by the ceiling. `usage` still counts every token. That room is as many reads as
`wholeReadsPerQuestion` and the documents that can be read whole allow (`wholeDocumentReads` of
each), each at the price of the dearest of them, and 0 when no document can be read whole. So a
read of a 1.77 MB log, about 1.5M tokens, still runs, and a question of 4 tool turns over a 3 MB log
does not come near the ceiling. Set `inputTokens: Infinity` for the behavior of 0.9.

A whole-file read is priced, in requests, at its parts, the merges of their notes and its answer,
as its token price counts them, plus the answer of the question (since 0.99.17; before, its parts
and 3). The merges are counted for notes as long as the output limit allows, so with
`limits.requests` set a read may be refused a few requests sooner than it would need.

`askGemini` also takes `maxToolTurns` and `maxToolCallsPerTurn`, the names these had before 0.5.0
(see [gemini](./gemini.md)). Guide: [costs and limits](../guides/costs-and-limits.md).

### `AskResult`

What `askWithFiles` returns, and what [`partialResultOf`](#partialresultoferror) gives for a
question that failed.

| Field | Type | What it holds |
|---|---|---|
| `text` | `string` | Everything the answering model wrote, as it was shown: a remark made before a tool call, then `"\n\n"` and the answer; with `remarks: "hide"`, the answer alone (since 0.99.17). With an explorer, only what `model` wrote. `""` when nothing was written. With `showCitations: false`, without its citations in parentheses, as it was shown (since 0.99.12). |
| `modelText` | `string` | What the model wrote, its citations kept: `text` with its citations, whatever `showCitations` says. Like `text`, it leaves out a remark under `remarks: "hide"` (since 0.99.17). Equal to `text` with `showCitations: true`, the default. Store it with the conversation and send it back as the assistant turn of a later question, and show `text`: the requests of that question are then the ones they would be with citations shown. Replayed over 16 recorded follow-ups with `showCitations: false`, history built from `modelText` sends the same requests in 16 of 16, and history built from `text` in 7 of 16. In the result of `run.finish`, in the `partial` of `run.error` and in what `partialResultOf` gives; never in what [`sseMessageOf`](./events.md#ssemessageofevent) sends to a browser, since it holds the citations that were hidden. Required: an `AskResult` you build by hand, such as a mock in a test, needs it. New in 0.99.13. |
| `answered` | `boolean` | True when the last reply had text that is not blank, and the provider did not refuse the prompt. False when the prompt was refused (`blockReason`), or the last reply had no text: it was cut off or filtered before any text, or the request for the answer came back without text, and so did its second try. A turn whose tool call could not be read is not the answer, even with a remark in it: the answer is asked for (since 0.10.0; before, the remark was the answer). With `filteredAnswer: "drop"`, false for a filtered answer. `text` may then be empty, or hold a remark made before a tool call, or the start of a reply that was refused: show your own message ([`answerInfoOf`](#answerinfo) says which). |
| `blockReason` | `string`, optional | Why the provider refused the prompt, in the adapter's words. Set only then. Nothing more is asked after a refusal. |
| `steps` | `string[]` | Each finished step, in order: a line for each tool call, run or refused ("Search app.log (exact) for “timeout” — 12 matching lines", or "… — already shown above"), one for the calls of a turn over `callsPerTurn`, and one when the loop shortened older results, asked again after an empty or broken reply, or planned the documents again. The second try of the answer says "The model's answer was empty: it was asked again" or "The model called a tool instead of answering: it was asked again for the answer". The lines `onStep` got. Each is one line of plain text: a line break, a tab or another control character in what the model sent becomes one space with the blanks around it; the invisible characters that file text loses are dropped (text-direction overrides and isolates, zero-width spaces, word joiners, soft hyphens, tag characters); `](` becomes `] (`, so that a markdown link or picture stays text. A query is cut at 80 characters and a task at 100, never in the middle of a character. Steps still quote the model's words, HTML tags and web addresses included: show them as plain text, never as markdown or HTML. |
| `evidence` | [`Evidence[]`](#evidence) | What the model was shown. First each file sent whole, in the order of its block: `{ tool: "inline", documentId, document, lines: [[1, lines]], whole: true }`, with no `callId` (new in 0.10.0), and right after it, for a file whose uploaded file was sent too, `{ tool: "original", documentId, document, pages: [[1, pages]] }`, with no `lines` and no `whole` (new in 0.99.9). Then what each tool call showed: the document, and the lines or pages, in call order. A call that failed, was not run, or was answered with a pointer to an earlier result adds none. Each of those has the `callId` of its call's events (new in 0.7.0). |
| `toolTurns` | [`ToolTurn[]`](#toolturn) | The tool rounds of this question, as plain JSON, as the model last had them. Pass them back in `messages`, between this question and its answer, and a later question sees what was found here. Each result of a call made in this question has `tool_turns_left`, except a stand-in (`dropped: true`, see [`stubResult`](#stubresultcall-result-hadfiles)): a result shortened to make room, a pointer whose result was shortened, and the result of a call that showed pages. The pages are not kept: their stand-in says which pages were shown. A call's `problem` is left out. With `storeRounds: "compact"` (0.10.2), each large result is its stand-in ([`compactToolTurns`](#compacttoolturnsturns)). |
| `plan` | [`DocumentPlan`](./library.md#documentplan) | Which documents went in whole (`inline`) and which were reached through tools (`searchable`). |
| `missing` | `string[]`, optional | The documents of `documentIds` that were missing, and that the question was answered without (`onMissingDocuments` `"drop"`). Absent when none was. New in 0.9.0. |
| `budget` | [`Budget`](./library.md#budget) | The budget the question ran with: the library's (with `options.budget`), fitted to the models. |
| `turns` | `number` | Chat requests of the question, the explorer's among them; whole-file part reads are not counted. A request counts when it is sent, so one that failed counts too. One sent again after a failure counts once; one sent again smaller after an overflow counts again. |
| `finishReason` | `string`, optional | The provider's own word for why the last reply that gave one ended (`"STOP"`, `"length"`, `"end_turn"`). |
| `usage` | [`UsageTotals`](#usagetotals) | Tokens and requests of the whole question, whole-file part reads included, in all and for each model by its `id`. The input of requests that reported none is in `estimatedInputTokens`. |
| `lastUsage` | `Record<string, unknown>`, optional | The provider's own usage object of the last chat reply that had one, as it came. |
| `finish` | `"complete" \| "cut" \| "filtered" \| "malformed_call" \| "other"`, optional | How the reply whose text is the answer ended (`ModelReply.finish`), or the last reply of the chat when none answered. Absent when the adapter does not say. `"filtered"` and `"cut"` come with an `answer_filtered` or `answer_cut` notice. New in 0.10.0. |
| `citations` | [`CitationCheck`](#citationcheck), optional | The line citations of `text`, checked against the evidence of the question: a document sent whole, or read whole for an answer, counts as shown, every line it has; a read of items, the lines of its items. Set when the question had documents. With `showCitations: false`, read from the answer as the model wrote it, before its citations were taken out. New in 0.10.0. |
| `questionId` | `string`, optional | `AskOptions.questionId`, when the question had one. Also in the result of `run.finish`, in the `partial` of `run.error`, and in what `partialResultOf` gives. New in 0.99.9. |
| `anchors` | [`CitationAnchor[]`](#citationanchor), optional | Where each chip goes in `text`, in order: one for each citation mark `citationMarkers` `"remove"` or `"token"` took out. Empty with `sources: "off"`, absent with `"keep"`. In `run.finish`, in the `partial` of `run.error` for `onEvent`, and in what `sseMessageOf` sends for `run.finish` (not for `run.error`). New in 0.99.14. |
| `sources` | [`CitedSource[]`](#citedsource), optional | What the chips open, one per distinct citation (a file and its lines), in the order first cited: the file, where the lines are in it ([`SourceLocator`](#sourcelocator)), its `version`, and a `quote` cut from what the model was sent. Empty with `sources: "off"`, absent with `"keep"`. In events without quotes unless `eventResults` is true; never with quotes in what `sseMessageOf` sends. New in 0.99.14. |
| `remarks` | `Array<{ requestId: string; text: string }>`, optional | The remarks of the answer (see `AskOptions.remarks`): the request each was written in, and its text as it was shown, without the `"\n\n"` before it. Present when there is one, and always when `remarks` was given. In `run.finish` and in what `sseMessageOf` sends: model text the page was already sent in `text` events. New in 0.99.17. |
| `refusedReads` | [`RefusedRead`](#refusedread)`[]`, optional | The tool calls that showed the model less than they asked for, or nothing, in call order: refused, replaced by your `onToolResult` (`"redacted"`), failed, or not run. Each names the tool, the document, the call and the time: no text of a document. Absent when there is none. In `run.finish` and `run.error` for `onEvent`; `sseMessageOf` does not send it to a browser. With `evidence`, it is what an [audit record](#auditrecordofresult) holds. New in 0.99.18. |
| `usedDocumentIds` | `string[]`, optional (always set by `askWithFiles`) | The documents the answer used: those of `evidence` (files sent whole included) and of `sources`, in that order. Store it with the answer and pass it back as the assistant turn's [`usedDocumentIds`](#chatturn): when one of them is removed, the answer is not sent again (decision 3). IDs only, in `run.finish` and SSE. New in 0.99.17. |
| `lineTalk` | [`LineTalk`](#linetalk), optional | What talk of lines is left in `text` once the citations were taken out: counts and hashes, for your logs. With `"remove"` or `"token"`. In `run.finish` and the `partial` of `run.error` for `onEvent`; never in what `sseMessageOf` sends. New in 0.99.14. |

Guides: [conversations](../guides/conversations.md) (`toolTurns`),
[costs and limits](../guides/costs-and-limits.md) (`usage`),
[errors and reliability](../guides/errors-and-reliability.md) (`answered`, `blockReason`).

### partialResultOf(error)

```ts
declare function partialResultOf(error: unknown): AskResult | undefined;
```

New in 0.6.0, from `llm-large-files` and `llm-large-files/gemini`.

What a question that failed had done before it failed. `askWithFiles` throws the error as it came;
this gives, for that error object, an [`AskResult`](#askresult) with `answered: false` and the
`steps`, `evidence`, `toolTurns`, `usage`, `turns`, `plan` and `budget` of the question until
then. Keep its `toolTurns` with the conversation and count its `usage`: those requests were paid
for. `usage` is a copy taken when the question failed: a request still running then (an adapter
or a part reader that did not stop at the signal) may be billed by the provider, and is not
counted. It returns `undefined` for an error that did not come from a question under way (a missing
document, a budget that cannot work, a store that could not be read while planning) and for a
value that is not an object. The sample under [`askWithFiles`](#askwithfilesoptions) uses it.

One error object can be thrown by several questions: the reason of a signal they share, such as
one controller for a batch, or a server's shutdown signal that each question joins with
`AbortSignal.any` (it passes the reason on as it is). Since 0.7.1, `partialResultOf` then returns
`undefined` for it, rather than the result of whichever question failed last, which held another
user's tool rounds and usage. Each question's `run.error` event still carries its own `partial`.
To get the result from `partialResultOf`, give each question a signal whose reason is its own:
`const own = new AbortController(); shared.addEventListener("abort", () => own.abort(new DOMException("Stopped.", "AbortError")), { once: true });`.

The `run.error` event carries the same result as `partial`, as an `EventResult`: without
`toolTurns`, and with a plan that names the documents only (both hold text of the documents),
unless `eventResults` is set; and
`sseMessageOf` sends only its `steps`, `evidence` and `usage`. Keep the tool rounds from
`partialResultOf(error)` on the server: with `askStream`, `error` is what `stream.result` rejects
with.

Guide: [errors and reliability](../guides/errors-and-reliability.md).

### `DocumentsNotFoundError`

```ts
declare class DocumentsNotFoundError extends Error {
  constructor(ids: string[]);
  readonly ids: string[];
  readonly code: "documents_missing"; // new in 0.9.0
  readonly status: 404; // new in 0.9.0
  static is(value: unknown): value is DocumentsNotFoundError; // new in 0.9.0
}
```

Thrown by `askWithFiles` (and `askGemini`) before any model request, when documents of
`documentIds` were never stored, have expired or been deleted, or belong to another owner or scope. `ids`
lists them. `name` is `"DocumentsNotFoundError"`. The message names the IDs, not the files: "A
document is no longer available: ‹id›. Upload it again.", or for several "3 documents are no longer
available: ‹id›, ‹id›, ‹id›. Upload them again." New in 0.9.0: `code` is `"documents_missing"`,
`status` is 404, and `DocumentsNotFoundError.is(error)` tells one apart also when another copy of
the package made it (see [errors](./errors-and-retries.md#telling-errors-apart-across-copies-of-the-package)).

Since 0.9.0 `onMissingDocuments` can answer without them, or bring them back, instead.

Guide: [errors and reliability](../guides/errors-and-reliability.md).

### Missing documents

New in 0.9.0. `AskOptions.onMissingDocuments` says what a question does with documents of
`documentIds` that are missing. A document that expired (`ttlMs`), was deleted, was never stored,
or belongs to another owner or scope is missing: the four look the same, so another user's ID tells
nothing. It is settled before any model request.

- **`"throw"`** (the default): the question throws [`DocumentsNotFoundError`](#documentsnotfounderror),
  as before.
- **`"drop"`**: the question is answered without them.
  - The system instruction gets one line at its end: "1 of the attached files is no longer
    available; say so if the question needs it." (or "3 of the attached files are no longer
    available; say so if the question needs them."). Only in this question.
  - `AskResult.missing` lists their IDs, and a `"documents_missing"` notice names them
    (`documentIds`), before the `plan` event.
  - With no document left, the question is a plain chat: no tool guide, no tools. The model may
    then answer from what it knows, without saying the files are gone. To refuse instead, give a
    function that throws when none is left:
    `(missing) => (missing.length === new Set(documentIds).size ? "throw" : "drop")`, with the
    question's own `documentIds`.
- **A function** gets the missing IDs and a [`MissingDocumentsContext`](#missingdocumentscontext),
  and returns a [`MissingDocumentsAction`](#missingdocumentsaction), or a promise of one.
  - `"throw"` or `"drop"`, as above.
  - `{ retry: true }`: you ingested them again under the same IDs (`IngestInput.id`). The documents
    are planned again, once.
  - `{ replace: { [oldId]: newId } }`: you ingested them under new IDs. The documents are planned
    again, once, with each new ID in the place of its old one.
  - After a retry or a replace, an ID still missing fails the question with
    `DocumentsNotFoundError`. When you cannot bring them all back, return `"drop"`: those you
    ingested again are used from the next question.
  - What it throws fails the question, as it came. When `signal` aborts while it runs, the
    question ends at once with the signal's reason, whether the function looks at the signal or not.

A question planned again for a smaller window (after the provider refused its first request) keeps
what was settled: the function is not asked again about the same documents.

To keep a chat's files from expiring while the chat still uses them, pass `touchOnUse: true`
(new in 0.99.13): each question then touches the documents it plans once less than half of their
time to live is left. With the default 72 hours, a file used at 47 hours is still there at 73
hours; without the option it is gone, and the next question finds it missing.

```ts
import { askWithFiles, IngestError, type AskResult, type LargeFiles, type MissingDocumentsAction, type ModelAdapter } from "llm-large-files";

declare const files: LargeFiles;
declare const model: ModelAdapter;
// The uploads you keep, by their ID, which is also the document's ID.
declare const uploads: { find(userId: string, id: string): Promise<{ name: string; bytes: Uint8Array } | undefined> };

export async function ask(userId: string, chatId: string, documentIds: string[], question: string): Promise<AskResult> {
  return askWithFiles({
    files,
    model,
    owner: userId,
    scope: [userId, chatId],
    documentIds,
    messages: [{ role: "user", text: question }],
    // Ingest again what was kept; answer without the files that are gone for good.
    onMissingDocuments: async (missing, { owner, scope }): Promise<MissingDocumentsAction> => {
      let back = 0;
      for (const id of missing) {
        const upload = await uploads.find(userId, id);
        if (!upload) continue;
        try {
          await files.ingest({ name: upload.name, bytes: upload.bytes, id, owner, scope });
        } catch (error) {
          // Another question of the chat ingested it meanwhile.
          if (!(IngestError.is(error) && error.code === "exists")) throw error;
        }
        back++;
      }
      return back === missing.length ? { retry: true } : "drop";
    },
  });
}
```

- Two questions of one chat can find the same document missing at once: a second tab, or a
  question sent again. The second ingest gets an [`IngestError`](./library.md#ingesterror) of code
  `"exists"`, and the ID counts as back. If the first has not stored it yet, that question fails
  with `DocumentsNotFoundError`, and can be asked again.

### `MissingDocumentsAction`

```ts
type MissingDocumentsAction = "throw" | "drop" | { retry: true } | { replace: Record<string, string> };
```

New in 0.9.0. What a function of `onMissingDocuments` returns: see
[missing documents](#missing-documents). Anything else is a `TypeError`: "onMissingDocuments returned
…: it must return "throw", "drop", { retry: true } or { replace: { [oldId]: newId } }." The map of
a replace is a plain object (made as `{}`, or with `Object.create(null)`), not a `Map` or an
instance of a class, and its new IDs are strings that are not empty. An action with a key of
another name, such as `{ retry: true, why: "…" }`, is a `TypeError` too.

### `MissingDocumentsContext`

```ts
type MissingDocumentsContext = { owner?: string; scope?: DocumentScope; signal?: AbortSignal };
```

New in 0.9.0. What a function of `onMissingDocuments` is told besides the IDs: the `owner`, `scope`
and `signal` of the question, when it has them. Ingest again with the same owner and scope, or the
documents are still missing for the question.

### `DEFAULT_INPUT_TOKENS`

```ts
declare const DEFAULT_INPUT_TOKENS: 1_000_000;
```

The least ceiling on the input tokens of a question that sets no `limits.inputTokens`. Its ceiling
is the larger of this and `toolTurns` times the estimate of its first request, with room for its
whole-file reads added (see [the default ceiling](#asklimits)). New in 0.10.0.

### `ToolResultContext` and `ToolResultVerdict`

```ts
type ToolResultContext = { call: ToolCall; result: ToolResult; files?: ToolFile[]; documentId?: string; owner?: string; scope?: DocumentScope; signal: AbortSignal; card?: true };
type ToolResultVerdict = { result: ToolResult; keepFiles?: boolean } | { reject: string };
```

What `AskOptions.onToolResult` is given, and what it returns. New in 0.10.0.

The hook is called once for each tool call that ran, as soon as its result is in, with the result
as the tool returned it. The hooks of one turn may run at the same time: an async check of 200 ms
adds about 200 ms to a turn of eight calls, not 1.6 s. Their verdicts are applied in call order, and
what they let through is then fitted to the room in the request, as the tool's own result would be:
a replacement larger than the room is cut, and keeps `redacted: true`. Nothing else sees a result
before its hook: the model, `evidence`, `steps`, `toolTurns`, `onStep` and the `tool.end` event all
get what the hook let through. A call refused by the loop (no room, a limit, an unknown tool,
arguments that did not arrive whole), answered with a pointer to an earlier result, or over
`callsPerTurn`, is not passed to it: the model gets no file text from those. The same call made
twice in one turn is passed once: the second gets the first one's verdict (the same replacement, or
the same error), and a pointer only when the hook kept the result. The question waits for an async
hook, and stops waiting when its signal aborts. A hook that fails ends the question at once, without
waiting for the hooks of the other calls.

| Field | Type | What it holds |
|---|---|---|
| `call` | [`ToolCall`](#toolcall) | The tool call, as the model made it. |
| `result` | [`ToolResult`](./tools.md#toolresult) | What the tool returned, before it is fitted to the room in the request. An error result (`{ error }`) is passed too. |
| `files` | `ToolFile[]`, optional | The files the call hands the model next to its result: the pages of `view_pages`, as one PDF or an image of each page (`name`, `mimeType`, `bytes`). Present when there is at least one. New in 0.99.10. |
| `documentId` | `string`, optional | The document the call names (`args.document_id`), when it names one. |
| `owner` | `string`, optional | The question's `owner`. |
| `scope` | [`DocumentScope`](./library.md#documentscope), optional | The question's `scope`. |
| `signal` | `AbortSignal` | Aborts when the question is stopped or fails: pass it to a call of your own, such as a DLP service. |
| `card` | `true`, optional | Present on the card of a searched file, which goes through `onToolResult` ([`CardContext`](#cardcontext)); absent on a tool call's result. `if (context.card) return undefined;` sends cards as they are. New in 0.99.17. |

| Verdict | What the model is sent | `tool.end` outcome |
|---|---|---|
| `{ result }` | That result in place of the tool's, with `redacted: true` added, fitted to the room in the request. A later call is never answered with a pointer to it ("already shown above"): it runs again, through the hook. The same call made again in the same turn gets the same replacement. Since 0.99.10 the call's `files` (the pages of `view_pages`) are not sent with it, and no evidence of those pages is kept: before, the pages of the replaced result still went to the model. | `"redacted"` |
| `{ result, keepFiles: true }` | The same, with the call's `files`. `keepFiles` must be a boolean when it is there: anything else ends the question with a `TypeError`. New in 0.99.10. | `"redacted"` |
| `{ reject: "why" }` | `{ error: "why" }`, without the call's `files`. No evidence. | `"refused"` |
| `undefined` | The tool's result. | as without the hook |

A verdict with a `result` key is a result, whatever else it holds: `{ result: { reject: "x" } }`
sends `{ reject: "x", redacted: true }`. A thrown error, a rejected promise, or a value of another
shape (`{ reject: 42 }`, `{ result: "text" }`, a result itself) ends the question with that error or
a `TypeError`: the hook is there to keep something from the model, and a mistake in it does not let
the result through.

```ts
import { askWithFiles, type AskOptions, type AskResult, type ToolResult } from "llm-large-files";

const CARD = /(?<!\d)\d{4}[ -]?\d{4}[ -]?\d{4}[ -]?\d{4}(?!\d)/g;
/** Every string of a result with the card numbers in it masked; numbers and keys as they are. */
const masked = (value: unknown): unknown =>
  typeof value === "string" ? value.replace(CARD, "[card]")
  : Array.isArray(value) ? value.map(masked)
  : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, field]) => [key, masked(field)]))
  : value;

// options are those of askWithFiles.
export function askMasked(options: AskOptions): Promise<AskResult> {
  return askWithFiles({
    ...options,
    onToolResult: ({ result }) => {
      const clean = masked(result) as ToolResult;
      return JSON.stringify(clean) === JSON.stringify(result) ? undefined : { result: clean };
    },
  });
}
```

### `CardContext`

```ts
type CardContext = ToolResultContext & { card: true };
```

What a hook is given for a card: `onToolResult` of `askWithFiles`, which `files.prepare` takes as
`PrepareOptions.onCard`. It returns a [`ToolResultVerdict`](#toolresultcontext-and-toolresultverdict)
or undefined, as for a tool result. New in 0.99.17.

The card of a searched file is passed once per question, before the model gets it, shaped like a
`get_document_overview` result: `result` is `{ document, format, first_lines, outline,
log_profile?, table_profile? }`, `call` is `{ id: "card", name: "get_document_overview", args: {
document_id } }`, and `card` is `true`. `first_lines` holds the card's first lines as `"N| text"`;
a workbook's are its rows as `"Row R: | … |"`, with no "N|", after its `## Sheet` heading and
`Columns:` line. `table_profile` holds cell values (the commonest values of
a table's columns): a hook that masks by field name must add it.

| Verdict | The card the model is sent |
|---|---|
| `undefined` | The card as it is. |
| `{ result }` | The card written from the fields returned: head lines, outline lines, profiles. No more lines or values than the card had, each string cut to the cap a value of the file has at that place (a first line 300 characters, a log's problem 180, a table's name 64, a column's name and a value 32; an outline line, a log level and a timestamp 300), so a mask longer than the value it hides is kept whole. A changed card marks its document redacted for the answer's sources. |
| `{ reject: "why" }` | The frame, `document_id`, sizes, how to read the file and the metadata lines, and "The first lines, outline and profiles of this file are not shown: why". |

What the hook throws, or a value of another shape, ends the question. No event, step or evidence
is made for a card. See [Cards](../security.md#cards).

```ts
import { askWithFiles, type AskOptions, type AskResult } from "llm-large-files";

// options are those of askWithFiles, with your onToolResult. Cards are sent as they are; tool
// results go through the hook.
export function askWithCardsAsTheyAre(options: AskOptions): Promise<AskResult> {
  const hook = options.onToolResult;
  return askWithFiles({ ...options, ...(hook ? { onToolResult: (context) => (context.card ? undefined : hook(context)) } : {}) });
}
```

### `CitationCheck`

```ts
type CitationCheck = { checked: number; supported: number; unchecked: number; unsupported: Array<{ document: string; line: number }>; cited?: LineCitation[] };
type LineCitation = { document?: string; documentId?: string; from: number; to: number; form: "line" | "row"; status: "supported" | "unsupported" | "unchecked" };

declare function checkCitations(text: string, evidence: Evidence[], names: Record<string, string>, formats?: Record<string, DocumentFormat>): CitationCheck;
```

The citations of an answer, checked against what the tools showed (`AskResult.citations`).
New in 0.10.0.

#### The citation mark

Since 0.99.17 the model is asked to cite with a mark that is no prose, and the library reads that
form and no other. Before, it was asked for "(app.log L1203)", and the library read the many ways
a model wrote that into a sentence.

| Mark | What it names |
|---|---|
| `[[app.log:L1203]]` | Line 1203 of app.log. |
| `[[app.log:L12-L15]]`, `[[app.log:L4, L9]]` | A range of lines; a list. |
| `[[sales.xlsx:Sales:Row 8]]`, `[[sales.xlsx:Sales:Row 4, Row 5]]` | Rows of a sheet of a workbook. |
| `[[L12]]` | A line, with no file. |

- **The file** is a document of the question, by its name or by its document ID: models write
  both. Case is not told apart. A mark is read from its end, so a `:` in a file's name is part of
  the name.
- **No file.** With one document in the question, a mark may name none. With several, a mark with
  no file is of the file of the mark before it in the same answer. With none before it, it goes
  with no file: its chip is `"unresolved"`, and `checkCitations` counts it unchecked.
- **A sheet** is named by its name, by its number as the workbook's text heads it ("Sheet 2"), or
  by both as that heading has them, `[[sales.xlsx:Sheet 1: Sales:Row 8]]`, when the name is that
  sheet's.
- **A list written three other ways** is read as the list: the file again before each place,
  `[[policy-1:L17, policy-1:L28]]`; each place in brackets of its own,
  `[[app.log:L6], [L19], [L21]]`; and lines with the "L" before the first number only,
  `[[app.log:L28,81,153]]`. So a line number is written with no comma: `[[app.log:L1,200]]` is
  lines 1 and 200.
- **One square bracket on each side** (since 0.99.19), `[app.log:L1203]` or
  `[sales.xlsx:Sales:Row 8]`, is read as the mark it is when it names its file. Gemini 3.5
  Flash-Lite writes a citation so in some answers about a small file sent whole (the count is
  below). A place with no file in one bracket, `[L12]`, is no mark, and neither is the label of a
  Markdown link, `[app.log:L3](https://…)`.
- **A range written as two marks** (since 0.99.19), `[[app.log:L1172]]–[[app.log:L1186]]`, is one
  mark of lines 1172 to 1186, as `[[app.log:L1172-L1186]]` is: one chip, and no dash left in the
  text. Each of the two names one line or one row of the same file (and the same sheet), the
  second is after the first, and only a dash (`-`, `–` or `—`) stands between them, with at most
  one space on either side. Gemini 4 Hydrogen writes a range so in follow-up answers (the probe is
  below). Two marks joined by anything else, or of two files, stay two marks.
- **A whole mark alone in an inline code span** (since 0.99.19), `` `[[app.log:L1187]]` ``, is the
  mark, and its backticks go with it. Gemini 4 Hydrogen wrote every mark of one answer so, about
  a file with a Hebrew name, and five marks of the recorded evals are written so. A code span that
  holds anything beside the mark stays code, and so does a fenced block.
- **The document ID alone** (since 0.99.19), `[[doc_1ba7eba7f5d94ccba97826c8f1bce767]]`, is a mark
  of the file with no place in it, when the ID is that of a document of the question. Its chip
  opens the file: its source has `whole: true`, `from` and `to` 0 and the locator
  `{ kind: "document" }`, and `checkCitations` has no line to check for it. With `"keep"` it is
  shown as the file's name, "(app.log)". Gemini 3.5 Flash-Lite wrote it so about a file with a
  Hebrew name. A file's name alone, `[[app.log]]`, is no mark.
- The marks that set the direction of text (RLM, LRM and the like) inside a mark are not read.

Anything that is not a whole mark stays as the model wrote it. Nothing guesses:

| Stays as written | Example |
|---|---|
| A file that is not a document of the question | `[[other.txt:L3]]` |
| Other words in the brackets | `[[see app.log:L3]]` |
| A mark inside code that holds more than the mark | `` `see [[app.log:L3]]` ``, a fenced block |
| A line or a row told in a sentence, or in parentheses | `line 12 of the contract says`, `(app.log L12)`, `(שורה 83)` |
| One square bracket around a place with no file, or around more than a mark | `[L12]`, `[Sales:Row 8]`, `[app.log:L8, Page 2 image]` |
| The label of a Markdown link | `[app.log:L3](https://example.com)` |
| Line numbers with no "L" | `[[app.log:141]]`, `[[app.log:7-158]]` |
| A sheet with no row, or a file's name alone | `[[sales.xlsx:Sales]]`, `[[app.log]]` |
| A range written with a word | `[[sales.xlsx:Sales:Row 5 עד Row 50]]` |
| A tool's field in the brackets | `[[log-1:L7-L53, total_matching_lines: 28]]` |

In a live pilot on 2026-12-01 (Gemini 3.5 Flash-Lite and 3.8 Flash, 126 runs of 19 cases), 1,658
citations were written under this instruction: 1,647 are marks by the rules above, 8 were a line
or a row in words in parentheses, and the last three rows of the table were written once each.
The 118 recordings of the evals, made with it on 2026-12-02, hold 827 double brackets in their 158
answers: 820 are marks, 16 of them by two rules these recordings added (the "L" before the first
number only, and the sheet's heading); 5 are a mark alone in a code span, read as marks since
0.99.19, and 2 are line numbers with no "L".

None of those answers has a mark in one square bracket. A live count on 2026-12-06 found it in
another kind of question: a small file sent whole with no tool, where the citation line is the
only instruction. Of 150 answers of Gemini 3.5 Flash-Lite to such questions, 24 cite with one
bracket: 16 of 80 about a note of 3 lines asked with a new document ID each time (8 of 40 on
Vertex AI, 8 of 40 on the Gemini API), 8 of 10 about a PDF of 2 pages, and none of 40 asked with
one document ID or of 20 whose question says "Cite the lines". Gemini 3.8 Flash wrote two brackets
in all 10 of its answers, and Flash-Lite wrote no citation in one bracket in 28 answers of 11 of
the eval cases asked again that day. The rule above reads the 31 such citations of that count; 2
more had words after the place, and stay as written. In the same count, a question that itself asks for line numbers
("Give the line numbers you used") was answered with the lines in words and no mark in 6 of 8
answers: prose, which stays as written.

A live probe on the same day asked about a log of 2,000 lines on the tool path, as a chat does: a
first question, follow-ups with three kinds of history, a Hebrew file name. It has 15 answers of
Gemini 4 Hydrogen (5 at each of the thinking levels low, medium and high) and 15 of Gemini 3.5
Flash-Lite, one or two for each condition, so it shows which shapes exist and not how often. Its
shapes that the rules above read since 0.99.19:

- **A range as two marks joined by a dash:** 7 of the 9 follow-up answers of Hydrogen, at every
  thinking level, 9 times in all. No answer of Flash-Lite has it.
- **A mark alone in an inline code span:** the 3 marks of the answer of Hydrogen at medium
  thinking about the file with a Hebrew name; its answers at low and high thinking have plain
  marks.
- **The document ID alone in double brackets:** 1 of the 2 answers of Flash-Lite about the file
  with a Hebrew name.

Two things the user's own chat showed are in no answer of the probe, and have no rule: a mark
whose ID is that of no document of the question, and a place written before a mark,
`(L222 -[[app.log:L2519]])`. Lines told in words, "lines L1172 to L1186", came in 1 of 4
follow-up answers of Flash-Lite and stay as written.

#### `checkCitations`

`checkCitations(text, evidence, names, formats?)` finds the marks of `text` and checks each
against `evidence`. `names` gives each document ID's file name; a document missing from it takes the
`document` of its evidence. `formats` gives each one's format, to tell a workbook's rows. `text` is
what the model wrote (`AskResult.modelText`): the text shown to a user has no marks.

A list in one mark is one citation per place. A citation is supported when every line it names was
shown, by the lines of an evidence entry of that document. An entry with `whole: true` (a file read
whole, or sent whole) and no `lines` shows every line; one with `lines` (`[[1, 120]]`) shows those,
so a line past the end of the file is not supported. Two documents of one name support it by
either. A row of a workbook (XLSX) is unchecked: it is a row of a sheet, not a line. `askWithFiles`
counts each document sent whole, and each document read whole for an answer
(`analyze_whole_document`), as shown from its first line to its last (`DocumentMeta.lines`): its
`evidence` is not changed for that. A read with `output: "items"` shows the lines of its items only
(its evidence has them as `lines`), so a citation of another line of that file is not supported.

| Field | Type | What it holds |
|---|---|---|
| `checked` | `number` | Citations matched to a file and a line. |
| `supported` | `number` | Of those, the ones inside what the tools showed. A file sent whole counts as shown. |
| `unchecked` | `number` | Citations read but not checked: a mark with no file to go with, or the row of a workbook. |
| `unsupported` | `Array<{ document: string; line: number }>` | The citations of lines the tools did not show. |
| `cited` | `LineCitation[]`, optional | Every citation read, in the order of the answer, the unchecked ones too. `checkCitations` always gives it; it is optional so that a `CitationCheck` made by hand still compiles. New in 0.99.12. |

A `LineCitation` (new in 0.99.12):

| Field | Type | What it holds |
|---|---|---|
| `document` | `string`, optional | The name of the file it is of. None when its mark names no file and the question has several. |
| `documentId` | `string`, optional | The ID of that file. Of two files of one name, the one that shows the lines, else the first. |
| `from`, `to` | `number` | The first and last line, or row, it names: `L12-L14` is 12 and 14, `L12` is 12 and 12. |
| `form` | `"line" \| "row"` | `"line"` for `L12`; `"row"` for `Row 12`. |
| `status` | `"supported" \| "unsupported" \| "unchecked"` | Whether the tools showed every line it names (a file sent whole shows all of its lines), did not, or it could not be checked: no file to go with, or a row of a workbook. |

#### Citations the user does not see

`citationMarkers` decides (`showCitations: false` is `"remove"`):

| `citationMarkers` | `x [[contract-1:L2]].` is shown as | |
|---|---|---|
| `"keep"` (the default) | `x (contract.txt L2).` | Each mark in brackets with its file's name, also when the model wrote the document ID: what answers held until 0.99.17. Rows read `(sales.xlsx, Sales, Row 8)`; a mark with no file, `(L2)`. |
| `"remove"` | `x.` | The mark goes, with the spaces before it. A lone `,`, `;` or `،` between two marks goes with them: `x [[a.txt:L1]], [[a.txt:L2]].` is shown as `x.` |
| `"token"` | `x⟦1⟧.` | Its chip's token in its place. |

**Parentheses that hold marks and nothing else go**, whatever `citationMarkers` is, so that no
`()` is left and no mark is shown in two pairs: `x ([[a.txt:L1]]).` is shown as `x (a.txt L1).`,
`x.` or `x⟦1⟧.`, and `x ([[a.txt:L1]], [[a.txt:L2]]).` as `x.` with `"remove"`. Parentheses that
hold other words too are the sentence's, and stay: `x (see [[a.txt:L1]]).` is shown as `x (see).`
New on the recordings of 2026-12-02, where one model wrote marks so 5 times.

Text from a `[[` is held back until its `]]`, the end of its line or 300 characters, and marks in
parentheses of their own until the parentheses close (300 characters at most), so that a
mark never shows for a moment. With `"remove"` and `"token"`, `result.sources` says where each mark
points to in the file, as a person finds it there, for a list of sources beside the answer
([Sources and chips](#sources-and-chips)), and `result.citations.cited` lists the citations for
checking them:

```ts
import { askWithFiles, describeLocator } from "llm-large-files";

// files, model, documentIds and messages as in any question.
const result = await askWithFiles({ files, model, documentIds, messages, citationMarkers: "remove" });
// "Payment is due in 30 days [[contract.docx:L188-L200]]." was shown as "Payment is due in 30 days."
const sources = (result.sources ?? []).map((source) => [source.name ?? "a file", ...source.locators.map((locator) => describeLocator(locator, "en"))].filter(Boolean).join(", "));
// ["contract.docx, clause 12.1"]: the place, never the library's line numbers.
```

Keep `result.modelText` for the history (since 0.99.13): it has the marks the user did not see.
Sent back as the assistant turn, it keeps the form the model is asked for in front of it:

```ts
import { askWithFiles, type ChatMessage } from "llm-large-files";

// files, model and documentIds as in any question.
declare const earlier: ChatMessage[]; // the chat so far, its answers stored as modelText
const question = "And the penalty for paying late?";
const answer = await askWithFiles({ files, model, documentIds, messages: [...earlier, { role: "user", text: question }], showCitations: false });
// Show answer.text; keep answer.modelText as the model's turn of the history.
const next: ChatMessage[] = [
  ...earlier,
  { role: "user", text: question },
  ...answer.toolTurns,
  ...(answer.answered ? [{ role: "assistant" as const, text: answer.modelText }] : []), // never an answer that is not one
];
```

**Nothing but the mark, and parentheses of its own, is taken out, and no mark is put into words.** Until 0.99.17 a citation
that a sentence leaned on ("see (L4)") was put into words where it stood. A mark is not part of a
sentence, so that is gone, and with `"remove"` three things are left as they come:

| Left as it comes | Example, shown with `"remove"` | In the pilot's 1,675 marks |
|---|---|---|
| A mark used as the place itself in a sentence | `from line [[app.log:L17280]] to line [[app.log:L25680]]` is shown as `from line to line` | 15, in answers about a log |
| A mark after "e.g." in brackets | `(22 rows, e.g., [[sales.xlsx:Sales:Row 53]])` is shown as `(22 rows, e.g.,)` | 10 |
| A table cell or a list item that holds a mark alone | `\| 295 \| [[sales.xlsx:Sales:Row 3]] \|` is shown as `\| 295 \| \|` | 49 |

With `"token"` each of them shows its chip's token there, so a page with chips loses nothing.
Every other mark of the pilot stood after the words it supports, at the end of a sentence, a line,
a cell or a clause.

**An answer made only of citations** (new in 0.99.13). When what a request shows has nothing left
but spaces and punctuation once its marks are taken out (no letter, digit or symbol), the lines
it cited are shown in words after it, without the file names: "line 8", "lines 2 and 3",
"lines 4–6", "row 12" when every citation is a row; "שורה 8", "שורות 3 ו-8" in Hebrew. In Hebrew
"שורה" is also a row, so a line citation of a workbook, whose line 7 may be its Row 400, reads
"שורה 7 בטקסט" (line 7 of the text). Hebrew words
are used when the answer or the question has Hebrew letters, English when either has words in
Latin letters, and otherwise by the names of the files. A `citations_only` notice (display
`"none"`) says so, once a question. The words reach `onText`, the `text` events and `result.text`;
`modelText`, `citations` and `answered` (still true) do not change.

**Removed in 0.99.17:** `hideCitations`, `CitationHider` and their types (`CitationHiderOptions`,
`HiderEntry`, `HiderPlace`, `HiderNumber`), and `attributedCitations` with `AttributedCitation`.
They read citations written in prose, which answers no longer hold. A loop of your own that shows
answers without their citations sets `citationMarkers` on `askWithFiles`; one that does not go
through `askWithFiles` takes each `[[…]]` that names a file it sent out of its text.

### Sources and chips

New in 0.99.14. With `citationMarkers: "remove"` (or `"token"`), every citation mark the model
writes leaves a chip: the place in `result.text` where it goes, and the source
it opens, with where the cited lines are in the original file as a person finds them there: a
workbook's sheet and Excel row, a CSV row as a spreadsheet shows it, a PDF page, a slide, a clause
and its headings, or a log line. The sources come from the marks the model writes: nothing more
is asked of it.

```ts
import { askWithFiles, describeLocator, type AskOptions } from "llm-large-files";

declare const options: AskOptions;
const result = await askWithFiles({ ...options, citationMarkers: "remove" });
for (const anchor of result.anchors ?? []) {
  const source = result.sources!.find((one) => one.key === anchor.sources[0])!;
  // "after 'heron' → notes.md, # Notes · line 3" style labels, in Hebrew or English.
  console.log(anchor.at, anchor.label, source.name, source.locators.map((locator) => describeLocator(locator, "en")).join(" + "));
}
```

- **A locator says only what is certain.** When the row, page or clause is not certain, it is
  coarser: the sheet for a total computed over the sheet; the file for a document line with no
  clause number of its own.
  It never names a guessed row. `reason` says why, for your logs.
- **`result.citations` keeps its meaning:** `cited[].from` and `to` stay text lines. Rows are in
  `sources` only.
- **A chip is told when its line is complete**, in a `citation` event after the text that holds its
  place: the claim a mark supports is read from its line. Chips whose file was not read
  during the question are resolved within a second before `run.finish`; past that, a chip keeps a
  coarse locator, `unresolved`.
- **Documents uploaded before 0.99.14** get the same locators from their stored text, except where
  only the upload knows: lines split at 2,000 characters in a CSV or log, and speaker notes. Those
  stay coarse.

#### `SourceLocator`

```ts
type SourceLocator =
  | { kind: "row"; sheetIndex?: number; sheet?: string; row: number; toRow?: number } // a workbook's sheet and Excel row, or a CSV row
  | { kind: "cell"; sheetIndex: number; sheet?: string; row: number; column: string } // reserved: not given in 0.99.14
  | { kind: "sheet"; sheetIndex: number; sheet?: string }
  | { kind: "page"; page: number; toPage?: number; pageLabel?: string; toPageLabel?: string } // a PDF's printed label, since 0.99.17
  | { kind: "slide"; slide: number; toSlide?: number; notes?: true }
  | { kind: "section"; headings?: string[]; numbering?: string } // DOCX, HTML, Markdown: "3.1", "5.", "(ב)"
  | { kind: "line"; line?: number; toLine?: number; time?: string } // a log or text file
  | { kind: "document" };
```

#### `CitedSource`

| Field | Type | What it holds |
|---|---|---|
| `key` | `string` | `` `${documentId}:${from}-${to}` ``, the same in every event and the result; `"?:from-to"` when the file could not be decided. A citation that names a sheet of a workbook adds `@` and the sheet's name (`"doc:2-2@Costs"`, since 0.99.17), so the same row number of two sheets is two sources. |
| `documentId`, `name` | `string`, optional | The document and its file name. Absent when the citation names no file and the question has several, or two files share the name and the cited lines do not tell them apart. |
| `version` | `string`, optional | The document's version, opaque (16 hex digits): pass it to [`files.readLines`](./library.md#filesreadlinesid-range-access-options) or the preview route, which answer "changed" for a file replaced since. Holds no owner, scope or date. |
| `textVersion` | `number`, optional | The version of the extractor that wrote the document's text: 1 until 0.99.15, and since 0.99.15 2 for an XLSX, DOCX or PDF uploaded with it. A source of a version newer than the library reading it knows names only its sheet, page or slide. |
| `from`, `to`, `form` | `number`, `number`, `"line" \| "row"` | The citation as the model wrote it, as in `result.citations.cited`. |
| `locators` | `SourceLocator[]` | Where the lines are: one part, or one per sheet for a range across sheets (at most 4). |
| `basis` | `"text" \| "pages" \| "tool" \| "ingest" \| "outline" \| "none"` | What the place was decided from. |
| `lines` | `[number, number]`, optional | The lines of the document's stored text that hold what is cited: what a preview reads. `from` and `to` for a citation of lines; for rows of a workbook, the text lines that show those rows. Absent when they are not known. New in 0.99.19. |
| `whole` | `true`, optional | The citation names the file and no place in it (the document's ID alone in a mark): `from` and `to` are 0, and the locator is the document. New in 0.99.19. |
| `shown`, `seen` | `boolean`, `"shown" \| "noted" \| "part_failed" \| "not_noted" \| "past_end" \| "not_shown"` | Whether the model was shown the lines: by a tool or a file sent whole; through a whole-file read's notes (`noted`), a read whose part with them failed, or whose notes do not cite them; past the end of the file; or not at all. |
| `reason` | `string`, optional | How the locator was found, or why it is no finer: `row_prefix`, `computed_over_sheet`, `l_number_contradicts_claim`, `hebrew_row_tie`, `no_heading_no_number`… |
| `candidates` | `Array<{ documentId?, locator }>`, optional | The places it may be, for an `ambiguous` chip. |
| `quote` | `string`, optional | The cited lines as the model was sent them, at most 300 characters. Not in events unless `eventResults`; never in SSE. |
| `redacted` | `true`, optional | The quote is cut from a result `onToolResult` replaced. |
| `removed` | `true`, optional | Set by [`pruneSources`](#prunesourcessources-liveids) on the source of a file that was removed: only `key`, `documentId`, `name`, `from`, `to` and `form` are kept. The library never sets it on a new answer. New in 0.99.17. |

#### `CitationAnchor`

| Field | Type | What it holds |
|---|---|---|
| `at` | `number` | The place in `result.text`, in UTF-16 units, at most its length: the text of the `text` events joined. Where its mark stood. A mark alone in an inline code span is read since 0.99.19, and its chip stands where the span was; no chip is inside other code. With `"token"`, where its token starts. |
| `requestId` | `string` | The request whose text holds it. |
| `sources` | `string[]` | The `key` of each source it opens, in the order cited. |
| `status` | `"resolved" \| "ambiguous" \| "unresolved"` | `ambiguous`: see `candidates`; `unresolved`: past the end of the file, or not read in time. (`"pending"` is reserved.) |
| `label` | `number` | Its number in the answer, from 1: the label of `"token"`. |
| `kind` | `"removed" \| "converted"` | `"removed"`: taken out of the text. Always so since 0.99.17: no citation is put into words any more. |

#### `LineTalk`

Counts for your logs, never text: `verdict` (`"none"`, `"harmless"`, `"harmful"`); `left`, the line
and row numbers still in the shown text (`mentions`, `numbers`, `harmfulMentions`, harmless ones
by kind: true log lines, Excel rows whose cells the sentence names, CSV rows; harmful ones by
kind; a 16-hex-digit hash of each); `kept`, citations put into words (always 0 since 0.99.17);
`held`, the most characters held back at once while they could still be a mark, or marks in
parentheses of their own, and how many times a `[[` was held; `ambiguous`, chips that could not be
told apart.

#### insertCitationTokens(text, anchors)

`text` with `⟦label⟧` at each anchor's `at`, in order: what `citationMarkers: "token"` shows, made
from the text of `"remove"`. Also in `llm-large-files/client`. New in 0.99.14.

#### describeLocator(locator, language)

A locator as a short label, `"he"` or `"en"`: "גיליון לקוחות · שורה 8", "page 3", "slide 2 ·
speaker notes", "4. Payments · clause 4.2". Since 0.99.17 a page with a printed label reads
"page iv (PDF page 4)" ("עמוד iv (עמוד 4 בקובץ)"), and a range "pages iv–vi (PDF pages 4–6)". An empty string for `{ kind: "document" }`: show the
file's name alone. Also in `llm-large-files/client`. New in 0.99.14.

#### For a page that draws chips

Six helpers of `llm-large-files/client`, new in 0.99.19, do the work between a result and a page
with chips, a hover card and a list of sources. They hold no component and no CSS: a full page in
React is in [Chips and hover cards](../guides/chips.md).

```ts
import type { CitationAnchor, CitedSource } from "llm-large-files/client";

type AnswerCitation = { anchor: CitationAnchor; sources: CitedSource[] };
type AnswerPiece = { text: string } | { label: number; citation?: AnswerCitation };
type SourceCard = { title: string; place: string; label: string; state: "ok" | "removed" | "ambiguous" | "unresolved"; shown: boolean; quote?: string };
type SourceLines =
  | { state: "lines"; lines: Array<{ n: number; text: string }>; truncated: boolean }
  | { state: "none" | "removed" | "changed" | "refused" }
  | { state: "unavailable"; retryAfterMs?: number };
type SourcesListFile = { documentId?: string; title: string; removed: boolean; places: Array<{ source: CitedSource; card: SourceCard; labels: number[] }> };

declare function citationsOf(result: { anchors?: readonly CitationAnchor[]; sources?: ReadonlyArray<CitedSource | Omit<CitedSource, "quote">> }): AnswerCitation[];
declare function answerPieces(text: string, citations: readonly AnswerCitation[]): AnswerPiece[];
declare function tokenPieces(text: string, citations?: readonly AnswerCitation[]): AnswerPiece[];
declare function sourceCard(source: CitedSource | Omit<CitedSource, "quote">, language?: "he" | "en"): SourceCard;
declare function sourceLinesQuery(source: CitedSource | Omit<CitedSource, "quote">): string | undefined;
declare function fetchSourceLines(source: CitedSource | Omit<CitedSource, "quote">, options: { url: (documentId: string) => string; init?: RequestInit; signal?: AbortSignal; fetch?: typeof fetch }): Promise<SourceLines>;
declare function sourcesList(citations: readonly AnswerCitation[], language?: "he" | "en"): SourcesListFile[];
```

| Helper | What it gives |
|---|---|
| `citationsOf(result)` | Each anchor of a stored result with the sources it opens: what [`RunView.citations`](./events.md#the-run-view-createrunview-and-applyaskevent) holds while a question runs. For a chat opened again. |
| `answerPieces(text, citations)` | The shown text cut at its chips, for a page that shows the text as it is (`citationMarkers: "remove"`, no Markdown). Chips at one place keep their order; a chip past the end of text that still streams goes at its end. |
| `tokenPieces(text, citations)` | A text that holds `⟦1⟧` tokens cut at them, for a page that renders Markdown: ask with `"token"`, render, and pass each piece of rendered text through it. A token whose `citation` event has not come yet is a piece with its `label` and no `citation`. |
| `sourceCard(source, language)` | What a hover card says: the file (`title`), the place in it as [`describeLocator`](#describelocatorlocator-language) words each part (`place`), both as one `label`, a `state`, whether the model was `shown` the lines, and the `quote` when the source has one. The page words the four states itself. |
| `fetchSourceLines(source, { url })` | The cited lines from your [preview route](./node.md), each answer as a state: `"lines"`; `"none"` when the source has no lines to read (the file alone, a removed file, no file decided, rows whose lines are not known), with nothing asked; `"removed"` (404), `"changed"` (409), `"refused"` (401, 403), `"unavailable"` (anything else). `url` is where you mounted the route for a document. It rejects only when `signal` stopped it. |
| `sourceLinesQuery(source)` | The query alone, `from=12&to=14&version=…`, for a page that sends the request itself. |
| `sourcesList(citations, language)` | The list under an answer: the files in the order first cited, each with its places once, and the numbers of the chips that open each. |

The lines a preview asks for are `source.lines`, not `from` and `to`: for rows of a workbook the
row's number is not its line's. Until 0.99.19 a card that asked by `from` and `to` showed other
rows; `fetchSourceLines` and `sourceLinesQuery` ask for the right ones.

### `AnswerInfo`

```ts
type AnswerInfo = {
  complete: boolean;
  reason?: "filtered" | "cut" | "blocked" | "language" | "no_answer" | "other";
  finish?: AskResult["finish"];
  finishReason?: string;
};

declare function answerInfoOf(result: Pick<AskResult, "answered" | "finish" | "finishReason" | "blockReason">): AnswerInfo;
```

How an answer ended, in one value to switch on for the message an application shows: the
answer's counterpart of [`errorInfoOf`](./errors-and-retries.md). New in 0.10.0.

`answerInfoOf(result)` tries the reasons in this order: a refused prompt (`blockReason`:
`"blocked"`), a filter (`finish` `"filtered"`), the output limit (`"cut"`), Gemini's `LANGUAGE`
(`finishReason` `"LANGUAGE"` with any `finish` but `"complete"`: `"language"`, which is not a
filter), another reason that asking again does not mend (`"other"`), and no text (`answered`
false: `"no_answer"`). Otherwise the answer is complete. It reads only these four fields, so a result
kept from an earlier version, or built by hand, works too. The messages to show, in Hebrew and
English: [errors and reliability](../guides/errors-and-reliability.md#filtered-and-cut-answers).

| Field | Type | What it holds |
|---|---|---|
| `complete` | `boolean` | True when the answer came whole: not stopped by a filter or the output limit, and not refused. |
| `reason` | `"filtered" \| "cut" \| "blocked" \| "language" \| "no_answer" \| "other"`, optional | Why it is not complete. `"language"`: Gemini's `LANGUAGE`, a language the model does not take. |
| `finish` | `AskResult["finish"]`, optional | `AskResult.finish`. |
| `finishReason` | `string`, optional | The provider's own word (`AskResult.finishReason`). |

### Question IDs

```ts
declare const QUESTION_ID_PATTERN: RegExp; // /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

declare function createQuestionRegistry(options?: QuestionRegistryOptions): QuestionRegistry;

type QuestionAskOptions = AskOptions & { questionId: string };

interface QuestionRegistry {
  ask(options: QuestionAskOptions): Promise<AskResult>;
  askStream(options: QuestionAskOptions): EventStream<AskEvent, AskResult>;
  stop(questionId: string, access?: Pick<AccessOptions, "owner" | "scope">, reason?: unknown): boolean;
  stats(): QuestionRegistryStats;
}

type QuestionRegistryStats = { running: number; kept: number; keptBytes: number };

declare class QuestionConflictError extends Error {
  constructor(questionId: string);
  readonly code: "question_conflict";
  readonly questionId: string;
  static is(value: unknown): value is QuestionConflictError;
}
```

New in 0.99.9. A stream to the browser can break: a proxy closes it, or a phone changes networks.
The page then sends the request again, and the question is asked again and paid for twice. A
question ID lets the server tell a request sent again from a new question:

- The client makes the ID, one per question (`crypto.randomUUID()`), and sends it again with the
  same question when it retries.
- [`AskOptions.questionId`](#askoptions) labels the question: every event and the result carry
  it. The model never sees it.
- `createQuestionRegistry()` runs questions by it. A request sent again joins the question that is
  still running, or gets its answer, instead of asking the model again.

**`QUESTION_ID_PATTERN`.** A question ID is 1 to 128 characters: letters, digits, `.`, `_`, `:` and
`-`, starting with a letter or a digit. A UUID fits. `askWithFiles` and the registry refuse any
other value with a `TypeError`: "questionId must be a string of 1 to 128 characters: letters,
digits, ".", "_", ":" or "-", starting with a letter or a digit, such as a UUID the client made for
this question."

**`createQuestionRegistry(options?)`** makes a registry. Create it once per process, at startup,
next to `createLargeFiles`: a registry made for each request holds nothing.

| Option | Type | Default | What it does |
|---|---|---|---|
| `keepMs` | `number` | 600,000 (10 minutes) | How long a finished answer is kept for a request sent again, from when it finished. 0 keeps none. `Infinity` keeps each until `maxQuestions` or `maxBytes` pushes it out. |
| `detachedMs` | `number` | 30,000 | How long a running question goes on while no request waits for it, before it is stopped. 0 stops it as soon as its last request leaves. `Infinity` (or more than 2,147,483,647) runs it to its end, and keeps its answer. |
| `maxQuestions` | `number` | 1,000 | The most questions held, running and kept. At least 1. |
| `maxBytes` | `number` | 33,554,432 (32 MiB) | The most bytes of kept answers: the UTF-8 JSON of each result and its `run.finish` event. An answer larger than this is not kept. |
| `replayBytes` | `number` | 262,144 (256 KiB) | The most bytes of events kept for each running question (their UTF-8 JSON), for a request that joins it. The newest are kept; a request that missed older ones gets a [`run.snapshot`](./events.md#runsnapshot) in their place. The default holds a long answer and its tool calls whole. 0 keeps none: every request that joins gets a snapshot. With `eventResults: true` the events hold document text, and fill the room sooner. New in 0.99.18. |
| `now` | `() => number` | `Date.now` | The clock of `keepMs`, for tests. `detachedMs` runs on timers. |

A value that is not a number is a `TypeError` ("keepMs must be a number, and is "600000"."). NaN
is a `RangeError` ("… Leave it out for the default."), and so is a negative value ("maxBytes must
be 0 or more, and is -1.") and a `maxQuestions` below 1.

**`registry.ask(options)`** takes the options of `askWithFiles`, with `questionId` required
("registry.ask needs options.questionId: the client's ID for this question, such as a UUID."). A
signal that already aborted rejects with its reason, and nothing starts. Then:

1. **Which question it is.** Its key is `owner`, `scope` and `questionId`: the same ID from another
   user, or in another scope, is another question. What it asks is a hash of `messages`,
   `documentIds`, `system` and the ids of `model` and `explorer`. Limits, budget, callbacks and the
   other options are not part of it. Messages that JSON cannot hold are a `TypeError` ("questionId
   needs messages, documentIds and system that JSON can hold: …").
2. **Another question under the ID** (other messages, documents, system text or models) is a
   `QuestionConflictError`, while the first one runs and while its answer is kept. Nothing is
   asked. Once the answer has expired, the ID may name a new question.
3. **The same question, running:** the request joins it, and gets the same result. Since 0.99.18
   its `onEvent` first gets the events it missed, at once and in order, then each event as it
   comes, with `run.finish` or `run.error` last:
   - with `afterSeq` (the `seq` of the last event it has), the events after that one;
   - without it, every event from `run.start`;
   - `afterRunId` (the `runId` of the events it has) guards `afterSeq`: when the question that is
     running is another run, because the first one failed and the question ran again, the request
     gets every event;
   - when the registry no longer keeps the oldest event it missed (`replayBytes`), one
     [`run.snapshot`](./events.md#runsnapshot) in their place, with the question so far.

   `onText`, `onActivity` and `onStep` get only what comes from then on: replay is for `onEvent`.
   Its other options are not used: the running question's apply, its `streamText` and
   `eventResults` among them. `afterSeq` must be a whole number of 0 or more, and `afterRunId` a
   string; another value is a `TypeError`. Before 0.99.18 a request that joined got the events from
   the moment it joined: no `run.start`, and a `seq` above 1.
4. **The same question, answered** within `keepMs`: the request gets a copy of the kept result at
   once. Its `onEvent` gets the run's `run.finish` event alone, with the same `seq`, `runId` and
   `questionId`; a throw from it rejects the request. No model request is made.
5. **Otherwise** the question starts: `askWithFiles` with these options, under a signal of the
   registry's. `streamText` is what `askWithFiles` makes of this request's options, so the
   requests are those `askWithFiles` would send.

How a question ends, and what each request gets:

- **With an answer:** each request that waits gets a copy of the result. The answer is kept for
  `keepMs`, unless it is larger than `maxBytes`. The oldest kept answers go first when the registry
  holds more than `maxQuestions` questions or `maxBytes` of answers.
- **With an error,** a stop included: every request that waits rejects with the same error, so
  [`partialResultOf(error)`](#partialresultoferror) works for each. Nothing is kept: a request sent
  again runs the question again.
- **A request whose signal aborts** (the browser went away, `writeSseEvents` stopped reading)
  leaves the question and rejects with the signal's reason. The question goes on while another
  request waits. When none is left, it goes on for `detachedMs`, so that a request sent again can
  join it, then stops with an `AbortError`: "Nobody waited for the answer to this question.".
- **A listener that throws** (`onEvent`, `onText`, `onActivity` or `onStep` of one request) takes
  that request off the question, and the request rejects with what it threw. The question goes on
  for the others.
- **When every place is taken by a running question** (`maxQuestions` running, none kept), a new
  one runs as `askWithFiles` runs it, and is not kept.

**`registry.askStream(options)`** is the same as a stream of events, as
[`askStream`](#askstreamoptions) gives it: `streamText` defaults to true. A `TypeError` or a
`QuestionConflictError` is thrown at once, before any event, so a route can still answer with a
status. Leaving the loop early takes only this request off the question.

**`registry.stop(questionId, access?, reason?)`** stops the running question of that owner and
scope for every request that waits: each rejects with `reason`, or with an `AbortError` "The
question was stopped.". It returns true when one was running. A kept answer stays. A request sent
again after it runs the question again.

**`registry.stats()`** gives `{ running, kept, keptBytes, replayBytes }`, after dropping the
answers that expired. `replayBytes` (new in 0.99.18) is the bytes of the events kept for the
running questions. Expiry needs no timer: it is checked by `ask`, `askStream` and `stats`.

What to know:

- **Memory.** A kept answer holds `toolTurns`, the text the tools read. `maxBytes` and
  `maxQuestions` bound them; a question that runs is never kept past `maxQuestions`. A running
  question holds up to `replayBytes` of its events (256 KiB by default), and the text it has shown.
- **One process.** The registry is in memory. A request sent again that reaches another process
  runs the question again ([Deployment](../guides/deployment.md#streamed-answers-behind-proxies)).
- **Owners.** With owners, an ID of one user never reaches another user's question. Without an
  owner or a scope, every caller shares one space of IDs: make them unguessable
  (`crypto.randomUUID()`), as the question asked must match too.

**`QuestionConflictError`** is what `registry.ask` rejects with, and `registry.askStream` throws,
for an ID that names another question: "This questionId was already used for another question:
other messages, documents or models. Use a new questionId for a new question." `name` is
`"QuestionConflictError"`, `code` is `"question_conflict"`, and `questionId` is the ID.
`QuestionConflictError.is(error)` tells one apart also when another copy of the package made it.
[`errorInfoOf`](./errors-and-retries.md#errorinfooferror) gives category `"input"`, code
`"question_conflict"`, status 409 and `retryable: false`. It has no `status` field.

```ts
import { createQuestionRegistry, type AskResult, type ChatMessage, type LargeFiles, type ModelAdapter } from "llm-large-files";

// Once per process, next to createLargeFiles.
const questions = createQuestionRegistry();

// questionId comes from the client: the same on every retry of this question.
export function answerOnce(files: LargeFiles, model: ModelAdapter, userId: string, documentIds: string[], messages: ChatMessage[], questionId: string, signal: AbortSignal): Promise<AskResult> {
  return questions.ask({ files, model, owner: userId, documentIds, messages, questionId, signal });
}
```

Guide: [web app](../guides/web-app.md#when-the-stream-breaks-a-question-id) (a route, and a page
that sends a question again).

## What the loop adds to its requests

Each is a `string`. The loop adds them itself. They are exported so that you can recognise them in
a request, or use them in a loop of your own.

### `EXPLORER_INSTRUCTION`

Added after the system instruction of every request of an explorer model:

> You only gather material in this conversation: another model writes the answer. It sees this
> conversation and what your tool calls returned, not what you thought or wrote. So call the tools
> until their results hold everything the answer needs from the files. Then, or at once if no tool
> is needed, reply with the single word DONE instead of an answer.

Guide: [explorer model](../guides/explorer-model.md).

### `FINAL_ANSWER_REQUEST`

The user turn at the end of the request for the answer, when a document is reached through tools
and tool calls were answered:

> Stop using tools now. Answer my question using only what the tools returned above, with
> citations. Say plainly what you could not find. Answer in the language of my question.

Until 0.99.15 it said "with line citations"; since 0.99.17 the system text says in which form to
cite (lines, or a workbook's rows).

When files were also sent whole, with their lines numbered or tables the tools count, the line
says to answer from them too (new in 0.10.0; it is not exported):

> Stop using tools now. Answer my question using only the files shown in full and what the tools
> returned above, with citations. Say plainly what you could not find. Answer in the language
> of my question.

### `FINAL_ANSWER_AFTER_PAGES`

The same, when every document went in whole and the only tool was `view_pages`:

> Stop using tools now. Answer my question from the text of the files and the pages you looked at.
> Say plainly what you could not see or find. Answer in the language of my question.

### `FINAL_ANSWER_WITHOUT_TOOLS`

The same, when no tool call was answered in the question (an explorer called none, the first reply
was empty, or no turn was left for tools), so there is no tool result to answer from:

> Answer my question now, from what is in this conversation. No tools are available for this reply:
> if the answer needs a part of a file that is not shown here, say so plainly. Answer in the language
> of my question.

They all end with "Answer in the language of my question." since 0.8.0: a model asked in Hebrew
answered in English after an English closing request. To have answers in one language whatever
the question, say so in `system`.

None of them is kept in the conversation or in `toolTurns`. Nor is the note of the answer's
second try, which is not exported (new in 0.6.0): "Your last reply had no text. No tool can be
called in this reply: write the answer now, in text, from what is above."

## The conversation

### `ChatMessage`

```ts
type ChatMessage = ChatTurn | ToolTurn | ModelTextMessage;
```

What `askWithFiles` takes as `messages`: plain turns ([`ChatTurn`](#chatturn)), the tool rounds an
earlier question returned ([`ToolTurn`](#toolturn), from `result.toolTurns`), and turns with parts
in a provider's own form ([`ModelTextMessage`](#modeltextmessage), such as
`{ role: "user", parts: [{ text }, { native: anImagePart }] }`). The last must be a user turn.
Declare the array as `ChatMessage[]`: without it, TypeScript widens `role` to `string`.

```ts
import type { ChatMessage } from "llm-large-files";

// first is the AskResult of the first question of this chat.
const messages: ChatMessage[] = [
  { role: "user", text: "Why did the nightly import fail?" },
  ...first.toolTurns, // between the question and its answer
  { role: "assistant", text: first.text },
  { role: "user", text: "And how long did recovery take?" },
];
```

The adapter entries convert histories kept in a provider's form: `fromGeminiContents`
([gemini](./gemini.md)), `fromOpenAiMessages` ([openai](./openai.md), which also returns the
system message) and `fromAnthropicMessages` ([anthropic](./anthropic.md)).
Guide: [conversations](../guides/conversations.md).

### `ChatTurn`

```ts
type ChatTurn = { role: "user" | "assistant" | "model"; text: string; attachments?: string[]; usedDocumentIds?: string[] };
```

A plain turn of the user or of the model. `"model"` is taken as `"assistant"`.

- `attachments` (a user turn; new in 0.99.17): the documents uploaded with this message, IDs of
  `documentIds`. The turn then starts with `[Attached with this message: "invoice.txt"]`, so "the
  file I just uploaded" has an answer; the document's `document_id` is added when two files of the
  question share the name, and a file no longer planned reads `"invoice.txt", no longer available`.
  The documents' text stays where it is. The turns before it are byte for byte as they were; a
  removal rewrites the line of its turn, one prompt-cache miss from that turn on, and so does a
  second file of the same name in the question (the line of an older turn that names the first then
  adds its `document_id`).
- `usedDocumentIds` (an assistant turn; new in 0.99.17): the documents the answer used, from
  `result.usedDocumentIds`. When one of them is not planned in this question, the turn goes back as
  `[This answer is not shown: it used a file that was removed ("salary.txt").]` in place of its
  text, unless `history.unplanned` is `"keep"` or `"send"`. A turn without it is sent as it is.

Each, where given, must be an array of strings: anything else is a `TypeError` before any request.

### `ToolTurn`

```ts
type ToolTurn = { role: "tools"; version?: number; calls: Array<ToolCall & { result: ToolResult }> };

declare const TOOL_TURN_VERSION: 1;
```

One round of tool use as an application stores it: the calls of one model turn, each with what the
tool returned ([`ToolResult`](./tools.md#toolresult)), in call order. Plain JSON that belongs to no
provider. `askWithFiles` returns them in `result.toolTurns`; passed back in `messages`, the model
sees in a later question what its tools returned in an earlier one. Their results are sent without
`tool_turns_left`, which counted the turns of their own question (since 0.6.0; what `toolTurns`
holds is unchanged). A call whose result is still in the conversation in full is then not run
again: it is answered with a pointer (`already_shown: true`). Not with a model that declares
`clearsToolResults`, and not for a read of one line made in an earlier question, or an exact or
regex search that 0.5.0 stored without its last match: those run again (see
[tools](./tools.md#what-askwithfiles-adds-to-results)). Guide:
[conversations](../guides/conversations.md).

`version` is the version of this shape, new in 0.9.0: `TOOL_TURN_VERSION` (1) on the rounds
`askWithFiles` returns, absent on those of earlier versions, which are read as before. It is never
sent to the model: of a stored round, only its calls are. A round of a higher version, made by a
newer version of the package, is refused with a `TypeError` ("A stored tool round (toolTurns) has
version 2: …"), before any request. Catch it to ask again without the old rounds. A test that
compares the rounds whole must expect `version`. Since 0.99.9 every reader of stored rounds refuses
it the same way: [`compactToolTurns`](#compacttoolturnsturns), and `geminiToolTurns`,
`openAiToolTurns` and `anthropicToolTurns`. 0.99.9 reads every shape stored since 0.2; from 0.99.9
on, each version reads at least the shape of the version before it (H7;
[Servers of two versions](../guides/deployment.md#servers-of-two-versions)).

## The adapter contract

An adapter turns the loop's neutral request into a provider's, sends it, and reads the reply back.
Everything else (planning, tools, limits, retries, usage, the request for the answer) is the
loop's, once, for every provider. The built-in adapters are `gemini()` ([gemini](./gemini.md)),
`openAiCompatible()` and `openAiResponses()` ([openai](./openai.md)) and `anthropic()`
([anthropic](./anthropic.md)).

### `ModelAdapter`

```ts
interface ModelAdapter {
  readonly id: string;
  readonly capabilities: ModelCapabilities;
  send(request: ModelRequest, hooks?: SendHooks): Promise<ModelReply>;
  requestBytes?(request: ModelRequest): number;
  generateText?: GenerateText;
}
```

A model provider, as the tool loop sees it.

| Member | Required | What it is |
|---|---|---|
| `id` | yes | Names the model in `usage.byModel`, such as `"gemini-3.8-flash"`. Give the two models of a question different IDs to tell them apart there: requests of the same `id` are summed together. |
| `capabilities` | yes | What the model can take: see [`ModelCapabilities`](#modelcapabilities). |
| `send(request, hooks?)` | yes | One chat request. Returns a [`ModelReply`](#modelreply). Throw a [`ModelRequestError`](./errors-and-retries.md#modelrequesterror) for an HTTP error, with status 0 for a connection that failed. The loop reads `status`, `kind`, `retryAfterMs`, `limitTokens` and `requestedTokens` from the error, and sends again the ones worth it. |
| `requestBytes?(request)` | no | The size in bytes of the body `send` would post for `request`. The loop calls it before it shows the pages of a PDF in a turn, with the turn whose calls are being run as a round with no `answers` yet. With it the room for the pages is exact; without it, it is estimated. |
| `generateText` | no | A plain completion for the parts of a whole-file read: see [`GenerateText`](#generatetext). The one of the model that explores is used. Without it, `analyze_whole_document` is not offered. It is called on its adapter, as `send` is, so a method of a class may use `this` (since 0.7.1; before, every part read of such a method failed). |

`estimateTokens`, deprecated in 0.6.0 and never called, was removed in 0.99.9: set
`capabilities.tokenScale`. `askWithFiles` sizes every request with the library's `estimateTokens`,
scaled by `tokenScale`.

What `send` must do with the request:

- **A tool round with `raw`** is sent back as `raw`, unchanged: the loop sets it only on rounds
  that this adapter returned. **Without `raw`** (a stored round, or one an explorer of another
  adapter made), build the model turn from `calls`.
- **The results** of a round go in call order, each with its call's `id`. The files of an answer
  (the pages of `view_pages`) go where `capabilities.toolFiles` says. They are of the kinds
  `capabilities.toolFileTypes` lists: a PDF unless it lists images too (0.99.9).
- **The files of a turn** (`ModelTextMessage.files`, 0.99.9) go first in that turn, before its
  parts. The loop puts files of its own there only for adapters that declare `documents`.
- **`toolChoice: "none"`** means the model must answer in text. The tools are still in `tools`.
- **Text:** call `hooks.onText` as text arrives when it is given; return the whole text in
  `reply.text` either way, starting with what was streamed. Pass `hooks.signal` to the request: the
  loop stops waiting for `send` when the signal aborts, and drops what it returns later, but a
  request that goes on holds a connection and may be billed.
- **A call whose arguments could not be read** is returned with `problem`: the loop answers it with
  that message and does not run it.

```ts
import { ModelRequestError, retryAfterMs, type ModelAdapter, type ModelReply, type ModelRequest } from "llm-large-files";

// toProviderBody and fromProviderBody are your own: the neutral request in your provider's form,
// and your provider's response as a ModelReply.
declare function toProviderBody(request: ModelRequest): unknown;
declare function fromProviderBody(body: unknown): ModelReply;

const model: ModelAdapter = {
  id: "my-model",
  capabilities: { contextTokens: 128_000, toolFiles: "none", pageTokens: 0 },
  async send(request, hooks = {}) {
    let response: Response;
    try {
      response = await fetch(process.env.MODEL_URL!, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${process.env.MODEL_API_KEY}` },
        body: JSON.stringify(toProviderBody(request)),
        signal: hooks.signal ?? null,
      });
    } catch (cause) {
      if (hooks.signal?.aborted) throw cause;
      throw new ModelRequestError("The model could not be reached.", 0, { cause });
    }
    if (!response.ok) {
      const message = (await response.text()) || `The model returned HTTP ${response.status}.`;
      throw new ModelRequestError(message, response.status, { retryAfterMs: retryAfterMs(response.headers) });
    }
    const reply = fromProviderBody(await response.json());
    if (reply.text) hooks.onText?.(reply.text); // no streaming here: the whole text at once
    return reply;
  },
};
```

Guide: [your own adapter and loop](../guides/own-adapter-and-loop.md), and
[testing](../guides/testing.md) for an adapter that answers from a script.

### `ModelCapabilities`

What a model can take, as far as its adapter knows. What each built-in adapter declares is on its
reference page.

| Field | Type | Default | What it does |
|---|---|---|---|
| `contextTokens` | `number` | none | The context window, in the model's tokens. The window of a question is the smallest of the library's `budget.contextTokens` and those its models declare. |
| `maxRequestBytes` | `number` | none | The largest request body, in bytes. A question's `budget.maxRequestBytes` is the smallest of the library's and those its models declare. |
| `toolFiles` | `"inside" \| "beside" \| "none"` | required | Where `send` puts a file that a tool returned (the pages of `view_pages`): `"inside"` the tool result, `"beside"` it in a user turn of its own, or `"none"` for a model that cannot be sent one. When any model of the question says `"none"`, `view_pages` is not offered. Since 0.7.1 a value that is none of the three (left out by an adapter written in JavaScript) counts as `"none"`. |
| `pageTokens` | `number` | required | About what the model bills for one page it is shown (a PDF page, or a page drawn as an image), in its tokens. The question counts the largest of its models': the pages of a question may take up to half of `budget.reservedTokens`. Since 0.7.1 a value that is missing, NaN, negative or not finite counts as 1,000, as `openAiCompatible()` declares by default: before, it took away the question's limit of pages and, once a page was shown, every count of the room left. |
| `toolFileTypes` | [`readonly ToolFileType[]`](#toolfiletype-documentscapability-and-nativedocumentformat) | `["application/pdf"]` | The kinds of file a tool may hand this model; `toolFiles` says where they go. `view_pages` sends one small PDF when every model of the question takes `"application/pdf"`; else each page drawn as an image, a JPEG when every model takes `"image/jpeg"`, else a PNG when every model takes `"image/png"`; else it is not offered. Ignored with `toolFiles: "none"`. A value that is not a list counts as left out; types the loop does not know are ignored. New in 0.99.9. |
| `documents` | [`DocumentsCapability`](#toolfiletype-documentscapability-and-nativedocumentformat) | none | The uploaded files this model reads natively in a user turn. When every model of the question declares it, small visual files sent whole go to it as the files themselves too, before their text (`ModelTextMessage.files`). Read leniently: unknown formats are dropped, a limit that is not a number above 0 is its default. The built-in adapters declare it only when you pass their `documents` option. New in 0.99.9. |
| `tokenScale` | `number` | 1 | How many of this model's tokens one token of the library's estimate (`estimateTokens`, fitted to Gemini) comes to. A model that counts a third more for the same text says 1.33, and its window is that much smaller in the library's tokens. The question uses the largest of its models'. A value that is not above 0 counts as 1. |
| `outputTokens` | `number` | none | Tokens set aside for the reply, when they come out of the same window as the prompt (Claude's `max_tokens`). The largest of the models' is kept free, but at least a quarter of the window is left for the prompt. |
| `appendOnly` | `boolean` | `false` | True for a model whose earlier turns may not be rewritten (Claude ties its thinking blocks to the turns they were written in). When any model of the question says so, old tool results are not shortened to make room: when the room runs out, the question is answered with what it has, and an overflow is mended only by planning the documents again. When the model that explores is append-only, a note the loop adds after an empty or broken reply stays in its conversation for the rest of the question. |
| `clearsToolResults` | `boolean` | `false` | True for a model whose provider may clear old tool results from the conversation on its side, before the model reads it: Claude's context editing with `clear_tool_uses`, or compaction. When any model of the question says so, no call is answered with a pointer to an earlier result: each call made again runs again, the same call twice in one turn runs twice, and pointers in stored rounds are sent as the stand-in that says to call again. The loop still counts every result as sent, so its room runs out where it would without it. `anthropic()` sets it from its `body`; set it in an adapter of your own whose provider does this. New in 0.6.0. |

With an explorer, every field counts for the pair: the budget is planned for the smaller window
and the larger scale, because both models get the same conversation. Pages go only as a kind of
file both take (`toolFileTypes`), and files go as they are only when both declare `documents`: the
formats they share, with the smaller limits. Guides:
[explorer model](../guides/explorer-model.md), [costs and limits](../guides/costs-and-limits.md).

### `ModelRequest`

```ts
type ModelRequest = {
  system: string;
  messages: ModelMessage[];
  tools?: ToolDeclaration[];
  toolChoice?: "auto" | "none";
};
```

| Field | What it holds |
|---|---|
| `system` | The system instruction: `options.system`, then the guide to the document tools, and for an explorer [`EXPLORER_INSTRUCTION`](#explorer_instruction) after them. May be empty. |
| `messages` | The conversation, oldest first. The last message is a user turn or a tool round. |
| `tools` | The tools on offer ([`ToolDeclaration`](./tools.md#tooldeclaration)). Left out of a request that needs none: every document went in whole and no page can be looked at. |
| `toolChoice` | `"auto"` for the requests that may call tools. `"none"` for the request for the answer: the model must answer in text, and the tools are still listed, for a provider that wants them declared next to the calls already in the conversation. Left out when `tools` is. |

### `ModelMessage`

```ts
type ModelMessage = ModelTextMessage | ModelToolRound;
```

One message of a [`ModelRequest`](#modelrequest): a turn of text, or a round of tool use.

### `ModelTextMessage`

```ts
type ModelTextMessage = { role: "user" | "assistant"; parts: ModelPart[]; files?: ToolFile[] };
```

A turn of the user or of the model, as text and native parts. It is also a
[`ChatMessage`](#chatmessage): pass one in `messages` to send parts in the provider's own form.

`files` ([`ToolFile[]`](./tools.md#toolfile), new in 0.99.9) are uploaded files sent as they are,
first in the turn, before its parts. The loop adds files of its own only when every model of the
question declares [`documents`](#modelcapabilities): the small visual files sent whole, named
`attached-1.pdf` and so on, with a line before the documents' text that names them. Files you put
in a message are passed on as they are, and counted in the size of the request. Each built-in
adapter sends what it can take, and throws a `TypeError` for another type before anything is sent:

| Adapter | A PDF | An image (PNG, JPEG, GIF, WebP) | Another type |
|---|---|---|---|
| `gemini()` | `inlineData` | `inlineData` | `inlineData` of its type: the provider says whether it reads it |
| `anthropic()` | A `document` block | An `image` block | `TypeError` |
| `openAiCompatible()` | A `file` part | An `image_url` part | `TypeError` |
| `openAiResponses()` | An `input_file` part | An `input_image` part | `TypeError` |

An adapter of your own that does not read `files` drops them: declare `documents` only once it
sends them.

### `ModelToolRound`

```ts
type ModelToolRound = { role: "tools"; calls: ToolCall[]; answers: ToolAnswer[]; raw?: unknown };
```

| Field | What it holds |
|---|---|
| `role` | `"tools"`. |
| `calls` | The calls of one model turn, in order ([`ToolCall`](#toolcall)). |
| `answers` | Each call with what the tool returned, in call order ([`ToolAnswer`](#toolanswer)). Empty for a model turn that has not been answered yet, as `requestBytes` may get it. |
| `raw` | That model turn in its provider's own form. Set only for the adapter that returned it, which sends it back unchanged (Gemini wants its thought signatures, Claude its thinking blocks). Without it, the turn is built from `calls`. |

### `ModelPart`

```ts
type ModelPart = { text: string; native?: undefined } | { native: unknown; text?: string };
```

One piece of a message: plain text, or something in the provider's own form (an image, an inline
PDF) that only its adapter reads. A native part may carry the text it holds in `text`: the loop
then counts its tokens from that text, and its bytes from the larger of the text and the part's
JSON (since 0.9.0; before, from the text alone); otherwise it sizes it by the size of its JSON. Each built-in adapter passes a native
part on to its provider as it is, and the loop sends it to every model of the question, so with an
explorer of another provider, that model gets it too.

### `ToolCall`

```ts
type ToolCall = { id?: string; name: string; args: Record<string, unknown>; problem?: string };
```

| Field | What it holds |
|---|---|
| `id` | The provider's own ID of the call, where it gives one. |
| `name` | The tool's name: see [tools](./tools.md). |
| `args` | The arguments, as an object. |
| `problem` | Why the call cannot be run as it came: its arguments were not JSON, or it was cut off. The loop answers it with `{ error: problem }`, does not run it, and the model can send it again. |

### `ToolAnswer`

```ts
type ToolAnswer = { call: ToolCall; result: ToolResult; files?: ToolFile[] };
```

A tool call with what the tool returned for it: its JSON result
([`ToolResult`](./tools.md#toolresult)) and the files that belong to it
([`ToolFile`](./tools.md#toolfile)), such as the pages of `view_pages`. Each result the loop adds in
a question has `tool_turns_left`, the tool turns left at that point. A stand-in that later replaces
it (`dropped: true`) does not, and a result of a stored round is sent in a later question without
it.

### `SendHooks`

```ts
type SendHooks = {
  onText?: (delta: string) => void;
  signal?: AbortSignal;
  onRefresh?: (refused: unknown) => void; // new in 0.99.13
};
```

| Field | What it holds |
|---|---|
| `onText` | Called with the reply's text as it arrives. The loop gives it only for a reply that is shown (never an explorer's) and only when the text is asked for as it is written: `streamText`, on by default with `onText` and in `askStream` (until 0.7.0, whenever the application gave `onText`). An adapter streams when it is given and it can; one that does not stream calls it once the reply is in: `openAiCompatible()`, `openAiResponses()` and `anthropic()` once with the whole text, `gemini()` once for each text part. The text is in `reply.text` either way, and the loop passes on what the adapter did not. The deltas must add up to the start of `reply.text`: the loop passes on the rest of `reply.text` only when it starts with what was streamed, and `result.text` is what was passed on, less what a `discardText` notice took back (a remark under `remarks: "hide"`, since 0.99.17). |
| `signal` | The question's signal. Pass it to the request. |
| `onRefresh` | Call it when a request refused with HTTP 401 is sent again at once with a new token, just before the token is asked for, with the 401 as `refused`. The loop tells it as a [`retry` event](./events.md#retry) with `reason: "auth_refresh"`, `attempt: 1` and `delayMs: 0`, and not to `onActivity`. `gemini()` calls it when its endpoint is `refreshable` (`vertexAi({ accessToken })` as a function). The loop gives it only when the question has an event listener. New in 0.99.13. |

### `ModelReply`

```ts
type ModelReply = {
  text: string;
  calls: ToolCall[];
  raw?: unknown;
  finishReason?: string;
  finish?: "complete" | "cut" | "filtered" | "malformed_call" | "other"; // "other": new in 0.10.0
  blockReason?: string;
  responseId?: string; // new in 0.10.0
  responseModel?: string; // new in 0.10.0
  usage?: Partial<ModelUsage>;
  providerUsage?: Record<string, unknown>;
};
```

| Field | What it holds |
|---|---|
| `text` | What the model wrote for the user in this reply. Thoughts are not part of it. |
| `calls` | The tool calls of this reply, in order. `[]` when there are none. |
| `raw` | This turn in the provider's own form, to be sent back unchanged with the tool results. The loop gives it back only to this adapter. |
| `finishReason` | Why the reply ended, in the provider's own word (`"STOP"`, `"length"`, `"end_turn"`). It becomes `result.finishReason`. |
| `finish` | How the reply ended, in terms every adapter maps its own to: `"complete"`; `"cut"` at the output limit; `"filtered"` by the provider's safety filters; `"malformed_call"`, a tool call the model tried to make that could not be read (Gemini's `MALFORMED_FUNCTION_CALL`); `"other"`, a known reason that is none of these and that asking again does not mend (new in 0.10.0: `gemini()` gives it for Gemini's `OTHER`, `LANGUAGE`, `FINISH_REASON_UNSPECIFIED`, `NO_IMAGE`, `TOO_MANY_TOOL_CALLS` and `MISSING_THOUGHT_SIGNATURE`). Unset when the adapter does not know. The loop asks once more, with a note, after a reply with no calls that is `"malformed_call"`, or that is empty before any tool ran and is none of `"cut"`, `"filtered"` and `"other"`, while a tool turn is left before the answer. It also asks once more for the answer when its reply has no text and is neither `"filtered"` nor `"other"`: empty and not `"cut"`, or with calls, or `"malformed_call"`. At most two such second tries a question, the answer's included, and none for a reply with `blockReason` or once `limits.requests` or the ceiling of input tokens is reached. A reply `"malformed_call"` with text is not the answer (since 0.10.0). It becomes `result.finish` when it is the last reply. |
| `blockReason` | Why the provider refused the prompt, when it did. A reply with `blockReason` and no calls ends the question: no request for the answer follows, and the result has `answered: false` and this `blockReason`. |
| `responseId` | The provider's ID of this response (Gemini's `responseId`, the `id` of OpenAI and Claude), when it gives one. `gemini()`, `openAiCompatible()`, `openAiResponses()` and `anthropic()` set it. New in 0.10.0. |
| `responseModel` | The model that wrote this response, as the provider names it (Gemini's `modelVersion`, the `model` of OpenAI and Claude). `gemini()`, `openAiCompatible()`, `openAiResponses()` and `anthropic()` set it. New in 0.10.0. |
| `usage` | The tokens of this request ([`ModelUsage`](#modelusage)), as far as the provider says. `inputTokens` must count every token of the prompt, cached ones included, and `outputTokens` the thoughts. The loop adds it to `result.usage`, and uses `inputTokens` to correct its own estimate of the request's size. |
| `providerUsage` | The provider's own usage object, as it came. It becomes `result.lastUsage`. |

### `GenerateText`

```ts
type GenerateText = (request: {
  system: string;
  prompt: string;
  maxOutputTokens: number;
  signal?: AbortSignal;
  onTruncated?: () => void;
  onUsage?: (usage: GenerateUsage) => void;
  onRefresh?: (refused: unknown) => void; // new in 0.99.13
}) => Promise<string>;
```

A plain text completion, for the parts of a whole-file read (`analyze_whole_document`). The
library stays provider-neutral by taking it as a function: `ModelAdapter.generateText`, or the
`generate` option of `files.tools()` in a loop of your own. It returns the text of the reply.

| Field | What it holds |
|---|---|
| `system` | The system instruction of the part read. |
| `prompt` | The part of the file and the task. |
| `maxOutputTokens` | The most tokens the reply may have. Send it as the provider's output limit. |
| `signal` | Stops the read. Pass it to the request. |
| `onTruncated` | Optional to call. Call it when the model stopped because it reached `maxOutputTokens`, so the read can say its result is incomplete. |
| `onUsage` | Optional to call. Call it once for every request that was answered, with the tokens it used. In `askWithFiles`, a call of `generateText` that never calls it is counted as one request with no tokens. |
| `onRefresh` | Optional to call, as `SendHooks.onRefresh`: when a request refused with HTTP 401 is sent again at once with a new token. The read tells it as a `retry` event of its `"reader"` request, with `reason: "auth_refresh"`. New in 0.99.13. |

Throw a `ModelRequestError` for a request that failed, as `send` does: the part is sent again by
the rule of `retry`, and an error without a status is tried once more. The model that asked for the
read, the step and `toolTurns` are told why a part failed by the error's `kind`, its HTTP status
(`status`, `statusCode` or `response.status`), or the code of a connection that failed, never by
its message: a plain `Error` is told as "The model request failed." (see
[`analyze_whole_document`](./tools.md#analyze_whole_document)). The loop stops waiting for
`generateText` when the signal aborts. Guide:
[your own adapter and loop](../guides/own-adapter-and-loop.md).

### `GenerateUsage`

```ts
type GenerateUsage = { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; thoughtTokens?: number };
```

The tokens one part-read request used, as far as the provider said, for `onUsage`. The fields mean
what they mean in [`ModelUsage`](#modelusage).

### `ToolFileType`, `DocumentsCapability` and `NativeDocumentFormat`

```ts
type ToolFileType = "application/pdf" | "image/png" | "image/jpeg";
type NativeDocumentFormat = "pdf" | "pptx";
type DocumentsCapability = {
  formats: readonly NativeDocumentFormat[];
  maxFileBytes?: number;
  maxPages?: number;
};
```

New in 0.99.9. `ToolFileType` is a kind of file a tool may hand a model
([`toolFileTypes`](#modelcapabilities)): a PDF, or a page drawn as an image
([Pages as images](../guides/pdfs.md#pages-as-images)). `DocumentsCapability` is what a model reads
as it is in a user turn ([`documents`](#modelcapabilities)):

| Field | Default | What it is |
|---|---|---|
| `formats` | required | The formats it reads: `"pdf"`; `"pptx"` too on the Gemini API. |
| `maxFileBytes` | 4,194,304 (`DEFAULT_NATIVE_FILE_BYTES`) | The most bytes of one file. |
| `maxPages` | 10 (`DEFAULT_NATIVE_PAGES`) | The most pages of one file, slides for a deck. |

The adapters check their `documents` option when they are made: a value that is not an object with
a non-empty list of formats, a format the adapter does not send (`"pptx"` anywhere but `gemini()`),
or a limit that is not a whole number above 0 is a `TypeError` (a `RangeError` for a number), such
as `openAiCompatible(): documents.formats may name only "pdf", and names "pptx".` Which file goes is
in [The file itself](../guides/pdfs.md#the-file-itself-for-small-visual-files).

## Usage

### `ModelUsage`

```ts
type ModelUsage = { inputTokens: number; cachedInputTokens: number; outputTokens: number; thoughtTokens: number };
```

Tokens of one request, or summed over several.

| Field | What it holds |
|---|---|
| `inputTokens` | Every token of the prompt, those read from a cache included. |
| `cachedInputTokens` | The part of `inputTokens` that was read from the provider's prompt cache. |
| `outputTokens` | Every token the model produced, thoughts included. |
| `thoughtTokens` | The part of `outputTokens` that went on thinking, where the provider says. |

### `UsageTotals`

```ts
type UsageTotals = ModelUsage & {
  requests: number;
  byModel: Record<string, ModelUsage & { requests: number }>;
  estimatedInputTokens?: number; // new in 0.10.0
  unmeasuredRequests?: number; // new in 0.10.0
};
```

The usage of one question (`result.usage`): every request it made, whole-file part reads included,
in all and by model.

| Field | What it holds |
|---|---|
| `inputTokens`, `cachedInputTokens`, `outputTokens`, `thoughtTokens` | The sums over every request, as in [`ModelUsage`](#modelusage). |
| `requests` | Requests that were answered. One that failed and was sent again counts once; one that failed in the end does not count. |
| `byModel` | The same totals for each model, keyed by the adapter's `id`. |
| `estimatedInputTokens` | Optional. The input tokens of the requests whose provider did not give them (no usage, or an input of 0), by the library's estimate, in each model's own tokens (`tokenScale`): the chat requests as the loop sized them, and the part reads of a whole-file read by their system text and prompt. The ceiling of the question counts them with `inputTokens`. They are not in `inputTokens` nor in `byModel`. Absent when every request gave its input. New in 0.10.0. |
| `unmeasuredRequests` | Optional. The requests counted in `estimatedInputTokens`. Absent when there was none. New in 0.10.0. |

Guide: [costs and limits](../guides/costs-and-limits.md).

### `UsageMeter`

```ts
declare class UsageMeter {
  readonly totals: UsageTotals;
  add(model: string, usage: Partial<ModelUsage> | undefined, estimatedInputTokens?: number): void;
}
```

Sums the usage of the requests of one question: `askWithFiles` uses one, and you can use one in a
loop of your own. `totals` starts at zero, with an empty `byModel`. `add` counts one request in
`totals` and in `totals.byModel[model]`, and adds each field of `usage` that is a finite number
above 0. With `usage` undefined it counts the request and no tokens. New in 0.10.0: with
`estimatedInputTokens`, your estimate of the request's input in the model's tokens, a request whose
`usage` does not give its input (none, or 0) adds the estimate to `totals.estimatedInputTokens`, and
counts in `totals.unmeasuredRequests`. Without it, such a request is counted as before.

```ts
import { UsageMeter } from "llm-large-files";

const meter = new UsageMeter();
meter.add("gemini-3.8-flash", { inputTokens: 12_000, cachedInputTokens: 8_000, outputTokens: 450 });
meter.add("gemini-3.5-flash-lite", undefined); // a request that reported no usage still counts
console.log(meter.totals);
// { requests: 2, inputTokens: 12000, cachedInputTokens: 8000, outputTokens: 450, thoughtTokens: 0,
//   byModel: { "gemini-3.8-flash": { requests: 1, … }, "gemini-3.5-flash-lite": { requests: 1, inputTokens: 0, … } } }
```

Guide: [your own adapter and loop](../guides/own-adapter-and-loop.md).

## Evidence and ranges

### `Evidence`

```ts
type Evidence = {
  tool: string;
  documentId: string;
  document?: string;
  lines?: NumberRange[];
  pages?: NumberRange[];
  query?: string;
  mode?: string;
  totalMatchingLines?: number;
  whole?: boolean;
  callId?: string;
  failedParts?: NumberRange[]; // new in 0.99.17
  skippedParts?: NumberRange[]; // new in 0.99.17
  time?: number; // new in 0.99.18
};
```

What one tool call showed the model of one document: `result.evidence` holds one for each call
that showed something. Since 0.10.0 `askWithFiles` lists before them one entry for each file sent
whole, in the order of its block: `{ tool: "inline", documentId, document, lines: [[1, n]], whole:
true }`, with no `callId`, since no tool call showed it.

| Field | What it holds |
|---|---|
| `tool` | The tool that was called: `"search_document"`, `"read_document"`, `"get_document_overview"`, `"aggregate_table"`, `"analyze_whole_document"`, `"view_pages"`. Or `"inline"`: a file sent whole, every line of which was in the prompt (since 0.10.0). Or `"original"`: the uploaded file of a file sent whole went to the model too, every page in `pages`, with no `lines` and no `whole`, right after its `"inline"` entry (since 0.99.9). |
| `documentId` | The document's ID. |
| `document` | The file's name, when the result gave it. |
| `lines` | The lines the model was shown, merged and in order. A read: its lines. A search: its passages, or each matching line with the lines of context around it, the last matching line of the file included when the search showed it. An overview: the first 30 and the last 20 lines (all of them in a file of 30 lines or fewer). An `aggregate_table` call: its header line and the lines its groups list (the table's other rows were counted, not shown). A whole-file read with `output: "items"`: the line of each item (since 0.10.0). |
| `pages` | The pages it looked at (`view_pages`), or the pages those lines are on, where the tool said. |
| `query` | What was searched for, or the task of a whole-file read. |
| `mode` | `"keywords"`, `"exact"` or `"regex"`, for a search. |
| `totalMatchingLines` | For an exact or regex search: how many lines match in the whole stored text of the file, often more than were shown. |
| `whole` | True for a whole-file read: other model requests read every line, and the model saw their answer. It has no `lines`, except the lines of its items with `output: "items"`. True too for a file sent whole (`tool: "inline"`), whose `lines` are all of its lines, `[[1, n]]`. |
| `callId` | The tool call it came from, as its events name it (`"call_3"`): the `callId` of its `tool.start` and `tool.end`, whose `evidence` is this entry. `askWithFiles` sets it on every entry but those of the files sent whole (`tool: "inline"`), which no tool call showed: code that matches evidence to `tool.end` skips entries without it. [`evidenceOf`](#evidenceofcall-result) does not set it. New in 0.7.0. |
| `failedParts` | For a whole-file read that could not read some parts: their line ranges. New in 0.99.17. |
| `skippedParts` | For a whole-file read stopped at the question's cut-off (`limits.answerWithinMs`): the line ranges of the parts it did not read. Never counted in `failedParts`: nothing failed. New in 0.99.17. |
| `time` | When the model was shown it, in milliseconds since 1970: the end of its tool call, or, for a file sent whole (`"inline"`, `"original"`), when the question was planned. `askWithFiles` sets it on every entry, in the result and in `tool.end`; `evidenceOf` gives none. For an audit record. A test that compares an entry whole must expect it. New in 0.99.18. |

"Whole" and "the whole file" mean the whole stored text. For a workbook read in part (since 0.99.15)
that is the part read: `whole` and `totalMatchingLines` do not say so, the document's
[`DocumentMeta.partial`](./library.md#documentmeta) does (the model is told in the card and in each
tool result).

```ts
import { mergeRanges, type AskResult, type NumberRange } from "llm-large-files";

// The lines each document showed in a question: a "Sources" list under the answer.
function sources(result: AskResult): string[] {
  const shown = new Map<string, { name: string; lines: NumberRange[] }>();
  for (const entry of result.evidence) {
    const document = shown.get(entry.documentId) ?? { name: entry.document ?? entry.documentId, lines: [] };
    document.lines.push(...(entry.lines ?? []));
    shown.set(entry.documentId, document);
  }
  return [...shown.values()]
    .filter(({ lines }) => lines.length > 0)
    .map(({ name, lines }) => `${name}: lines ${mergeRanges(lines).map(([from, to]) => (to > from ? `${from}-${to}` : `${from}`)).join(", ")}`);
}
```

### `NumberRange`

```ts
type NumberRange = [from: number, to: number];
```

A range of lines or pages, 1-based, both ends included: `[12, 14]` is 12, 13 and 14.

### `RefusedRead`

```ts
type RefusedRead = {
  tool: string;
  documentId?: string;
  document?: string;
  callId: string;
  outcome: "refused" | "redacted" | "error" | "not_run";
  time: number;
};
```

A tool call that showed the model less than it asked for, or nothing: an entry of
`AskResult.refusedReads`. New in 0.99.18.

| Field | What it holds |
|---|---|
| `tool` | The tool that was called. |
| `documentId`, `document` | The document the call names, when it names one, and its name when it is one of the question's. |
| `callId` | The call, as its events name it (`"call_3"`). |
| `outcome` | `"refused"`: not run, for a limit of the question (cost, room, whole-file reads), for a tool the question does not have, or by a `{ reject }` of `onToolResult`. `"redacted"`: it ran, and `onToolResult` replaced its result; the model got the replacement, which `evidence` describes. `"error"`: it ran, or was checked, and returned an error (bad arguments, a document it cannot read). `"not_run"`: its turn had more calls than `limits.callsPerTurn`. The same words as [`ToolOutcome`](./events.md#tooloutcome). |
| `time` | When the call ended, in milliseconds since 1970. |

A call answered with a pointer to a result already shown (`"already_shown"`) is not listed: the
model had the result.

### auditRecordOf(result)

```ts
declare function auditRecordOf(result: AskResult): AuditRecord;
```

The audit record of an answer: one plain object for your log or your database that says which
question it was, which models answered, what they were shown of which documents and when, what
was asked for and not shown, what the answer cites and whether the model saw it, and what it
cost. It holds no text of a document and no text of the answer. New in 0.99.18.

```ts
import { askWithFiles, auditRecordOf } from "llm-large-files";

// files, model, documentIds, messages, userId and auditLog come from your application.
const result = await askWithFiles({ files, model, documentIds, messages, owner: userId, questionId, citationMarkers: "remove" });
await auditLog.insertOne({ userId, at: new Date(), ...auditRecordOf(result) });
```

```ts
type AuditRecord = {
  questionId?: string;
  models: string[];
  answered: boolean;
  finish?: AskResult["finish"];
  finishReason?: string;
  blockReason?: string;
  read: Evidence[];
  refused: RefusedRead[];
  sources: AuditSource[]; // CitedSource without its quote
  citations?: CitationCheck;
  usedDocumentIds?: string[];
  missing?: string[];
  turns: number;
  usage: UsageTotals;
};
```

| Field | What it holds |
|---|---|
| `questionId` | [`AskOptions.questionId`](#askoptions), when the question had one. |
| `models` | The adapter ids of the models that were asked: the keys of `usage.byModel`. |
| `answered`, `finish`, `finishReason`, `blockReason` | Whether the answer is one, and how it ended. |
| `read` | What the model was shown, in order: [`result.evidence`](#evidence). Each file sent whole, then what each tool call showed: the document, its lines or pages, the call (`callId`) and when (`time`). |
| `refused` | The calls that showed less than they asked for, or nothing: [`result.refusedReads`](#refusedread). |
| `sources` | Each place the answer cites, without its quote: the file, the lines, where a person finds them (`locators`), and how far the model was shown them (`seen`, `shown`, `redacted`). With `citationMarkers` `"remove"` or `"token"`; empty when the question kept its citation marks, and `citations` then says what was cited. |
| `citations` | The citations checked against what was shown ([`CitationCheck`](#citationcheck)): how many are supported, and each one's file, lines and status. |
| `usedDocumentIds`, `missing` | The documents the answer used, and those of the question that were missing. |
| `turns`, `usage` | The model requests of the chat, and the tokens and requests of the whole question, per model. |

What it leaves out, because it holds text: `text`, `modelText`, `remarks`, `steps` (which quote
the model's words), `toolTurns`, the `plan` (document metadata) and each source's `quote`. Two
fields hold words that are not a document's: `read[].query`, what the model searched for or the
task of a whole-file read, and the file names. Drop `query` if your log may not hold what a user
asked about.

It reads the result `askWithFiles` returns, the `result` of `run.finish`, or what
[`partialResultOf(error)`](#partialresultoferror) gives for a question that failed. The record is a
copy, and is plain JSON. It has no user and no time of its own: add those, as above. The times of
`read` and `refused` are the server's clock.

### evidenceOf(call, result)

```ts
declare function evidenceOf(call: ToolCall, result: ToolResult): Evidence | undefined;
```

What a tool call showed of a document, read from the call and its result, as `askWithFiles` builds
`result.evidence`. Use it in a loop of your own. It returns `undefined` when the call's
`document_id` is missing, empty or not a string, the result is an error (`error`), or the result is
a stand-in for a dropped one (`dropped: true`).

```ts
import { evidenceOf, mergeRanges } from "llm-large-files";

evidenceOf(
  { name: "read_document", args: { document_id: "d1", start_line: 120, end_line: 180 } },
  { document: "app.log", lines: "120-180", total_lines: 50_000, text: "…" },
);
// { tool: "read_document", documentId: "d1", document: "app.log", lines: [[120, 180]] }

mergeRanges([[40, 52], [1, 30], [31, 35], [50, 60]]);
// [[1, 35], [40, 60]]
```

### mergeRanges(ranges)

```ts
declare function mergeRanges(ranges: NumberRange[]): NumberRange[];
```

The ranges in order, with those that overlap or touch made one: `[1, 30]` and `[31, 35]` become
`[1, 35]`. It returns a new array and leaves `ranges` as it was. The sample above shows it.

### compactToolTurns(turns)

```ts
declare function compactToolTurns(turns: readonly ToolTurn[]): ToolTurn[];
```

New in 0.10.2. Stored tool rounds made small, for a database that keeps every question: each call's
result is replaced by its [`stubResult`](#stubresultcall-result-hadfiles) stand-in when that is
smaller, and errors and small results stay as they are. Since 0.99.17 one more result is replaced
whatever its size: a workbook result stored by an earlier version with numbered lines
(`12| Row 8: …`), as `askWithFiles` does with such a stored round, so that the model calls the tool
again if it needs it. It returns copies, and makes the same
rounds that `storeRounds: "compact"` gives, from rounds stored in full (by 0.10.1 and earlier, or
by `"full"`). A later question takes them as any stored round: the model sees that the results were
dropped to make room, and reads again what it needs. A round of a newer version, or whose `version`
is not a number, is a `TypeError`, as in `askWithFiles` (since 0.99.9).

```ts
// Shrink the stored questions of a chat once it is older than a day.
for (const turn of await turns.find({ sessionId, createdAt: { $lt: dayAgo } }).toArray()) {
  await turns.updateOne({ _id: turn._id }, { $set: { toolTurns: compactToolTurns(turn.toolTurns) } });
}
```

### `HistoryOptions`

```ts
type HistoryOptions = { fullQuestions?: number; wholeReads?: number; unplanned?: "forget" | "keep" | "send" };
```

`AskOptions.history`, and the policy [`boundHistory`](#boundhistorymessages-history) applies. New in
0.99.17.

| Field | Type | Default | What it does |
|---|---|---|---|
| `fullQuestions` | `number` | 2 when `wholeReads` is given | How many earlier questions keep their tool rounds as stored. A user turn starts a question; the question being asked is not counted. The results of older questions go back as their stand-ins: a read says which lines it showed, a search which lines it found, a whole-file read keeps the first 6,000 characters of its answer. |
| `wholeReads` | `number` | 2 when `fullQuestions` is given | How many whole-file read results of the conversation, the newest first, stay whole even in older questions: they cost many requests to make again. A read that failed, a stand-in, or a removed file's result is not counted. |
| `unplanned` | `"forget" \| "keep" \| "send"` | `"forget"` | What becomes of the history of a document that is not planned in this question; see [conversations](../guides/conversations.md). It turns no bounding on by itself. |

Each count is a whole number from 0, or `Infinity` (everything whole); another value, or a
`history` that is not an object, is a `TypeError` before any request. A pointer of a kept question
("already shown above") to a result that is now a stand-in becomes a note to call it again. The
stored rounds are planned for at their stand-ins' size, and when the request does not fit its
window, older results are shortened first: those a later read covers, then the oldest, the whole
reads kept here last.

### boundHistory(messages, history)

```ts
declare function boundHistory(messages: readonly ChatMessage[], history: HistoryOptions): ChatMessage[];
```

The conversation with [`HistoryOptions`](#historyoptions) applied, as `askWithFiles({ history })`
sends it: for an application that sends its history through `geminiToolTurns`, `openAiToolTurns`
or `anthropicToolTurns`, which take tool rounds only and cannot count questions. Each stored result
is given as a later question shows it, as the exporters show it. Pure: it does not change what it
is given. The messages it leaves as they are are the ones given, and a round it rebuilds shares its
calls' `args` with them: copy before you change what it returns. Send what it returns, and store
the conversation as it was, full. With neither count given, it returns the messages as they are.
New in 0.99.17.

```ts
const sent = boundHistory([...stored, { role: "user", text: question }], { fullQuestions: 2, wholeReads: 2 });
const turns = sent.filter((message): message is ToolTurn => message.role === "tools");
```

### pruneToolTurns(turns, liveIds)

```ts
declare function pruneToolTurns(turns: readonly ToolTurn[], liveIds: Iterable<string>): ToolTurn[];
```

Stored tool rounds with every call on a document not in `liveIds` answered by the removed stand-in,
`{ document: "salary.txt", removed: true, note: "This file is not part of the conversation any
more: …" }`: the call stays, so every round is still a call with its answer, and nothing the file
showed stays. Errors stay as they are. Write it back to storage when a file is deleted, and the
history no longer holds its text. `askWithFiles` makes the same stand-ins by itself for documents
it does not plan (`history.unplanned`). Pure: it returns copies. A round of a newer version is a
`TypeError`. New in 0.99.17.

### pruneSources(sources, liveIds)

```ts
declare function pruneSources<S extends Partial<CitedSource>>(sources: readonly S[], liveIds: Iterable<string>): Array<S | RemovedSource>;
type RemovedSource = Pick<CitedSource, "key" | "documentId" | "name" | "from" | "to" | "form"> & { removed: true };
```

The stored sources of an answer with those of files not in `liveIds` kept as their key, file and
lines, `removed: true`; their `locators`, `quote` and `candidates` are dropped (sheet names,
headings and quotes are text of the file). Stored anchors still find their key, and the chip can
say the file was removed. A source with no document keeps the candidates of files still there.
Pure. New in 0.99.17.

### assistantTurnOf(record, liveIds, mode?, options?)

```ts
declare function assistantTurnOf(record: AssistantTurnRecord, liveIds: Iterable<string>, mode?: "forget" | "keep", options?: AssistantTurnOptions): ChatTurn | undefined;
type AssistantTurnRecord = { modelText?: string; text?: string; usedDocumentIds?: readonly string[]; sources?: ReadonlyArray<Partial<CitedSource>>; anchors?: ReadonlyArray<Pick<CitationAnchor, "sources" | "status">>; toolTurns?: readonly ToolTurn[] };
type AssistantTurnOptions = { names?: Readonly<Record<string, string>> | ReadonlyMap<string, string>; sheets?: Readonly<Record<string, readonly string[]>> };
```

The assistant turn to send back for a stored question (its `modelText`, else `text`), or undefined
when it has none. New in 0.99.17.

- `"forget"` (the default, decision 3): when `usedDocumentIds` names a file not in `liveIds`, the
  turn is `[This answer is not shown: it used a file that was removed ("salary.txt").]`. Otherwise
  it carries `usedDocumentIds`, so `askWithFiles` withholds it too if it finds one of them missing.
- `"keep"`: the answer is sent, without the citations of removed files.
- The citation marks in the text: a mark of a file still there stays as the model wrote it,
  `[[budget.xlsx:Budget:Row 32]]`; a mark of a file that was removed is taken out, with the spaces
  before it. A mark that names no file is of the file of the mark before it, or of the one document
  in `usedDocumentIds`; with neither, it stays. Never guessed. Since 0.99.17 only marks are read:
  an answer stored before it cites in brackets, `(budget.xlsx L8)`, and goes back as stored, and
  the record's `sources` and `anchors` are read for file and sheet names only.
- `names`: file names by document ID for files the record does not name, removed files above all:
  keep a removed file's name with the chat. `sheets`: a workbook's sheet names, for a mark that
  names a sheet and no file.

```ts
import { assistantTurnOf, pruneToolTurns, type ChatMessage, type ChatTurn } from "llm-large-files";

// stored: the chat's questions as your database keeps them; files: its files, removed ones marked.
const live = new Set<string>(files.filter((file: { removedAt?: Date }) => !file.removedAt).map((file: { documentId: string }) => file.documentId));
const names = Object.fromEntries(files.map((file) => [file.documentId, file.name]));
const messages: ChatMessage[] = stored.flatMap((turn) => [
  { role: "user" as const, text: turn.question },
  ...pruneToolTurns(turn.toolTurns, live),
  ...[assistantTurnOf(turn, live, "forget", { names })].filter((one): one is ChatTurn => one !== undefined),
]);
```

### stubResult(call, result, hadFiles?)

```ts
declare function stubResult(call: ToolCall, result: ToolResult, hadFiles?: boolean): ToolResult | undefined;
```

A short stand-in for a tool result that is dropped from the request to make room. It keeps the
document's name, says which lines or pages the result showed so that the model can get them again,
and has `dropped: true` and a `note` that says it is a stand-in. `askWithFiles` uses it to shorten
older tool results, and for the pages in `result.toolTurns`. Set `hadFiles` (default `false`) for a
result whose files (pages) are dropped with it, however small its JSON is.

It returns `undefined` when there is nothing to gain: the result is an error, is already a
stand-in, or (without `hadFiles`) its JSON is under 700 characters, or is no larger than its
stand-in would be. That last rule is new in 0.9.0: a search counted by group, or an
`aggregate_table` result, of a few short groups came out larger as a stand-in (845 characters grew
to 1,073), and replaced the result it was meant to shorten. Otherwise, by tool:

| Tool | The stand-in keeps |
|---|---|
| `read_document` | `lines`, `total_lines`; since 0.99.17, also `pages`, `page_labels` and `section` as the result gave them, and `rows` (`"18-19"`), the workbook rows its `Row R:` lines showed. The note of a read that showed a workbook's rows says "These rows were shown to you earlier", not lines |
| `search_document` | `mode`, `query` (its first 200 characters), `total_matching_lines`, `lines_shown` (up to 60 ranges, such as `"120-180"`, the last match's among them when the search showed it); with `group_by`, `group_by`, `total_groups` and the first 30 `groups`; since 0.99.15, `partial_note`; since 0.99.17, `pages_shown` (up to 60 page ranges of a PDF), `rows_shown` (a workbook's hit rows by sheet, as `{ section?, rows }`, `rows` such as `"2-4, 9"`) and `sections_shown` (up to 10 headings of the other hits and passages: text of the document) |
| `aggregate_table` | `table`, `rows_matched`, `total_groups`, and the first 30 `groups` (with their `row_numbers` and `extreme_rows` since 0.99.17); since 0.99.17, `sheet` and `header_row`; since 0.99.15, also `coverage`, `hidden_rows_matched`, `without_hidden_rows`, `filter_active`, `date_order`, `date_filters`, `date_note`, `total_rows_left_out` and `total_rows_counted` (with their `_count`), `printed_total_check`, `numbers_stored_as_text` as its counts alone (`{ "<metric>": { "count": N } }`, without the samples), `numbers_stored_as_text_note`, `unlisted_text_numbers_note`, `formula_zeros_left_out`, `formula_zeros_note` and `tables_split` (table and line numbers and a fixed note), so that a shortened result does not look complete, keeps what the table prints as its total, still says why a sum left cells out, and still says a PDF table was read apart from the one beside it |
| `analyze_whole_document` | `parts_read`, and the first 6,000 characters of `answer`, followed by "…" when it was longer: the answer cannot be asked for again. A read that lists items (`output: "items"`): `parts_read`, `total_items`, `counts_by_label`, `unverified_items` and the first 20 `items`. Since 0.99.13 the stand-in of an incomplete read also keeps every field that says so (`parts_that_failed`, `notes_cut_short`, `notes_left_out`, `notes_only`, `answer_cut_short`, and since 0.99.15 `file_read_in_part`; for items, `parts_failed`, `parts_cut_short`, `file_read_in_part` and `more_items`, counted again against the 20 items kept), with the read's own note after the stand-in's, so a later question still knows the answer is incomplete. The stand-in of a complete read is unchanged |
| `view_pages` | `pages`, `total_pages` |
| `get_document_overview`, any other | nothing more than `document` and the note |

Guide: [your own adapter and loop](../guides/own-adapter-and-loop.md).
