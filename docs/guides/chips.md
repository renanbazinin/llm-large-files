# Chips and hover cards

An answer with a small numbered chip after each claim, a card that opens on the chip with the
file, the place in it and the cited lines, and a list of sources under the answer. This page has
all of it for a React page that renders the answer as Markdown, in three files' worth of code.
The helpers are in `llm-large-files/client` (new in 0.99.19), and hold no component and no CSS:
the look is yours.

| Part | Who does it |
|---|---|
| The model cites with marks, and each mark becomes a chip with its sources | The library, on your server |
| Where each chip goes in the text, what a card says, which lines it reads | The helpers of `llm-large-files/client` |
| The chip, the card, the list: elements, styles, hover or tap | Your page (the code below) |

## 1. The server: ask with tokens

Ask with `citationMarkers: "token"`. The marks the model writes leave the text, and `⟦1⟧`, `⟦2⟧`
stand where they were: plain characters that a Markdown renderer leaves alone. The chips and their
sources come in `citation` events while the answer streams, and all of them in the result.

```ts
// server.ts: the route of a chat. `files`, `endpoint`, `session` and `response` are your own.
import { askGemini } from "llm-large-files/gemini";

const result = await askGemini({
  files, endpoint, owner: session.userId, documentIds: session.documentIds, messages: session.messages,
  citationMarkers: "token",
  onEvent: (event) => events.push(event), // sent to the page by writeSseEvents, as in the web-app guide
});
// What the chat keeps of the question: the text shown, with its tokens; the chips and what they
// open (without the quotes, which stay on the server); and the model's own text, for the history.
session.stored.push({ text: result.text, anchors: result.anchors, sources: result.sources?.map(({ quote: _quote, ...source }) => source), modelText: result.modelText });
```

- **Send `modelText` back as the assistant turn, not `text`.** `text` is what the user saw. A
  model that reads its own earlier answers without their marks stops writing marks: in a live
  probe, an answer after such a history cited in backticks with no brackets, and had no chip.
- **Mount the preview route** (`createDocumentHandlers(files, { preview: { onPreview } })`,
  [A chatbot in one page](./chatbot.md)): the card reads the cited lines from it, and your server
  checks on each read that the user may see the file.

## 2. The page, in React

React 19 and `react-markdown` 10. The Markdown renderer gives the text of the answer in pieces; a
small plugin turns each token of a piece into an element, and that element is drawn as a chip.

