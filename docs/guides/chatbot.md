# A chatbot in one page

This page is the whole integration for one kind of application, in one place: users sign in, each
has chats, a chat has uploaded files and a history kept in a database, the answers come from Gemini
on Vertex AI and stream to the browser, and the files of each chat live in a folder of their own.
It is about 190 lines of code in four files. Each part links to the guide that explains it, so
read this page first and open a guide when you need its detail.

It is also the page to hand to a coding assistant, with your answers to the questions below. The
docs come with the package, at the version you installed: `node_modules/llm-large-files/docs`.

## Before you start: what to decide

The library cannot know these. Each answer becomes a line of the code below.

| Question | What it decides | More |
|---|---|---|
| Does the model also call tools of your application? | If it does, this page is not your path: `askGemini` offers the model only the library's tools. | [Tools of your own](#when-the-model-has-tools-of-your-own) |
| Which Node runs the server? | 22.12 or later. On Node 22 install `unpdf@1`, on Node 24 and later `unpdf`. | [Getting started](../getting-started.md#install) |
| What names a user, and a chat? | The user's ID is the `owner` of every call, and `[userId, chatId]` is its `scope`. Both name folders, so they must be lowercase letters, digits, `_` and `-`: MongoDB ObjectIds and lowercase UUIDs are. | [Owners and scopes](./storage.md#owners-and-scopes) |
| Where do the files live, and how many servers read them? | One folder (`DOCUMENTS_DIR`), on a volume that every server mounts. A scheduled job sweeps it, not the servers. | [A shared store](./deployment.md#a-shared-store) |
| Which Vertex AI project, location and model, and how does the server get credentials? | The arguments of `vertexAi()`. A second, cheaper model can do the searching. | [Gemini and Vertex AI](./vertex-and-gemini.md#vertex-ai) |
| Where is the history kept? | One record for each question, with its tool rounds in full, apart from the chat's record: the rounds of one question can be large. | [Conversations](./conversations.md#storing-a-conversation-and-asking-the-next-question) |
| Which files do users upload? | `jszip` for DOCX, PPTX and XLSX, `unpdf` for PDF, `@cantoo/pdf-lib` and `keepOriginals: ["pdf"]` to let the model look at the pages of a PDF. | [PDFs and other formats](./pdfs.md) |
| How do your users write dates, 03/04/2026 for 3 April or for March 4? | Day first is the default. For users in the United States, `dateOrder: "month-first"` in `createLargeFiles`: a column whose cells show the order is read that way either way. | [Dates](../reference/tools.md#dates) |
| Do you trust the uploads? | If not, read them in child processes: `createIsolatedExtractors`. | [Security](../security.md#uploads) |
| How long is a file kept? | 72 hours by default (`ttlMs`). With `touchOnUse: true`, as below, from its last use; without it, from the upload. | [Expiry from the last use](./storage.md#expiry-from-the-last-use) |
| What may one question cost? | The limits of a question, and its usage, which you count for each user. | [Costs and limits](./costs-and-limits.md) |
| Do users see the citations, "(report.docx L188-L200)"? | If not, `showCitations: false`: the model still cites, the page gets the answer without them, and `result.citations.cited` keeps them for a list of sources. | [Citations the user does not see](../reference/ask.md#citations-the-user-does-not-see) |

## 1. Install

```bash
npm install llm-large-files google-auth-library jszip unpdf @cantoo/pdf-lib   # Node 24 and later
npm install llm-large-files google-auth-library jszip unpdf@1 @cantoo/pdf-lib # Node 22
```

The samples also use `express` and `mongodb`, as your application does already.

## 2. The library and the model

Made once, when the server starts, and shared by every request.

```ts
// large-files.ts
import { GoogleAuth } from "google-auth-library";
import { createLargeFiles, FileDocumentStore } from "llm-large-files";
import { vertexAi } from "llm-large-files/gemini";

export const DOCUMENTS_DIR = process.env.DOCUMENTS_DIR!; // a volume that every server mounts

// The text of a chat's files is kept in <DOCUMENTS_DIR>/<user>/<chat>/.llm-large-files/.
export const files = createLargeFiles({
  store: new FileDocumentStore(DOCUMENTS_DIR, { scopes: { depth: 2 } }),
  requireScope: true, // every call names its chat; that it names its owner is the default
  maxConcurrentModelRequests: Number(process.env.MODEL_REQUESTS_AT_ONCE ?? 6), // this server's share of the model's quota
});

const auth = new GoogleAuth({ scopes: "https://www.googleapis.com/auth/cloud-platform" });
export const endpoint = vertexAi({
  project: process.env.GOOGLE_CLOUD_PROJECT!,
  location: process.env.VERTEX_LOCATION ?? "global",
  model: process.env.GEMINI_MODEL ?? "gemini-3.8-flash", // writes the answer
  explorerModel: process.env.GEMINI_EXPLORER_MODEL,      // optional: a cheaper model that searches and reads
  accessToken: async ({ refresh }) => { // asked for on each request
    const client = await auth.getClient();
    if (refresh) client.setCredentials({ ...client.credentials, expiry_date: 1 }); // after a 401: the cached token was refused
    return (await client.getAccessToken()).token!;
  },
});
```

- With `scopes`, a document of one chat is not found from another chat, even by its ID, and
  deleting a chat's folder deletes its files
  ([Files in a folder per user or per chat](./storage.md#files-in-a-folder-per-user-or-per-chat)).
- The budget assumes a window of 1,000,000 tokens and requests of 10 MB. For a smaller model, set
  `budget.contextTokens` ([Costs and limits](./costs-and-limits.md#the-budget)).
- Tokens, a token the server refused, and quotas on Vertex AI:
  [Gemini and Vertex AI](./vertex-and-gemini.md#access-tokens-for-vertex-ai).
- `maxConcurrentModelRequests` (new in 0.99.17): every model request of every question of this
  server waits for a turn, chat requests and the parts of whole-file reads alike, and the questions
  are served in turn, so a light question is not stuck behind two heavy ones. Set it to the
  provider's requests at once for the model, divided by the number of servers
  ([Model requests at once](./deployment.md#model-requests-at-once)).
- These servers do not sweep expired documents: a scheduled job does, in step 6.
- Dates such as 03/04/2026 are read day first when no cell of the file shows the order. For users
  who write month first, add `dateOrder: "month-first"` to `createLargeFiles`; a file whose order
  you know can be uploaded with its own (`ingest({ dateOrder })`)
  ([Dates](../reference/tools.md#dates)).

## 3. Chats and their history

Your database keeps the chats. The library needs three things from it: a check that a chat is the
user's, the files of the chat with their names, and the earlier questions of the chat, each with
its tool rounds.

```ts
// chats.ts
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { MongoClient } from "mongodb";
import { assistantTurnOf, isSafeScopeSegment, pruneSources, pruneToolTurns, type AskResult, type ChatTurn, type CitationAnchor, type CitedSource, type DocumentScope, type RemovedSource, type ToolTurn, type UsageTotals } from "llm-large-files";
import { DOCUMENTS_DIR } from "./large-files.js";

type ChatRecord = { _id: string; userId: string };
/** A file of a chat: its document ID and name, kept after the file expires or is deleted (`removedAt`). */
type FileRecord = { _id: string; chatId: string; name: string; removedAt?: Date };
/** One question of a chat. Kept apart from the chat: the tool rounds of one question can be megabytes. */
type TurnRecord = {
  chatId: string;
  question: string;
  attachments?: string[]; // the files uploaded with this question
  toolTurns: ToolTurn[]; // in full: the library makes those of older questions small (`history`)
  text?: string; // the answer as the page showed it
  modelText?: string; // the answer as the model wrote it: sent back as its turn
  anchors?: CitationAnchor[]; // where each chip goes in `text`
  sources?: Array<Omit<CitedSource, "quote"> | RemovedSource>; // what each chip opens, without quotes: hover text is read live
  usedDocumentIds: string[]; // the files the answer used (`result.usedDocumentIds`)
  finish?: AskResult["finish"];
  usage: UsageTotals;
  createdAt: Date;
};

const db = new MongoClient(process.env.MONGODB_URI!).db("chat");
const chats = db.collection<ChatRecord>("chats");
const chatFiles = db.collection<FileRecord>("files");
const turns = db.collection<TurnRecord>("turns");

/** The scope of a chat. It is also its folder: <DOCUMENTS_DIR>/<userId>/<chatId>. */
export function scopeOf(userId: string, chatId: string): DocumentScope {
  // For IDs in mixed case or other letters, pass hashedScopeSegment(id) for each, here and nowhere else.
  if (!isSafeScopeSegment(userId) || !isSafeScopeSegment(chatId)) throw new TypeError("The user or chat ID cannot name a folder.");
  return [userId, chatId];
}

export async function createChat(userId: string, chatId: string): Promise<void> {
  // The folder first: the store never makes a chat's folder, so an upload into a chat that has
  // none fails, as it must for a chat that was deleted.
  await mkdir(path.join(DOCUMENTS_DIR, ...scopeOf(userId, chatId)), { recursive: true, mode: 0o700 });
  await chats.insertOne({ _id: chatId, userId });
}

export async function isChatOf(userId: string, chatId: string): Promise<boolean> {
  return (await chats.countDocuments({ _id: chatId, userId })) === 1;
}

/** The files of a chat by ID: also those that expired or were deleted (`removedAt`), so their names stay known. */
export async function filesOf(chatId: string): Promise<Map<string, FileRecord>> {
  return new Map((await chatFiles.find({ chatId }).toArray()).map((file) => [file._id, file]));
}

export async function keepFile(chatId: string, id: string, name: string): Promise<void> {
  await chatFiles.insertOne({ _id: id, chatId, name });
}

/**
 * Files that expired or were deleted: kept by name, and their text taken out of the stored
 * questions (the calls that read them become stand-ins, their sources keep only key and lines).
 * The answers' own words stay, as the page shows them.
 */
export async function markRemoved(chatId: string, ids: string[]): Promise<void> {
  await chatFiles.updateMany({ _id: { $in: ids }, chatId }, { $set: { removedAt: new Date() } });
  const live = new Set<string>((await chatFiles.find({ chatId, removedAt: { $exists: false } }).toArray()).map((file) => file._id));
  for (const turn of await turns.find({ chatId }).toArray()) {
    await turns.updateOne({ _id: turn._id }, { $set: { toolTurns: pruneToolTurns(turn.toolTurns, live), ...(turn.sources ? { sources: pruneSources(turn.sources, live) } : {}) } });
  }
}

/**
 * The messages of the next question: each earlier question with the files uploaded with it, its
 * tool rounds, then its answer. `live` holds the IDs of the chat's files that are still there;
 * `names` the names of all of them, removed ones too.
 */
export async function historyOf(chatId: string, question: ChatTurn, live: ReadonlySet<string>, names: ReadonlyMap<string, string>): Promise<Array<ChatTurn | ToolTurn>> {
  const earlier = await turns.find({ chatId }).sort({ createdAt: 1 }).toArray();
  return [
    ...earlier.flatMap((turn): Array<ChatTurn | ToolTurn> => {
      const answer = assistantTurnOf(turn, live, "forget", { names }); // undefined when there was no answer
      return [
        { role: "user", text: turn.question, ...(turn.attachments ? { attachments: turn.attachments } : {}) },
        ...pruneToolTurns(turn.toolTurns, live), // what removed files showed is not sent again
        ...(answer ? [answer] : []),
      ];
    }),
    question,
  ];
}

export async function saveTurn(chatId: string, turn: Omit<TurnRecord, "chatId" | "createdAt">): Promise<void> {
  await turns.insertOne({ ...turn, chatId, createdAt: new Date() });
}

/** Deletes a chat: its records first, then its folder, with every file in it. */
export async function deleteChat(userId: string, chatId: string): Promise<void> {
  if (!(await isChatOf(userId, chatId))) return;
  await turns.deleteMany({ chatId });
  await chatFiles.deleteMany({ chatId });
  await chats.deleteOne({ _id: chatId, userId });
  await rm(path.join(DOCUMENTS_DIR, ...scopeOf(userId, chatId)), { recursive: true, force: true, maxRetries: 5 });
}
```

- Keep `toolTurns` in full with each question and send them back in their place. A follow-up
  question then reads what was found before, and often needs no new search
  ([Conversations](./conversations.md)).
- `historyOf` sends every round in full, and the question passes `history: { fullQuestions: 2,
  wholeReads: 2 }` (step 5, new in 0.99.17): the library sends the rounds of the last two
  questions whole and older ones as stand-ins with the lines or pages they showed, a search's query
  and count, and keeps the two newest whole-file reads' answers whole. `storeRounds: "compact"`
  would cut every stored whole-file read's answer to 6,000 characters for good, the last two
  questions' too ([Keeping the history inside the window](./conversations.md#what-your-application-does)).
  On a scripted chat of 15 questions over one log, with a whole-file read every third question,
  the first request of question 15 is 1.55 times question 3's (5.96 times with every round sent
  whole), and the 15 questions cost 0.45 of sending every round; with reads only, 0.90 times and
  0.37 (measured offline, `test/gate15.test.ts`).
- Show `text`, and send the model's own words back as the assistant's turn: `assistantTurnOf`
  (new in 0.99.17) gives `modelText` with each citation mark of a file still there as the model
  wrote it ("[[sales.xlsx:Sales:Row 8]]"), and the marks of a file that was removed taken out. With
  `citationMarkers: "remove"`, `text` and `modelText` differ: the page gets the answer without its
  marks, and the model gets its own words with them. An answer stored before 0.99.17 cites in
  brackets, "(sales.xlsx L12)": it goes back as stored.
- Keep `anchors` and `sources` with the turn (new in 0.99.14), so that a chat opened again draws
  its chips. Keep the sources without their quotes: a page reads the cited lines when it shows a
  hover card (step 5), so a file that was deleted since reads "file removed" instead of showing
  text the chat no longer has.
- An answer that is not one (`answered: false`) is not kept as the assistant's turn: the model
  would read your error message as its own words.
- The chat keeps the ID and name of each of its files (`keepFile` and `markRemoved`, called by the
  upload handlers in step 4). `files.list` no longer lists a file once it expires or is deleted,
  and the page must still be able to name it; so must `assistantTurnOf`, to take out the citations
  of a removed file.
- A file that expired or was deleted leaves the history (decision 3 of 0.99.17): each call that
  read it is sent as a short stand-in that says the file is not part of the conversation any more
  (`pruneToolTurns`; `askWithFiles` does the same for any file not in `documentIds`), and each
  answer that used it (`usedDocumentIds`: what it was shown and what it cites) is sent as
  "[This answer is not shown: it used a file that was removed ("salary.txt").]". The page keeps
  every bubble as it was. An answer that repeats a removed file's figure from the history without
  citing it is not caught.

## 4. Uploads

The browser posts the raw file, with the chat in a header. `currentUserId` stands for your sign-in:
it returns the user's ID, or `undefined`.

```ts
// server.ts, first half
import express from "express";
import { createDocumentHandlers } from "llm-large-files/node";
import { isChatOf, keepFile, markRemoved, scopeOf } from "./chats.js";
import { files } from "./large-files.js";

export const app = express();

const documents = createDocumentHandlers(files, {
  getOwner: (request) => currentUserId(request), // undefined is answered 401 "Sign in first."
  getScope: async (request) => {
    const userId = currentUserId(request)!;
    const chatId = String(request.headers["x-chat-id"] ?? "");
    if (!(await isChatOf(userId, chatId))) throw Object.assign(new Error("This chat no longer exists."), { status: 404 });
    return scopeOf(userId, chatId);
  },
  refuseCrossSite: true, // a page of another site cannot upload into a chat, or delete from it
  onUploaded: (document, { scope }) => keepFile(scope![1], document.id, document.name), // scope is [userId, chatId]
  onRemoved: (id, { scope }) => markRemoved(scope![1], [id]), // the user removed it: no notice needed
  // The cited lines for a chip's hover card. null shows them as stored; if your questions pass an
  // onToolResult that masks what the model gets, pass the same function here. Required for the route.
  preview: { onPreview: null },
});

app.post("/api/documents", documents.upload); // before any body parser: the body is the file
app.get("/api/documents", documents.list); // the files of the chat, for its panel
app.get("/api/documents/:id/lines", (req, res) => documents.preview!(req, res, req.params.id)); // ?from=12&to=14&version=…
app.delete("/api/documents/:id", (req, res) => documents.remove(req, res, req.params.id));
```

```ts
// In the browser. `file` comes from an <input type="file">.
const response = await fetch("/api/documents", {
  method: "POST",
  headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(file.name), "X-Chat-Id": chatId },
  body: file,
});
const uploaded = await response.json(); // 201: { id, name, format, lines, estimatedTokens, expiresAt, … }; otherwise { error, category, code? }
```

- `refuseCrossSite: true` (new in 0.99.13) answers 403 to an upload or a delete that a page of
  another site made the user's browser send, before anything is read. A request with neither
  `Sec-Fetch-Site` nor `Origin` (curl, a server) is let through. Behind a proxy that changes `Host`
  without `X-Forwarded-Host`, list your site in `allowedOrigins`
  ([Security](../security.md#uploads-from-another-sites-page)).
- An error body has a `category` besides `error`, and a `code` when there is one (since 0.99.13):
  a page in another language words the error from them.
- Every status, multipart forms, progress of a long upload, and saving the uploaded file itself in
  the chat's folder: [Web app](./web-app.md#uploads-with-createdocumenthandlers).
- The preview route (new in 0.99.14) answers a chip's hover card: the cited lines (at most 50 lines
  and 8 KB), `404` alike for a file that is gone, another user's or another chat's, and `409` with
  no text when the file was replaced since the answer (`version`). It needs an explicit `onPreview`:
  pass the function you give `onToolResult`, so a preview never shows what the model was not shown
  ([Security](../security.md#quotes-and-previews)).

## 5. Questions

One route takes a question and answers with Server-Sent Events: each tool call as it runs, the text
as it is written, then `run.finish` or `run.error`.

```ts
// server.ts, second half
import { eventStream, partialResultOf, type AskEvent, type AskResult } from "llm-large-files";
import { askGemini } from "llm-large-files/gemini";
import { sseMessageOf, writeSseEvents } from "llm-large-files/node";
import { filesOf, historyOf, markRemoved, saveTurn } from "./chats.js";
import { endpoint } from "./large-files.js";

/** POST /api/chat with { chatId, question, attachments? }: attachments are the IDs uploaded with this message. */
app.post("/api/chat", express.json(), async (req, res) => {
  // What can be refused is refused before the stream starts, with a status.
  const userId = currentUserId(req);
  if (!userId) return void res.status(401).json({ error: "Sign in first." });
  const { chatId, question, attachments } = (req.body ?? {}) as { chatId?: unknown; question?: unknown; attachments?: unknown };
  if (typeof chatId !== "string" || typeof question !== "string" || !question.trim()) {
    return void res.status(400).json({ error: "Send a chatId and a question." });
  }
  if (!(await isChatOf(userId, chatId))) return void res.status(404).json({ error: "No such chat." });

  const scope = scopeOf(userId, chatId);
  // The chat's own list still names the files that are gone; files.list has only those still there.
  const [kept, live] = await Promise.all([filesOf(chatId), files.list({ owner: userId, scope })]);
  const names = new Map([...kept.values()].map((file) => [file._id, file.name]));
  const documentIds = [...kept.values()].filter((file) => !file.removedAt).map((file) => file._id); // every file of the chat, on every question
  // Only files of this chat: the page says which it uploaded with the message.
  const uploaded = Array.isArray(attachments) ? attachments.filter((id): id is string => typeof id === "string" && documentIds.includes(id)) : [];
  const messages = await historyOf(chatId, { role: "user", text: question, ...(uploaded.length ? { attachments: uploaded } : {}) }, new Set(live.map((document) => document.id)), names);

  const stream = eventStream<AskEvent, AskResult>(
    (onEvent, signal) => askGemini({
      files,
      endpoint,
      owner: userId,
      scope,
      documentIds,
      onMissingDocuments: "drop", // a file that expired or was deleted is left out, with a notice
      touchOnUse: true, // a file the chat still uses is kept: see step 6
      citationMarkers: "remove", // line citations become chips: see below
      history: { fullQuestions: 2, wholeReads: 2 }, // older questions' rounds go as stand-ins: see step 3
      remarks: "hide", // "I'll check again…" before a tool call leaves the answer: see below
      limits: { answerWithinMs: 60_000 }, // near a minute, the answer is written from what was found
      messages,
      streamText: true,
      onEvent,
      signal, // aborts at the deadline, or when the browser goes away
    }),
    { signal: AbortSignal.timeout(15 * 60 * 1000) },
  );
  // The notice of files that are gone has their IDs: the page gets their names too.
  const map = (event: AskEvent) =>
    event.type === "notice" && event.code === "documents_missing"
      ? { ...sseMessageOf(event), data: { ...event, names: (event.documentIds ?? []).map((id) => kept.get(id)?.name ?? "a file") } }
      : sseMessageOf(event);
  await writeSseEvents(res, stream, { end: false, map }); // the response stays open until the question is kept

  // The tool rounds come from the result, never from the events. A question that failed or was
  // stopped keeps what it read too, so that asking again need not search again.
  const result = await stream.result.catch((error: unknown) => {
    console.error("A question failed or was stopped", error); // the provider's own words: for your log, not for the page
    return partialResultOf(error);
  });
  if (result) {
    await saveTurn(chatId, {
      question,
      ...(uploaded.length ? { attachments: uploaded } : {}),
      toolTurns: result.toolTurns,
      ...(result.answered ? { text: result.text, modelText: result.modelText, anchors: result.anchors, sources: result.sources?.map(({ quote: _quote, ...source }) => source) } : {}),
      usedDocumentIds: result.usedDocumentIds ?? [],
      ...(result.finish !== undefined ? { finish: result.finish } : {}),
      usage: result.usage,
    }).catch((error: unknown) => console.error("could not keep the question", error));
    // The page has named them: they are kept by name, and their text leaves the stored questions.
    if (result.missing) await markRemoved(chatId, result.missing).catch((error: unknown) => console.error("could not mark the files that are gone", error));
  }
  if (!res.writableEnded) res.end();
});
```

- The page sends the IDs of the files it uploaded with the message as `attachments` (new in
  0.99.17). That turn then starts with `[Attached with this message: "invoice.txt"]`, so "the file
  I just uploaded" has an answer; the files' text stays where it is. Once such a file is removed,
  the line says it is no longer available, which changes that turn: one miss of the prompt cache
  from there, as the removed file's stand-ins cause anyway. So does a second upload of the same
  name: the older turn's line then adds the first file's `document_id`.
- `remarks: "hide"` (new in 0.99.17): text the model writes before it calls a tool ("יש 51
  שגיאות… אבדוק שוב.") is shown as it streams, then taken back when the request ends, with a
  `remark` notice that has `discardText` and `keepChars`; `text` and `modelText` hold the answer
  alone, so the history does not carry an unchecked claim. The page handles it by the field
  ([Taking text back](./errors-and-reliability.md#taking-text-back-discardtext)).
- `limits.answerWithinMs` (new in 0.99.17) is a soft deadline: past three quarters of it no tool
  turn, whole-file read or part read starts, a read answers from the notes it has and names the
  parts it did not read, and the answer is written. The stream's `AbortSignal.timeout` stays the
  hard limit.
- `result.usedDocumentIds` (new in 0.99.17) is what the answer was shown, files sent whole
  included, and what it cites. Kept with the turn, it is what `assistantTurnOf` withholds the
  answer by. A turn stored by an earlier version of this guide holds every file of the chat there:
  it only withholds more.

The page reads the events and shows them:

| Event | Show |
|---|---|
| `tool.start`, `tool.end` | What the model is doing: `label`, then `step` ("Search app.log (exact) for “timeout” — 12 matching lines"). |
| `text` | The answer, growing: add each `delta`. |
| `citation` | A chip (new in 0.99.14): at `anchor.at` in the text shown so far, opening `sources` (the file, and a sheet and row, a page, a slide or a clause). See "Chips" below. |
| `notice` | Most codes need nothing. `documents_missing`: files of the chat that expired or were deleted, which the question was answered without: show `names` ("contract.txt is no longer available"). `read_incomplete` (new in 0.99.13): a whole-file read could not read some of its parts, and the model was told to say its answer is incomplete. Any notice with `discardText` (`remark`, new in 0.99.17): keep the first `keepChars` characters of the text shown (UTF-16 code units, as JavaScript counts; all of it gone when there is no `keepChars`) and drop the chips of its `requestId`. |
| `run.finish` | The end. `result.answered` is `false` when no answer came: show your own message. |
| `run.error` | `error.message`, which is safe to show, or your own words for `error.kind`. |

- The code of a page that reads these events, a Stop button, and a question sent again after a
  broken connection: [Web app](./web-app.md#reading-the-events-in-the-browser).
- Show labels and steps as plain text, never as markdown or HTML: they quote the model's words,
  which a file can steer.
- With `citationMarkers: "remove"`, an answer made only of citations comes as the lines in
  words ("line 8", "שורה 8") in the `text` events, with a `citations_only` notice (new in 0.99.13):
  the page needs nothing more.
- The model answers in the language of the question. The labels, the steps and the notices are
  English unless the question is given a pack: `texts: hebrewTexts` writes them in Hebrew (new in
  0.99.18), and a pack of your own writes them in any language
  ([the words of events](../reference/events.md#the-words-of-events-uitexts)). The error messages
  are not part of the pack: show your own words for each kind of error. The messages of a chatbot
  for Hebrew speakers are in
  [Errors and reliability](./errors-and-reliability.md#your-users-words-errorinfoof).

### Chips

With `citationMarkers: "remove"` (new in 0.99.14) the model cites with its marks
(`[[report.docx:L12]]`, since 0.99.17), the marks leave the text, and each one leaves a chip: `result.anchors` says where it goes in `text`, and
`result.sources` what it opens. A `citation` event brings each one while the answer streams, and
`run.finish` brings them all, so a page that joined late, or opened the chat again, draws the same
chips.

```ts
// In the browser: a chip after the text it cites. `describeLocator` gives "גיליון לקוחות · שורה 8".
import { describeLocator, type CitationAnchor, type CitedSource } from "llm-large-files/client";

function chip(anchor: CitationAnchor, sources: Map<string, CitedSource>): HTMLElement {
  const source = sources.get(anchor.sources[0]!)!;
  // A source of a file removed since (`removed: true`, kept so by markRemoved) has no place left.
  const place = source.removed ? "הקובץ הוסר" : describeLocator(source.locators[0]!, "he");
  const button = document.createElement("button");
  button.className = "chip"; // CSS: user-select: none, so a copied answer has no chip numbers in it
  const isolated = document.createElement("bdi"); // keeps the chip's own direction in a Hebrew sentence
  isolated.textContent = String(anchor.label);
  button.append(isolated);
  button.setAttribute("aria-label", `מקור: ${[source.name, place].filter(Boolean).join(", ")}`);
  return button;
}
```

- Put each chip in a `<bdi>`, give it an accessible name that says the source, and never put a bare
  number next to a number of the answer: "30 ש״ח 1" reads as a price. A chip label is its
  `anchor.label`, 1 for the first chip of the answer.
- `user-select: none` keeps the chips out of a copy; a copy handler can add the sources as
  footnotes.
- The hover card reads the cited lines from the preview route of step 4 with
  `fetchSourceLines(source, { url })` (new in 0.99.19), which asks for the source's `lines` and
  `version` and gives each answer as a state: the lines, `"removed"` for a `404`, `"changed"` for
  a `409`. Ask for `source.lines`, not `from` and `to`: for a row of a workbook the row's number
  is not its line's, and a card that asked by `from` and `to` showed another row. Show the lines
  with `dir="auto"`.
- The whole page in React (a chip inside rendered Markdown, the card, the list of sources) is in
  [Chips and hover cards](./chips.md), with the helpers that cut the answer into text and chips
  (`tokenPieces`, `answerPieces`), word a card (`sourceCard`) and list the sources (`sourcesList`).
- A source of a whole-file read may name lines the model saw only through the read's notes
  (`seen: "noted"`): the preview shows the lines themselves.
- For a page that renders Markdown, `citationMarkers: "token"` puts `⟦1⟧` at each chip's place in
  the text, which survives trimming; `insertCitationTokens` makes the same text from the anchors.

### A chat with files as knowledge, and no chips

A chat where the files are background, such as a group chat that answers from a shared handbook,
may show no chip and no preview. Ask with `sources: "off"` (new in 0.99.14): the text is as with
`citationMarkers: "remove"`, no `citation` event is sent, and `anchors` and `sources` are empty in
the result, so no event and no SSE message carries a file name, a sheet and row, or a quote of a
source. The model is asked as it always is.

```ts
// server.ts: the route of a group chat. A preview is refused for its files.
import { askGemini } from "llm-large-files/gemini";
import { createDocumentHandlers } from "llm-large-files/node";

const groupDocuments = createDocumentHandlers(files, {
  getOwner: (request) => currentUserId(request),
  getScope: async (request) => groupScopeOf(request),
  // The lines of a group chat's files are never previewed: every preview is refused (403, no text).
  preview: { onPreview: () => ({ reject: "This chat shows no sources." }) },
});

const result = await askGemini({ files, endpoint, owner, scope, documentIds, messages, sources: "off" });
```

- `result.citations` keeps its meaning, for checks on your server, and `modelText` is the model's
  own text as always.
- The model is not told to keep file names out of its words: a line in your own `system` text can
  ask it to.
- The simplest way to refuse previews is not to mount the preview route for those chats; the
  refusing hook above serves a route that both kinds of chat share.

## 6. Deleting and expiry

- **A chat.** `deleteChat` above removes the records, then the folder. An upload that arrives after
  that is answered `404`, and writes nothing.
- **A file.** The `DELETE` route of step 4. `onRemoved` takes it off the chat's list.
- **Expiry.** With `touchOnUse` (new in 0.99.13), a question touches its files (here, every file of the chat) once
  less than half of their 72 hours is left, so a file is kept 36 to 72 hours past the chat's last
  question. A file that expired, or was deleted other than by the route, is left out of the next
  question with a `documents_missing` notice, which the page shows by name. The chat then forgets
  it, and its calls stay out of the history
  ([Documents that are gone](./conversations.md#documents-that-are-gone)).
- **The sweep.** An expired document is never read, but its files stay on the volume until a sweep
  removes them. Run the sweep from a scheduled job (a Kubernetes CronJob, cron), not from the servers
  that answer users: on every server, each would list every chat's folder
  ([Sweeping expired documents](./deployment.md#sweeping-expired-documents)).

```ts
// sweep.ts: run every hour by a scheduled job.
import { files } from "./large-files.js";

// The metadata of each document it removed (since 0.99.18: how many), with its scope, [userId, sessionId].
const removed = await files.sweep();
console.log(`Removed ${removed.length} expired documents.`);
```

The list is there for what your application keeps of a file: with it the job can mark the file
removed in the chat (`markRemoved(document.scope[1], [document.id])`) before a question finds it
missing, and delete an upload you keep beside the store
([Sweeping expired documents](./deployment.md#sweeping-expired-documents)).

## When the model has tools of your own

`askGemini` and `askWithFiles` run the whole loop, and offer the model only the library's tools.
If your chatbot's model also calls tools of the application in the same question (a search of your
knowledge base, a look-up in your database), keep your own loop and add the documents to it:
`files.prepare()` gives the text and the instruction for the request, and `files.tools()` gives
the tool declarations, next to which you declare yours, and runs the library's calls. Steps 2 to 4
of this page stay as they are; step 5 becomes your loop
([Your own adapter and loop](./own-adapter-and-loop.md#your-own-loop)).

## Before production

- **Uploads you do not trust** are read in child processes with a memory limit:
  `createLargeFiles({ extractors: createIsolatedExtractors().extractors, … })`
  ([Security](../security.md#uploads)).
- **Memory.** Size the server for the files it reads at once
  ([Deployment](./deployment.md#memory-on-each-server)).
- **Proxies.** A proxy between the browser and the server must not buffer the stream, and must wait
  longer than a question takes ([Deployment](./deployment.md#streamed-answers-behind-proxies)).
- **Cost.** Every question has a ceiling on its input tokens by default. Set your own, and count
  `result.usage` for each user ([Costs and limits](./costs-and-limits.md#the-limits-of-a-question)).
- **Errors.** What each failure means and what to tell the user
  ([Errors and reliability](./errors-and-reliability.md)).
- **Tests.** The same routes with a scripted model, without a key ([Testing](./testing.md)).