```tsx
// answer.tsx: runs in the browser.
import { useEffect, useMemo, useState } from "react";
import Markdown, { type Components } from "react-markdown";
import { fetchSourceLines, sourceCard, sourcesList, tokenPieces, type AnswerCitation, type CitedSource, type SourceLines } from "llm-large-files/client";

type Language = "he" | "en";
/** Where your server mounted the preview route for a document. */
const linesUrl = (documentId: string) => `/api/documents/${encodeURIComponent(documentId)}/lines`;

/** The page's own words: the library gives states, not sentences. */
const WORDS = {
  en: { sources: "Sources", file: "a file", wholeFile: "the whole file", notShown: "The model did not read these lines in this answer.", removed: "This file was removed.", ambiguous: "The place is not certain.", unresolved: "The place could not be found.", changed: "The file was replaced since this answer.", refused: "The lines cannot be shown.", unavailable: "The lines could not be loaded.", loading: "Loading…" },
  he: { sources: "מקורות", file: "קובץ", wholeFile: "הקובץ כולו", notShown: "המודל לא קרא את השורות האלה בתשובה הזו.", removed: "הקובץ הוסר.", ambiguous: "המקום אינו ודאי.", unresolved: "המקום לא נמצא.", changed: "הקובץ הוחלף מאז התשובה.", refused: "אי אפשר להציג את השורות.", unavailable: "טעינת השורות נכשלה.", loading: "טוען…" },
};

/**
 * A rehype plugin: each ⟦n⟧ of the rendered text becomes a <cite-chip label="n"> element. Put it
 * after a sanitizer (rehype-sanitize) in `rehypePlugins`, or the sanitizer removes the element.
 */
function chipElements() {
  const visit = (node: { children?: any[] }): void => {
    if (!Array.isArray(node.children)) return;
    node.children = node.children.flatMap((child) => {
      if (child.type === "element") visit(child);
      if (child.type !== "text") return [child];
      return tokenPieces(child.value).map((piece) => ("text" in piece
        ? { type: "text", value: piece.text }
        : { type: "element", tagName: "cite-chip", properties: { label: piece.label }, children: [] }));
    });
  };
  return (tree: { children?: any[] }) => visit(tree);
}

/** One source of a card: the file, the place, a note when the place is not sure, and the cited lines. */
function SourceView({ source, language }: { source: CitedSource; language: Language }) {
  const words = WORDS[language];
  const card = sourceCard(source, language);
  const [lines, setLines] = useState<SourceLines>();
  useEffect(() => {
    const stop = new AbortController();
    // The route checks the user: send the page's cookies. A card that closes stops the request.
    fetchSourceLines(source, { url: linesUrl, init: { credentials: "include" }, signal: stop.signal }).then(setLines, () => undefined);
    return () => stop.abort();
  }, [source.key, source.version]);
  const note = card.state !== "ok" ? words[card.state] : !card.shown ? words.notShown : undefined;
  return (
    <span className="source">
      <strong dir="auto">{card.title || words.file}</strong>
      {card.place ? <span className="place" dir="auto">{card.place}</span> : null}
      {note ? <em className="note">{note}</em> : null}
      {lines === undefined ? <span className="note">{words.loading}</span> : null}
      {lines?.state === "lines" ? (
        <span className="lines" dir="auto">
          {lines.lines.map((line) => <span key={line.n} className="line">{line.text}</span>)}
          {lines.truncated ? <span className="line">…</span> : null}
        </span>
      ) : null}
      {lines && lines.state !== "lines" && lines.state !== "none" ? <em className="note">{words[lines.state]}</em> : null}
    </span>
  );
}

/** A chip: its number, and a card with each source it opens, on hover, focus or tap. */
function Chip({ label, citation, language }: { label: number; citation: AnswerCitation | undefined; language: Language }) {
  // The side the card opens to: away from the nearer edge of the window, so it is never cut.
  const [open, setOpen] = useState<false | "left" | "right">(false);
  const sideOf = (element: HTMLElement) => (element.getBoundingClientRect().left > window.innerWidth / 2 ? "right" : "left");
  const names = citation?.sources.map((source) => sourceCard(source, language).label).filter(Boolean).join("; ");
  return (
    <span className="chip-wrap" onMouseEnter={(event) => setOpen(sideOf(event.currentTarget))} onMouseLeave={() => setOpen(false)}>
      <button type="button" className="chip" aria-expanded={open !== false} aria-label={`${WORDS[language].sources}: ${names || label}`} onClick={(event) => { const side = sideOf(event.currentTarget); setOpen((was) => (was ? false : side)); }} onBlur={() => setOpen(false)}>
        <bdi>{label}</bdi>
      </button>
      {/* While an answer streams, a token comes before its chip's event: the number shows, and the card once the chip is known. */}
      {open && citation ? (
        <span className={`chip-card chip-card-${open}`} role="tooltip">
          {citation.sources.map((source) => <SourceView key={source.key} source={source} language={language} />)}
        </span>
      ) : null}
    </span>
  );
}

/** The list under the answer: each file once, with its places and the chips that open each. */
function Sources({ citations, language }: { citations: readonly AnswerCitation[]; language: Language }) {
  const words = WORDS[language];
  const files = sourcesList(citations, language);
  if (files.length === 0) return null;
  return (
    <details className="sources">
      <summary>{words.sources} ({files.length})</summary>
      <ul>
        {files.map((file) => (
          <li key={file.documentId ?? "?"}>
            <strong dir="auto">{file.title || words.file}</strong>
            {file.removed ? <em> {words.removed}</em> : null}
            <ul>
              {file.places.map((place) => (
                <li key={place.source.key}>
                  <bdi className="chip">{place.labels.join(", ")}</bdi> <span dir="auto">{place.card.place || words.wholeFile}</span>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </details>
  );
}

/**
 * An answer with its chips. `text` holds the tokens (`citationMarkers: "token"`), and `citations`
 * the chips: `view.citations` of a run view while the question runs, `citationsOf(stored)` for an
 * answer of a chat opened again.
 */
export function Answer({ text, citations, language = "he" }: { text: string; citations: readonly AnswerCitation[]; language?: Language }) {
  const components = useMemo(() => {
    const byLabel = new Map(citations.map((citation) => [citation.anchor.label, citation]));
    const chip = ({ label }: { label?: number | string }) => <Chip label={Number(label)} citation={byLabel.get(Number(label))} language={language} />;
    // "cite-chip" is the plugin's own element, so it is no key of the renderer's type.
    return { "cite-chip": chip } as Components;
  }, [citations, language]);
  return (
    <div className="answer" dir="auto">
      <Markdown rehypePlugins={[chipElements]} components={components}>{text}</Markdown>
      <Sources citations={citations} language={language} />
    </div>
  );
}
```

Used with the run view of [Web app](./web-app.md#reading-the-events-in-the-browser) while a question runs,
and with a stored answer when the chat is opened again:

```tsx
// chat.tsx: runs in the browser. `Answer` is the component above.
import { useState } from "react";
import { applyAskEvent, citationsOf, createRunView, type CitationAnchor, type CitedSource, type SseAskEvent } from "llm-large-files/client";
import { Answer } from "./answer.js";

type Stored = { text: string; anchors?: CitationAnchor[]; sources?: Array<Omit<CitedSource, "quote">> };

export function Chat({ stored }: { stored: Stored[] }) {
  const [view, setView] = useState(createRunView);
  // Each message of the stream: readEvents(response, (data) => onEvent(data as SseAskEvent)).
  const onEvent = (event: SseAskEvent) => setView((before) => applyAskEvent(before, event));
  return (
    <>
      {stored.map((answer, index) => <Answer key={index} text={answer.text} citations={citationsOf(answer)} />)}
      {view.status !== "idle" ? <Answer text={view.text} citations={view.citations} /> : null}
    </>
  );
}
```

What the code leans on:

- **`tokenPieces`** cuts a piece of rendered text at its tokens. A token whose `citation` event
  has not come yet gives its number and no citation: the chip shows, and its card opens once the
  event came. The chips of a line come when the line ends.
- **`sourceCard`** gives the file, the place in Hebrew or English, and one of four states. It
  writes no sentence: the words of the states are in `WORDS`, yours to change.
- **`fetchSourceLines`** asks the preview route for the right lines (for a row of a workbook, the
  line that shows the row), and gives each answer of the route as a state. For a source with no
  lines to read (the file alone, a removed file) it asks nothing and says `"none"`.
- **`sourcesList`** lists each file once, in the order the answer first cites it.
- **A sanitizer goes first.** With `rehype-sanitize`, write `rehypePlugins={[rehypeSanitize, chipElements]}`:
  the plugin's element is made after the answer's own HTML was cleaned.

The styles are the page's own. What matters in them:

```css
.chip { user-select: none; font-size: 0.75em; vertical-align: super; border-radius: 999px; padding: 0 0.4em; cursor: pointer; }
.chip-wrap { position: relative; display: inline-block; }
.chip-card { position: absolute; top: 1.6em; z-index: 10; width: max-content; max-width: min(28rem, 80vw); }
.chip-card-left { left: 0; }
.chip-card-right { right: 0; }
.source, .place, .note, .lines, .line { display: block; }
.lines { white-space: pre-wrap; unicode-bidi: plaintext; }
```

- `user-select: none` keeps the chip numbers out of a copied answer.
- The chip's number is in a `<bdi>`, and file names, places and lines have `dir="auto"`: a Hebrew
  sentence keeps its order around them.
- The card's elements are `span`s made blocks by CSS, since a chip stands inside a paragraph.
- The card opens to the side that has room: a chip in the right half of the window opens its card
  leftwards.

This page's components ran as they are in a chat application (React 19.2, react-markdown 10.1,
rehype-sanitize 6, Vite) against a log of 2,000 lines on 2026-12-06: three chips, each card with
its line from the preview route, and the list of sources.

## 3. A page that shows plain text

With no Markdown, ask with `citationMarkers: "remove"` and cut the text by the anchors:

```ts
// plain.ts: runs in the browser. `chipElement` makes your chip from a label and its citation.
import { answerPieces, type AnswerCitation } from "llm-large-files/client";

declare function chipElement(label: number, citation: AnswerCitation | undefined): HTMLElement;

export function draw(container: HTMLElement, text: string, citations: readonly AnswerCitation[]): void {
  container.replaceChildren(...answerPieces(text, citations).map((piece) => ("text" in piece ? document.createTextNode(piece.text) : chipElement(piece.label, piece.citation))));
}
```

## 4. What a chip can and cannot say

- **A chip is where the model put its mark**, after the claim it supports. The library checks
  that the cited lines exist and whether the model was shown them (`shown`); it does not check
  that the lines say what the sentence says.
- **Some citations get no chip.** A line told in words ("line 12 of the log") is prose and stays
  as written, and so does a mark of a file that is not in the question
  ([The citation mark](../reference/ask.md#the-citation-mark) lists what is read). Count what is
  left with `result.lineTalk`.
- **With `"remove"`, a sentence that used the mark as a word loses it:** "(see [[a.txt:L3]])" is
  shown as "(see)". With `"token"` the chip stands there, which reads well.

## Related

- [A chatbot in one page](./chatbot.md): the routes, the preview route, and a chat with no chips.
- [Web app](./web-app.md): the stream, the run view, joining a running question.
- [Sources and chips](../reference/ask.md#sources-and-chips): every field of a source and an anchor.
