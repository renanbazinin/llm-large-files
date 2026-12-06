# Tools

This page lists the tools the model gets for documents too large for its prompt and for the
pages of PDFs: their names, arguments, results and limits, and the tool exports of `llm-large-files`. Read it when you write a
loop of your own, show `steps` to users, keep `toolTurns`, or want to know exactly what the model
was told and what it read.

```ts
import { declarationsFor, MAX_VIEW_PAGES, MAX_WHOLE_DOCUMENT_READS, PAGE_IMAGE_SIDE, REGEX_BUDGET_MS, TOOL_NAMES, toolResultSummary } from "llm-large-files";
import type { JsonSchema, PageImageOptions, ToolCallLimits, ToolDeclaration, ToolFile, ToolFileLimits, ToolOutput, ToolResult, ToolSet } from "llm-large-files";
```

Contents:

- [The tools](#the-tools) and [which tools are offered](#which-tools-are-offered)
- [Rules for every tool](#rules-for-every-tool)
- [`search_document`](#search_document), [`read_document`](#read_document),
  [`get_document_overview`](#get_document_overview),
  [`analyze_whole_document`](#analyze_whole_document), [`view_pages`](#view_pages)
- [The tool guide](#the-tool-guide)
- [What `askWithFiles` adds to results](#what-askwithfiles-adds-to-results)
- Exports: [`TOOL_NAMES`](#tool_names), [declarationsFor(names)](#declarationsfornames), [`MAX_VIEW_PAGES`](#max_view_pages),
  [`PAGE_IMAGE_SIDE`](#page_image_side), [`PageImageOptions`](#pageimageoptions),
  [`MAX_WHOLE_DOCUMENT_READS`](#max_whole_document_reads), [`REGEX_BUDGET_MS`](#regex_budget_ms),
  [toolResultSummary(label, result)](#toolresultsummarylabel-result),
  [toolSummaryOf(label, result)](#toolsummaryoflabel-result), [`ToolSummary`](#toolsummary),
  [outputSchemaFor(name)](#outputschemaforname), [`ToolSet`](#toolset),
  [`ToolCallLimits`](#toolcalllimits), [`ToolFileLimits`](#toolfilelimits),
  [`ToolOutput`](#tooloutput), [`ToolFile`](#toolfile), [`ToolResult`](#toolresult),
  [`ToolDeclaration`](#tooldeclaration), [`JsonSchema`](#jsonschema)
- [Stability](#stability)

Related exports on other pages: [`LargeFiles`](./library.md#largefiles) (its `tools()` method),
[`ToolOptions`](./library.md#tooloptions), [`ToolCallHooks`](./library.md#toolcallhooks) (the
fourth argument of `executeWithFiles`), [`PreparedContext`](./library.md#preparedcontext) and
[`Budget`](./library.md#budget) are in the [library reference](./library.md). `ToolCall`,
`ToolAnswer`, `ToolTurn`, `evidenceOf`, `stubResult` and [`AskLimits`](./ask.md#asklimits) are in
the [loop reference](./ask.md).

## The tools

| Tool | What it does |
|---|---|
| `search_document` | Finds lines that contain a text or match a regex, with an exact count, the first of them and the last one, the last ones, or a count for each group (hour, code, message shape); or the passages that match keywords best. In all of a file or in a range of its lines. |
| `read_document` | Reads a range of lines, numbered, up to 600 a call. |
| `get_document_overview` | The outline, the log profile, the first 30 and last 20 lines, and what a whole-file read would take. |
| `aggregate_table` | Counts, sums, averages, minimums and maximums over the rows of a table (a CSV file, a sheet of a workbook, a `\| cell \|` table), with filters and groups, reading every row. New in 0.8.1. |
| `analyze_whole_document` | Reads the whole file in parts with other model calls (map-reduce) and answers a task that needs all of it. |
| `view_pages` | Up to 5 pages of a PDF, cut out of the uploaded file, as one small PDF the model looks at. |

The model finds a document's `document_id` on its card in the prompt, or in the
[tool guide](#the-tool-guide) for a PDF whose text is in the prompt. How the card, the tools and
the loop work together is in [How it works](../how-it-works.md).

### Which tools are offered

In [askWithFiles(options)](./ask.md#askwithfilesoptions) (and `askGemini`, which runs it):

- No tool is offered when every document fits in the prompt and none has pages to look at. The
  question is then one request.
- `search_document`, `read_document` and `get_document_overview` are offered when at least one
  document is too large for the prompt (`plan.searchable`). They reach only those documents: a
  document whose text is in the prompt is not searched.
- `aggregate_table` is offered with them when at least one searchable document holds a table. Since
  0.99.17 that is [`DocumentMeta.hasTable`](./library.md#documentmeta), set at ingest by the rule
  of tables sent whole (a CSV file, a workbook, or rows written as `| cell | cell |`); a document
  stored before 0.99.17 keeps the format rule (`csv`, `xlsx`, `docx`, `pptx`, `pdf`, `html` or
  `markdown`) until it expires. A call of it on a file with no table still gets "This file has no
  table to aggregate". The guide's line on tables follows the same rule. New in 0.8.1.
- `analyze_whole_document` is offered with them when all of these hold: the model that explores
  (the explorer, or else the model) has `generateText`, `wholeDocumentAnalysis` is not `false`, and
  at least one searchable document is estimated, from its metadata, to need no more than
  `maxMapChunks` parts (5% leeway).
- `view_pages` is offered for each PDF whose uploaded file is kept (`keepOriginals` includes
  `"pdf"` and the store keeps originals), when `viewPages` is not `false` and every model of the
  question can be sent a file (`capabilities.toolFiles` is not `"none"`) of one kind they all take
  (`capabilities.toolFileTypes`: a PDF, or since 0.99.9 an image of each page). An
  OpenAI-compatible model needs `pdfInput: true` or `imageInput: true`; Claude with
  `toolFilePlacement: "none"` turns it off. It is also offered for a PDF whose text is in the
  prompt, but not for one sent to the model as the file itself (`documents`, 0.99.9); when no
  document is searchable, it is the only tool. See [PDFs](../guides/pdfs.md).

With an [explorer model](../guides/explorer-model.md), the explorer gets the tools and makes the
calls; the answering model gets what they returned.

Through `files.tools(documents, options)` (a loop of your own, see [`ToolSet`](#toolset)):

- The three text tools are declared unless `documents` is empty and there are PDFs to look at.
  With no documents and no PDFs they are still declared, and every call answers that no attached
  file is read with this tool.
- `aggregate_table` is declared when at least one of `documents` holds a table (`hasTable` since
  0.99.17, the formats above for a document stored before); a call of it is answered for any document, with "This file has no table to aggregate"
  when it has none.
- `analyze_whole_document` is declared when `options.generate` is given and at least one of
  `documents` is estimated within `maxMapChunks` parts (5% leeway). With `generate` and no such
  document it is not declared, but a call of it is still answered, with the reason. Without
  `generate`, pass `wholeDocumentAnalysis: false` to `prepare`: the tool guide then does not name
  it, and the cards do not offer a whole-file read.
- `view_pages` is declared when `options.viewPages` names at least one PDF whose `originalKept` is
  true and the store has `getOriginal`: `true` means every PDF in `documents`, and a list (such as
  `prepared.viewable`) means exactly those. With `options.pageImages` (0.99.9) it returns an image
  of each page in place of one PDF ([Pages as images](#pages-as-images)).
- `options.declare` (new in 0.10.0) declares exactly the tools it names, in place of the rules
  above, always in the order search, read, overview, aggregate, analyze, view, whatever the order
  of the list: what [declarationsFor(names, { workbooks })](#declarationsfornames) gives. `askWithFiles` uses it
  when tables are sent whole, to declare exactly the tools of the question: for
  those tables search, read and aggregate, not overview or a whole-file read. A list of your own may
  name a tool that has nothing to work on: each call of it then answers with the reason,
  `No attached file has a table: aggregate_table needs one.` for `aggregate_table` when no document
  may hold a table, `No attached file has pages to look at: view_pages needs a PDF whose original
  file is kept. Answer from the text.` for `view_pages` with no PDF to look at, and
  `Whole-document analysis is not enabled.` for `analyze_whole_document` without `generate`. It
  answers those tools and no other: a call of a tool it does not name gets `Unknown tool “NAME”.`,
  and `has(name)` is false, where without `declare` `aggregate_table` and (with `generate`)
  `analyze_whole_document` are answered when not declared. With today's set, `declare` gives
  today's bytes.
- `options.inline` (new in 0.10.0) lists the IDs of documents whose text is in the prompt. Pass
  them among `documents` too, so that the text tools can count and search them;
  `analyze_whole_document` refuses them (see [its errors](#analyze_whole_document)), and
  `wholeReadsLeft` is 0 for them.

## Rules for every tool

**Arguments.** Integers may arrive as numbers or as numeric strings (`"12"`); fractions are cut to
whole numbers; a value that is neither a number nor a numeric string takes the default (an empty or
blank string counts as 0, so it is clamped to the minimum); line numbers and counts out of range
are clamped, not refused. Page numbers are the exception: `view_pages` refuses a page that is not a
number of 1 or more. So are a `from_line` of `search_document` and, since 0.99.13, a `start_line` of
`read_document` past the last line. A `mode` other than `"exact"` or `"regex"` is `"keywords"`, and
`case_sensitive` and `whole_word` are on only when they are `true`, `1`, or the same as text
(`"true"` in any case, or `"1"`), and off for any other value. Until 0.8.0, `case_sensitive: "true"`
was off. An `order` other than `"last"` is `"first"`. A `group_by` that is missing, `null`, `""` or `"none"` counts no groups; any other
value that is not one of its five is refused.

**Scope.** A call reaches only the documents its tool set was made for. A `document_id` outside
them is refused with the IDs the model may use, so that the next call is right (`view_pages`
refuses it with the reason instead, see [its errors](#view_pages)). With `access` (required under
`requireOwner`, the default since 0.99.9), each call reads the document for that owner and scope,
as `getMeta` does. Without it (under `requireOwner: false`), the tool set does not know who asks:
it compares the owner stored with each document with the `owner` of the metadata it was given, and
answers a document whose stored owner is set and differs as one that is gone, and a document stored
without an owner is read whatever the metadata holds: it is open to anyone who has its ID. Make it
from documents you looked up with the user's `owner`, as `prepare` and `askWithFiles` do (see
[Security](../security.md#tool-scoping)).

**Errors.** A call that fails returns `{ "error": "..." }` for the model to read, and the loop goes
on. It never names a server path: a Node system error becomes "The file could not be read from
storage (EIO). Try the call again.", and a store that could not be read gives the message of
[`DocumentStoreError`](./library.md#documentstoreerror), "The document store could not be read
(CODE). Try again." Errors every tool can return, unless a row names the tools:

| Error | When |
|---|---|
| `document_id is required.` | `document_id` is missing or blank. |
| `Unknown document_id ID. Use one of: doc_… ("app.log"), ….` | `search_document`, `read_document`, `get_document_overview`, `analyze_whole_document`: the ID is not one of the tool set's documents. Up to 20 usable IDs are listed, each with its file name, and `…` when there are more. |
| `Unknown document_id ID. No attached file is read with this tool in this conversation.` | `search_document`, `read_document`, `get_document_overview`, `analyze_whole_document`: the tool set has no document for these tools. |
| `ID is no longer available on the server. Ask the user to attach the file again.` | The document was deleted or expired after the request was planned, or its text went while a search or read went through it. Since 0.9.0 the call's hooks are told (`ToolCallHooks.onDocumentGone`), and `askWithFiles` gives a `"document_gone"` notice. |
| `Unknown tool “NAME”.` | The name is not a tool of this tool set. The name is cut at 64 characters, never in the middle of a character. Until 0.6.0: `Unknown tool NAME.`, with the whole name. |

**Store timeouts.** Since 0.10.0 a call does not answer the model when the store did not answer in
time: a [`DocumentStoreError`](./library.md#documentstoreerror) of code `"ETIMEDOUT"` (a store call
past `storeTimeoutMs`, or a system error of that code), or of code `"STORE_STUCK"` (refused at once
because too many store calls of the process are stuck). `execute` and `executeWithFiles` throw it,
from any tool and from any part of a whole-file read, which would otherwise count as a part that
could not be read. The other parts of that read stop then: their requests under way are aborted
through the signal they were sent with, and no part is sent after it. In `askWithFiles` the question then ends with a `run.error`, which
[errorInfoOf(error)](./errors-and-retries.md#errorinfooferror) reads as a 503 to try again, and the model is sent no
new text. Until 0.10.0 the model read "The document store could not be read (ETIMEDOUT). Try
again." and went on, with a store that was not answering. Any other store error is still an error
result for the model.

**A call's own signal.** `ToolCallHooks.signal` (new in 0.10.0, the fourth argument of
`executeWithFiles`) ends that call alone: its load of the document, its search, its regex time, its
whole-file read, its wait for a turn to look at pages, its read of the original, and the check made
once it has read, that the store still holds the document it loaded. It is joined
with the tool set's `signal`. The call throws the signal's reason, as for the tool set's own; the
other calls of the tool set go on.

**Size.** One result is at most `toolResultCharacters` characters of JSON (a field of
[`Budget`](./library.md#budget): 24,000 with the default budget, less for a model with a small
window). The answer of `analyze_whole_document` may have up to the larger of that and 40,000.
`view_pages` returns a short JSON result and is limited in pages and bytes instead. A loop can
lower the cap of one call with [`ToolCallLimits.maxResultCharacters`](#toolcalllimits), never below
600 characters. Since 0.99.17, when neither the library nor the question gave
`toolResultCharacters`, `askWithFiles` lets a `read_document` call take up to an eighth of the room
left in its request (in the file's own characters per token), at most 64,000 characters, when that
is more than the cap; a given value is always the cap. A read that does not fit shows the most
lines that fit (before 0.99.17, it was cut in steps of seven tenths). A result that is too large is
cut, and says so:

- A list (the matches or passages of a search, the outline of an overview) loses entries from its
  end, keeping at least one, and its `note` becomes "Showing K of N results to stay within the size
  limit. Narrow the query or read specific lines." The note of a search that stopped early is kept
  before it: "The scan stopped early; the total is a lower bound, and the last match in the file is
  not known. Showing K of N results to stay within the size limit. Narrow the query or read
  specific lines."
- An exact or regex search that read the whole file and has 2 matches or more is cut its own way:
  it loses matches from the end of the first ones, and keeps the last one. With `order: "last"` it
  loses the earliest of the last ones, and keeps the very last; with `group_by` it loses the
  smallest groups, and keeps at least one, and by time the groups it keeps stay in time order (see
  [`search_document`](#search_document)).
- When even one entry is too large, the result becomes
  `{ "truncated": true, "partial": "<the start of the result as JSON text>", "note": "Result cut to the size limit. Ask for a smaller range." }`.
- `read_document` shortens its range instead, and `analyze_whole_document` cuts the end of its
  answer. See their sections.

**Page numbers.** For a PDF whose pages `view_pages` can show in this tool set, search and read
results also carry page numbers, since a page number is what `view_pages` takes: `page` on a
matching line, `pages` (`"12"` or `"12-14"`) on a passage and on a read. They come from the
`--- Page N ---` lines the PDF extractor writes, counting up from 1. Other documents get no page
fields.

## `search_document`

The description the model sees:

> Search a large attached file. mode "keywords" returns the most relevant passages for a question;
> "exact" finds the lines that contain the text; "regex" finds the lines that match a JavaScript
> regular expression (\w and \b know the letters of every language). For exact and regex,
> total_matching_lines counts every matching line, and the result shows the first max_results of
> them and the last one; search again from next_from_line for the ones after those shown, or with
> order "last" for the last ones. To count by group (per hour or day, per error code, per message
> shape), pass group_by: the result then counts each group, and shows no lines. from_line and
> to_line search part of the file. Results include line numbers to read further with read_document.

Until 0.6.0 it said that `exact` "returns every line containing the text", while the result showed
the first lines only: a model asked when something last happened named the last line it was shown.
0.8.0 added `from_line`, `to_line`, `order`, `group_by` and `whole_word`, and the sentences that
name them.

| Argument | Type | Required | Default and limits | Meaning |
|---|---|---|---|---|
| `document_id` | string | yes | | The `document_id` from the file's card. |
| `query` | string | yes | Not blank (`query is required.`) | Keywords, exact text, or a regex, by `mode`. |
| `mode` | `"keywords"` \| `"exact"` \| `"regex"` | no | `"keywords"` | How to search. |
| `max_results` | integer | no | keywords: 5, from 1 to 10. exact and regex: 20, from 1 to 50. With `group_by`: 50 groups, from 1 to 200 | Passages, matching lines or groups returned. It does not limit the count. exact and regex also show the last matching line after them, when it is not among them. |
| `context_lines` | integer | no | 0, from 0 to 5 | exact and regex: lines shown before and after each match. None with `group_by`. |
| `case_sensitive` | boolean | no | `false` | exact and regex: match case. Keywords never do. |
| `from_line` | integer | no | 1. Past the last line: refused | Search only from this line on, in every mode. Pass a result's `next_from_line` to see the matches after those it shows. New in 0.8.0. |
| `to_line` | integer | no | The last line. Past it: the last line. Before `from_line`: refused | Search only up to this line, in every mode. New in 0.8.0. |
| `order` | `"first"` \| `"last"` | no | `"first"` | exact and regex: `"last"` shows the last `max_results` matching lines, in file order, in place of the first ones. New in 0.8.0. |
| `group_by` | `"capture"` \| `"minute"` \| `"hour"` \| `"day"` \| `"shape"` | no | none | exact and regex: count the matching lines by group, and show none ([below](#counts-by-group-group_by)). `"capture"` needs mode `regex`. `order` and `context_lines` are ignored with it. New in 0.8.0. |
| `whole_word` | boolean | no | `false` | exact only: match the text only as a whole word, not inside a longer one. Ignored in regex mode, where `\b` does it. New in 0.8.0. |
| `include_prefixed` | boolean | no | `false` | Declared: "whole_word on Hebrew text: also count the forms with a prefix that are often other words, such as ועד for עד. They are listed either way. Defaults to false." New in 0.99.15. |

With `from_line` or `to_line`, the counts are of the lines searched, and the result says which in
`searched_lines` (`"1941-3000"`). In keywords mode, the passages ranked are those with at least one
line in the range, each with all its lines. The errors of these arguments:

| Error | When |
|---|---|
| `from_line 9000 is past the end of the file, which has 3000 lines.` | `from_line` is past the last line. |
| `to_line 20 is before from_line 100.` | `to_line` is before `from_line` (1 when it is not given). |
| `group_by counts the lines of an exact or regex search: use mode "exact" or "regex".` | `group_by` in keywords mode. |
| `group_by "capture" counts by the first group of a regex: use mode "regex" with a group, as in PAY-(\d+).` | `group_by: "capture"` in exact mode. |
| `group_by must be one of "capture", "minute", "hour", "day", "shape".` | Any other `group_by`. |

**`keywords`** ranks passages with BM25, computed at query time from substring hits: no index, any
language.

- The query is composed (NFC) and folded as exact search folds it (see below), then split at
  anything that is not a letter, a mark, a digit or `_`, so a mark stays with its letter (Hindi,
  Bengali, Tamil, Thai, pointed Hebrew). A run of Chinese, Japanese, Thai, Lao, Khmer or Myanmar
  text is split into words with `Intl.Segmenter`. Terms of fewer than 2 characters (a Han or kana
  word may have one) and common English and Hebrew words are dropped; at most 12 distinct terms are
  kept. A term also matches inside longer words: "timeout" matches "timeouts".
- A Hebrew term loses its points. One that starts with prefix letters (ו ה ב כ ל מ ש: בחוזה,
  והחוזה) also searches its stems without them, one for each letter taken off (חוזה; החוזה and
  חוזה), up to three letters while three are left, so passages with the word as written rank
  first. Until 0.99.10 only the shortest stem was searched: המשרד searched שרד and not משרד, and a
  file that writes משרד ranked below every passage with שרד inside another word. When a query has
  more than 12 terms, its words are kept before the stems (in the order found, ten Hebrew words
  lost the last four). One that ends in a final letter also
  matches its plain form, as inside a longer word: כסף finds כספים. New in 0.8.0.
- A passage is a run of whole lines of about 1,500 characters, or 40 lines at most. A passage that
  contains the whole query as a phrase (more than one term, up to 200 characters) is ranked higher.
- Passages come best first; of two with the same score, the one the search met first. Passages are
  met one query term at a time, so of two with the same score that two terms found, the earlier in
  the file is not always first.
  `score` is rounded to two decimals and only orders the results. Since 0.10.0 the search keeps only
  the best passages as it goes, rather than sorting every passage it scored.
- A term is counted up to 200,000 occurrences. One found that often is left out of the ranking: it
  is in a large share of the passages and says little about any. When no rarer term of the query is
  found, the passages are ranked by it after all, among those where it was counted (from the start
  of the file, or of the lines searched). Until 0.99.10 such a search returned no passage, and a
  search of a large log for "error" was answered "No passage contains these keywords".
- A query with no usable term, or with no hit, returns no passage and the note "No passage contains
  these keywords. Try other words, synonyms, or exact mode."

**`exact`** finds every line that contains the text. A line counts once, however many times it
contains the text. A text with a line break matches across lines and counts on each line where it
starts, overlapping ones included: "a\na" counts 2 lines of "a\na\na" (1 until 0.8.0). Past
1,000,000 matching lines the scan goes on counting within 3 seconds, the time of a regex search, and
stops there (until 0.10.0 it stopped at 1,000,000, and a count of 1,200,000 lines read 1,000,000); with
`whole_word` or `group_by` it stops after 3 seconds in all. The query is composed (NFC), as the text is at ingest, so
"é" typed as "e" and an accent finds "é". Without `case_sensitive`, both sides are folded: lower
case, Greek final sigma as σ, curly quotes and primes as `'` and `"`, dashes and the minus sign as
`-`, no-break and thin spaces as a space, Hebrew geresh, gershayim and maqaf as `'`, `"` and `-`,
and full-width forms as ASCII. So "don't" finds "don’t", and צה"ל finds צה״ל (new in 0.8.0). With
`whole_word`, a match must not touch a letter, mark, digit or `_` of any script where the text
starts or ends with one. Since 0.99.15 a Hebrew word with `whole_word` also matches it after its
prefix letters ([Hebrew prefixes](#hebrew-prefixes)), and a number matches its other written forms
([Numbers in their written forms](#numbers-in-their-written-forms)). In a PDF, a match on a running
header or footer is counted apart ([Running headers and footers](#running-headers-and-footers)).

**`regex`** tests a JavaScript regular expression against each line on its own, so a match cannot
span lines. It runs with the `i` flag unless `case_sensitive` is `true`, and with the `u` flag when
the pattern is valid with it (so `\p{L}` means a letter); a pattern valid only without it, such as
`[\w-.]`, runs without it. With the `u` flag, `\w`, `\W`, `\b` and `\B` know the letters, marks and
digits of every script: `\bחוזה\b` finds the word, and `\w+` does not stop at "é" (new in 0.8.0;
a pattern with `\W` inside a class is run as written). The pattern is composed (NFC) first. The
folds of exact search do not apply. Limits:

| Limit | Value | When it is reached |
|---|---|---|
| Pattern length | 300 characters | Refused: `Regex is longer than 300 characters.` |
| Nested quantifier, such as `(a+)+` | Refused up front, unless each repeat ends at a literal character that none of its quantified parts can match, as in `(\d{1,3}\.){3}\d{1,3}` or `(\w+\.)+com` (accepted since 0.8.0) | `Regex has a nested quantifier like (a+)+, which can hang on large files. Simplify it.` |
| Invalid pattern | | `Invalid regex: ` and the engine's message. Since 0.99.10 also a pattern with `\p{…}`, `\P{…}` or `\u{…}` that is not valid with the `u` flag, such as `\p{Hebrew}` (for `\p{Script=Hebrew}`): without the flag these are the text `p{…}`, and the search answered 0 matching lines. |
| One search | 3,000 ms of matching, or what is left of the tool set's time when that is less | The scan stops; the result has the lines found so far and the note below. |
| A line the pattern cannot get past | Two whole slices of 250 ms on the same line | The scan stops there, the same way. |
| All regex searches of one tool set | [`REGEX_BUDGET_MS`](#regex_budget_ms), 6,000 ms | Each later regex search fails: `The time for regex searches is used up for this answer. Search with mode "exact" or "keywords" instead.` |

A regex scan runs in slices of 250 ms with other work of the server in between, and the regex
searches of one tool set run one after another, even when the calls of a turn run together. See
[Security](../security.md) for why.

Results of `exact` and `regex`:

| Field | Type | Meaning |
|---|---|---|
| `document` | string | The file name. |
| `mode` | `"exact"` \| `"regex"` | The mode that ran. |
| `searched_lines` | string, optional | With `from_line` or `to_line`: the lines searched, as `"1941-3000"`. The counts are of those lines. Keyword results have it too. New in 0.8.0. |
| `total_matching_lines` | number | Every matching line in the file (or in `searched_lines`), not only those shown. This is the number to count with. |
| `order` | `"last"`, optional | With `order: "last"` ([below](#the-last-matches-order-last)). |
| `exact_form_lines`, `lines_with_all_forms` | number, optional | `whole_word` on a Hebrew word: the lines with the word as asked for, and the lines with any of its forms, counted or not ([Hebrew prefixes](#hebrew-prefixes)). New in 0.99.15. |
| `forms`, `forms_not_listed`, `forms_note` | optional | The forms a Hebrew word or a number was found in, those on the most lines first ([Hebrew prefixes](#hebrew-prefixes), [Numbers in their written forms](#numbers-in-their-written-forms)). New in 0.99.15. |
| `running_header_lines`, `running_header_example`, `running_header_note` | optional | A PDF: the matches on a running header or footer, counted apart from `total_matching_lines` ([Running headers and footers](#running-headers-and-footers)). New in 0.99.15. |
| `table_headers` | array, optional | When matches are rows of a table: the header rows of each such table, as `{ line, text }`, up to 5 entries (looked for up to 20,000 lines above the match). Since 0.99.15 the header is found as `aggregate_table` finds it: a title row (one value over a row of more) is skipped, a header of two or three rows gives each row, and a table whose first row holds numbers has no header and gives none. A CSV file with a title line gives its line 2; until 0.99.15 it gave line 1, the title. Absent when no match is a row of a table, or the match is a header row. New in 0.8.1. |
| `partial_note` | string, optional | A workbook read in part: "This file was read in part, as it holds more than is kept from one file: … The counts and lines found cover only the text read: say so when you answer from them." In every mode ([A file read in part](#a-file-read-in-part)). New in 0.99.15. |
| `note` | string, optional | When more lines match than are shown: "N of the M matching lines are shown: the first K and the last (line L). To see the ones in between, search again with from_line F, or count them with group_by." ("the first and the last" when K is 1). Until 0.8.0 it ended "narrow the search." When the scan stopped (3 seconds past 1,000,000 lines, 3 seconds of a `whole_word` or `group_by` search, or a regex limit): "The scan stopped early; the total is a lower bound, and the last match in the file is not known." Or a size-limit note (below). Absent when every match is shown. |
| `next_from_line` | number, optional | When matches between the first ones and the last one are not shown: the line after the last of the first ones (F above). A search with `from_line` set to it shows the ones after. Absent when every match is shown, when the scan stopped early, with `order: "last"` and with `group_by`. New in 0.8.0. |
| `matches` | array | The first `max_results` matching lines, in file order, then the last matching line of the file when it is not among them. A scan that stopped early shows no last line, since it did not reach the end. With `order: "last"`, the last `max_results` matching lines, in file order. |
| `matches[].line` | number | The line number. |
| `matches[].page` | number, optional | The page of the line, for a PDF whose pages can be shown; since 0.99.17 for every PDF. |
| `matches[].page_label` | string, optional | A PDF: the page's printed label, where it differs from its number. New in 0.99.17. |
| `matches[].section` | string, optional | The heading of the outline above the line, up to 80 characters: "2.1 Rent", "Sheet 2: Sales". Since 0.99.15 it comes only from a list known to be complete: a workbook's sheets and a deck's slides, and the headings of another document when its outline holds fewer than 400 (past that the outline is sampled). It is left out when not known: until 0.99.15 a hit in sheet 9 of a workbook of 450 sheets was labelled sheet 8. Absent for logs, JSON and CSV files, and for a document with no outline. New in 0.8.1. |
| `matches[].row` | number, optional | A workbook: the hit's Excel row, after `section`. New in 0.99.17. |
| `matches[].continues_line` | number, optional | The hit is a piece of a line longer than 2,000 characters: the line it continues. Not for a workbook. New in 0.99.17. |
| `matches[].text` | string | The line. A line longer than 400 characters is cut to 400 around the match, with `…` where it was cut. |
| `matches[].before`, `matches[].after` | string[], optional | With `context_lines` above 0: the lines around the match, as `"1202\| text"`, each cut to 400 characters. A workbook's, since 0.99.17, as its rows with no number (`"Row 4: \| East \| 1200 \|"`, a piece of a split row `"Row 4 (continued): …"`). |

A search with `max_results: 1` and `context_lines: 1`:

```json
{
  "document": "app.log",
  "mode": "exact",
  "total_matching_lines": 51,
  "note": "2 of the 51 matching lines are shown: the first and the last (line 4987). To see the ones in between, search again with from_line 1204, or count them with group_by.",
  "next_from_line": 1204,
  "matches": [
    {
      "line": 1203,
      "text": "2026-05-01 12:00:03 ERROR payment-service: timeout after 1203ms calling ledger",
      "before": ["1202| 2026-05-01 12:00:02 INFO request 1202 ok"],
      "after": ["1204| 2026-05-01 12:00:04 INFO request 1204 ok"]
    },
    {
      "line": 4987,
      "text": "2026-05-01 13:22:47 ERROR payment-service: timeout after 4987ms calling ledger",
      "before": ["4986| 2026-05-01 13:22:46 INFO request 4986 ok"],
      "after": ["4988| 2026-05-01 13:22:48 INFO request 4988 ok"]
    }
  ]
}
```

When the result is too large for its room, an exact or regex search that read the whole file and
has 2 matches or more loses matches from the end of the first ones, and keeps the last one. Its
note is then one of:

- "Showing N of the M matching lines to stay within the size limit: the first K and the last (line
  L). To see the ones in between, search again with from_line F, or count them with group_by."
  (N is K + 1; "the first and the last" when K is 1), with `next_from_line` F;
- "Showing 1 of the M matching lines to stay within the size limit: the last (line L). Narrow the
  query or read specific lines.", when only the last one fits;
- "Showing 1 of the M matching lines: the last (line L). Narrow the search.", when the last one
  fits only with this shorter note.

When not even that fits, the result is cut as text, as any other (see
[Size](#rules-for-every-tool)), and its `partial` holds the note before the match. A note that starts with
"Showing " marks a result that was cut: a call made again runs again. A result with the note "N of
the M matching lines are shown" is whole, and a call made again gets a pointer to it.

### Where results are, in the user's units

New in 0.99.17 (CIT-12, decisions 71-72). Results say where they are as a person finds it in the
file, next to the line numbers the tools take:

- **A workbook hit** gives its `row` (Excel's row, from the hit's `Row R:`), after `section`.
- **Every PDF** hit, read and passage gives its `page` or `pages`, also a PDF whose uploaded file is
  not kept (until 0.99.15, only one `view_pages` could show), with `page_label` or `page_labels`
  where the printed label differs from the page's number ("iv", "A-1–A-3"). The physical page stays
  what `view_pages` takes.
- **A line split at 2,000 characters** says so: a hit's `continues_line` (the line it continues),
  and on reads and passages `continued_lines` with `continued_note`. A workbook's piece reads
  `Row R (continued): …` in its text instead.
- **Keyword passages** give the `section` each starts in, the `table_headers` of the tables they
  start inside, and, over a file that holds a table, `rows_with_terms`: the rows that hold the
  whole phrase, then those that hold every word, in file order; a workbook's as `{ sheet, row }`,
  other files' as line numbers. The passage text is unchanged. A word is held as a word or the
  start of one (`order` in "orders", not in "border"; a number whole, `120` not in "1200"; a Hebrew
  word after prefix letters); function words ("is", "of") do not count, nor a workbook row's
  `Row N:` label. A word found only in a column's name ("amount") is held by every row, and a
  table's header row is never listed: "what is the amount of order 40130?" lists the row of order
  40130. When no row holds every word: the rows that hold every word the passage holds, when those
  include a number or code, else those with the most words, if that is two or more.

The notes of an exact or regex search name what they leave out in those units, never by line, for
Markdown, DOCX, HTML, XLSX, CSV, PDF and PPTX files: "21 of the 37 matching lines are shown: the
first 20 and the last. The 16 in between (Payments · clauses 107–195) are not shown: search again
with from_line 109, or count them with group_by." The argument to pass (`from_line`, `to_line`)
stays. With `order: "last"` the note names where the first match is, and `first_match_line` gives
its line. A log's, a text's and a JSON file's notes are as before (their lines are the file's own).
The words come from the stored text, as a chip's place does; when no place is certain, the note
says only how many are not shown.

### The last matches: `order: "last"`

New in 0.8.0. With `order: "last"`, an exact or regex search shows the last `max_results` matching
lines, in file order, and no others: unlike a search in the default order, it adds no match from
the other end of the file. When not every match is shown, the note names the line of the last
match and of the first. A search with `max_results: 2`:

```json
{
  "document": "app.log",
  "mode": "exact",
  "total_matching_lines": 51,
  "order": "last",
  "note": "These are the last 2 of the 51 matching lines, in the order of the file: the last match is on line 4987, and the first on line 1203.",
  "matches": [
    { "line": 4410, "text": "2026-05-01 13:12:30 ERROR payment-service: timeout after 4410ms calling ledger" },
    { "line": 4987, "text": "2026-05-01 13:22:47 ERROR payment-service: timeout after 4987ms calling ledger" }
  ]
}
```

To fit its room, it loses the earliest of them first, and keeps the very last. The note is then
"Showing the last N of the M matching lines to stay within the size limit, in the order of the
file: the last match is on line L, and the first on line F. Narrow the query or read specific
lines."

When the scan stopped early (3 seconds past 1,000,000 lines, 3 seconds of a `whole_word` or `group_by` search, or a regex limit), the lines shown are the last of
those it found, and the line of the first match is not named. The note is then "The scan stopped
early; the total is a lower bound. These are the last N matching lines it found, in the order of
the file. There may be later ones, after line L: search again with from_line F." (F is L + 1;
" and to_line T" follows it when the call gave `to_line`, T being the last line searched). Cut to
its room, the second sentence is "Showing the last N matching lines it found to stay within the
size limit, in the order of the file." When L is the last line searched, the last sentence is left
out. When the scan found no matching line before it stopped (a regex out of time), the note is
"The scan stopped early, out of time, before it found a matching line: the lines it did not reach
may have some. Try a simpler pattern, mode "exact", or fewer lines with from_line and to_line."
Like every note that starts with "The scan stopped early", it marks a result that a call made
again runs again: a later question has time of its own.

### Counts by group: `group_by`

New in 0.8.0. With `group_by`, an exact or regex search counts its matching lines by group, and
shows no line. One call answers "how many errors per hour" or "which codes, how often":

| `group_by` | The key of a line |
|---|---|
| `"capture"` | The text of the regex's first group: `PAY-(\d+)` counts each code. A line where that group took no part has no key. Regex mode only. |
| `"minute"`, `"hour"`, `"day"` | The first timestamp on the line, as written there (an offset such as `+02:00` or `Z` is not applied): `"2026-11-10 14:03"`, `"2026-11-10 14:00"`, `"2026-11-10"`. Read: ISO 8601 (`2026-11-10T14:03:17Z`, `2026-11-10 14:03:17,123`), nginx's error log (`2026/11/10 14:03:17`), the access logs of Apache and nginx (`10/Nov/2026:14:03:17 +0000`), epoch times in a JSON field `time`, `ts`, `timestamp` or `@timestamp` (10 or 13 digits, as UTC), `10.11.2026 14:03` (day first), `10/11/2026 14:03` (kept as `"10/11/2026"`, since day and month cannot be told apart), syslog (`Nov 10 14:03:17`) and klog (`I1110 14:03:17.123456`), the last two without a year (`"11-10 14:00"`). A line without one has no key. |
| `"shape"` | The line with its timestamp taken out, and its UUIDs, IP addresses, hex, quoted values and numbers replaced by `<id>`, `<ip>`, `<hex>`, `<s>` and `<n>`, as the log profile groups problems. |

Keys are cut at 120 characters. At most 10,000 groups are counted one by one; the lines of further
groups are counted together in `other_count`. Results, besides `document`, `mode`, `searched_lines`
and `total_matching_lines`:

| Field | Type | Meaning |
|---|---|---|
| `group_by` | string | The grouping that ran. |
| `total_groups` | number | The groups counted, at most 10,000. |
| `other_count` | number, optional | Matching lines of groups past the first 10,000, with `other_note`: "Lines of groups past the first 10,000 found." |
| `lines_without_group` | number, optional | Matching lines with no key: no timestamp, or a regex group that took no part. |
| `note` | string, optional | When not every group is shown: "K of the N groups are shown, the largest first. Narrow the search, or use from_line and to_line, for the others." By time, "the largest, in time order". A result cut to its room says "Showing K of the N groups to stay within the size limit, …". After the note of a scan that stopped early, when there is one. |
| `groups` | array | Up to `max_results` groups (50 by default, 200 at most). By `capture` and `shape`, the largest first. By time, in time order; when there are more groups than are shown, the largest of them, in time order. A result cut to its room keeps the largest groups as well: by `capture` and `shape` it loses the end of its list, and by time the smallest groups, keeping the others in time order. |
| `groups[].key` | string | The group. |
| `groups[].count` | number | Its matching lines. |
| `groups[].first_line`, `groups[].last_line` | number | Its first and last matching line, to read with `read_document`. |

A search for `PAY-5031` with `group_by: "hour"`:

```json
{
  "document": "payments.log",
  "mode": "exact",
  "total_matching_lines": 214,
  "group_by": "hour",
  "total_groups": 3,
  "groups": [
    { "key": "2026-11-10 13:00", "count": 9, "first_line": 40211, "last_line": 41876 },
    { "key": "2026-11-10 14:00", "count": 187, "first_line": 42003, "last_line": 47950 },
    { "key": "2026-11-10 15:00", "count": 18, "first_line": 48012, "last_line": 48990 }
  ]
}
```

Its step reads `Search payments.log (exact) for “PAY-5031”, counted by hour — 214 matching lines in
3 groups`.

Results of `keywords`:

| Field | Type | Meaning |
|---|---|---|
| `document` | string | The file name. |
| `mode` | `"keywords"` | |
| `searched_lines` | string, optional | With `from_line` or `to_line`: the lines searched, as `"1941-3000"`. New in 0.8.0. |
| `table_headers` | array, optional | The header rows of the tables the passages start inside, as `{ line, text }`, up to 5, before `passages`. Text of the document. New in 0.99.17. |
| `passages` | array | The best passages, best first. |
| `passages[].lines` | string | `"412-436"`: the passage's first and last line. |
| `passages[].pages` | string, optional | `"37"` or `"37-38"`, for a PDF whose pages can be shown; since 0.99.17 for every PDF. |
| `passages[].page_labels` | string, optional | A PDF: the printed labels of those pages, where they differ from the pages' numbers. New in 0.99.17. |
| `passages[].section` | string, optional | The heading the passage starts under, as `matches[].section`. New in 0.99.17. |
| `passages[].score` | number | The BM25 score, rounded to two decimals. |
| `passages[].text` | string | The passage's lines, numbered (`"412\| text"`), one a line. A workbook's rows, since 0.99.17, as `"Row 8: \| … \|"` with no number. |
| `passages[].continued_lines` | number[], optional | Lines of the passage that continue the line above them (a line longer than 2,000 characters), with `continued_note` once in the result. Not for a workbook. New in 0.99.17. |
| `passages[].rows_with_terms` | array, optional | Over a file that holds a table: the rows of the passage that hold the whole phrase, then those that hold every word ([Where results are](#where-results-are-in-the-users-units)); a workbook's as `{ sheet, row }`, other files' as line numbers. New in 0.99.17. |
| `continued_note` | string, optional | With `continued_lines`: "Each of continued_lines is the rest of the line above it: a line longer than 2,000 characters is shown in pieces." New in 0.99.17. |
| `partial_note` | string, optional | A workbook read in part, as in exact and regex mode. New in 0.99.15. |
| `note` | string, optional | The no-passage note, or the size-limit note. |

### Hebrew prefixes

New in 0.99.15. Hebrew joins some short words to the word after them, as letters: ו (and), ה (the),
ב (in), ל (to), מ (from), ש (that), כ (as), כש (when). In 0.99.14 `whole_word` found the bare word
only: "חוזה" found 1 of the 5 lines of a lease that hold it. Now an exact search with
`whole_word: true` whose query starts with a Hebrew letter also matches the word after these
letters, in the order Hebrew stacks them (ו, then ש, then כש, מש or לכש, then ה, ב, כ, ל, מ or מה),
with a quote after them (ה"חוזה) and the doubled ו of a word that starts with ו (הוועד for ועד). A
few rare stacks (כב, ככ, מב, מל) are not matched. The rule is the library's own, with no word list.

Some prefixed forms are other words: ועד (a committee) is not ו and עד (until). So what counts in
`total_matching_lines` depends on the length of the query's first word:

| The query's first word | What `total_matching_lines` counts |
|---|---|
| 1 or 2 Hebrew letters (עד, כל, אם, ים) | The bare word only. Its forms with a prefix are listed, with `counted: false`. |
| 3 letters (ספר) | Every form but those whose prefix ends in a bare מ (מספר, ומספר); מה counts. |
| 4 letters or more, or an acronym (ש"ח) | Every form. |

`include_prefixed: true` counts every form: `total_matching_lines` is then `lines_with_all_forms`.
`allow_prefixes: false`, which the model is not told of, finds the bare word only, as 0.99.14 did,
with none of the fields below. Regex mode does not change (`\b` keeps its meaning), nor do keyword
mode and whole words of other scripts.

| Field | Meaning |
|---|---|
| `exact_form_lines` | The lines with the word as asked for. |
| `lines_with_all_forms` | The lines with any form of it, counted or not. |
| `forms` | `[{ form, lines, line_count?, counted? }]`: the forms found, those on the most lines first, at most 20. `lines` lists the first 10 lines of each, and `line_count` is there when it has more. `counted: false` marks a form left out of `total_matching_lines`. |
| `forms_not_listed` | How many forms were found past the 20 listed. |
| `forms_note` | Only when a form was left out: "The forms with counted: false (ועד, בעד, שעד) are often other words, not "עד" with a prefix: they are left out of total_matching_lines, and lines_with_all_forms counts them." |

A plain exact search (no `whole_word`, no `group_by`) of a Hebrew word counts what it counted
before, every line that holds the text, and adds `forms` when some line holds it after a prefix:
the form each line was counted for, so the forms add up to the total. "חוזה" in a lease gives 21
lines, in forms such as החוזה and לחוזה.

### Numbers in their written forms

New in 0.99.15. An exact search whose query is a number also finds the same value written another
way, read as `aggregate_table` reads a cell: 12,500 finds 12500, ₪12,500.00, 12.500,00, 12 500,
12'500, the Hebrew locale's form with its direction marks and no-break space, ב12,500, and -12,500,
12,500- and (12,500): the sign is not compared, and `forms` shows it. A query is a number when it
is digits, with `,`, `.`, `'` or a space between groups, an optional sign or brackets, and an
optional currency (₪ $ € £ ש"ח NIS ILS USD EUR GBP). Not a number: `PAY-5031`, `03-1250012`,
`12%`, `0`, an exponent, and digits with a leading zero (`00123`), an identifier, which is matched
as text.

- With `whole_word`, the value only: 12,500 no longer matches 12,500,000 or 12,500.50, as it did in
  0.99.14. A run of digits that is not one number is read part by part (2026 in 1.5.2026).
- Without it, the substring hits it always had (412500 for 12500), and the value's forms: nothing
  that matched in 0.99.14 stops matching. A hit inside another value (500 in 1,500) is counted, and
  not listed in `forms`.
- In a CSV file, a comma outside quotes ends a cell: `INV-1,12,500,paid` (12 and 500) is not 12,500,
  and a quoted `"12,500"` is.
- An ambiguous form is read as `aggregate_table` reads it: 12.500 is 12.5.
- `forms` is there only when a line matched in a form other than the query as written: a search for
  41877 in a CSV file of orders returns what 0.99.14 returned, byte for byte.

The search reads only the digits around each place where the value's last digits appear, so it
stays linear: 22.7 MB of ledger lines that each hold those digits several times took 1.3 to 1.6 s,
against 0.3 s for a word.

### Running headers and footers

New in 0.99.15. A PDF prints its running header or footer on each page ("Confidential", "Page 3 of
9"), and an exact count of a word in it counted it once a page. The PDF extractor now finds such
lines: a line among the first or last 6 lines of a page that is at the edge of 3 pages or more, or
of 2 pages and half the pages, compared with its page number left out ("Page 1 of 9" is "Page 2 of
9", "עמוד 3 מתוך 9" is "עמוד 4 מתוך 9"; "Invoice 1001" is not "Invoice 1002"). Table rows never
count. In exact and regex mode, with or without `group_by`, a match on such a line is left out of
`total_matching_lines`, the matches, the last match and the groups, and counted apart:

| Field | Meaning |
|---|---|
| `running_header_lines` | How many matches are on running lines. |
| `running_header_example` | The first of them: `{ line, page?, section?, text, running_header: true }`. |
| `running_header_note` | "running_header_lines are matches in a header or footer repeated on the pages, like running_header_example. They are not in total_matching_lines." |

Only PDFs uploaded with 0.99.15 have these lines (`DocumentMeta.runningLines`). Keyword search does
not change, and the step still says "N matching lines", without them.

## `aggregate_table`

New in 0.8.1. Counts, sums, averages, minimums and maximums over the rows of one table of a
document, with filters and groups, exactly: it reads every row once, and runs no code. A model that
adds up thousands of rows by reading them needs hundreds of calls and gets it wrong; this answers
in one. Its description, as the model sees it:

> Count, sum, average, or find the minimum or maximum over the rows of a table in an attached file:
> a CSV or TSV file, a sheet of an Excel workbook, or a table written as | cell | rows (in Word,
> PowerPoint, PDF or HTML files). It can keep only the rows that match filters, and group them by up
> to 3 columns (a date column by year, month or day). Its numbers are exact, as it reads every row
> it has (it says when a file was read in part): use it instead of reading rows to add them up or
> count them. Columns are named as in the table's header row; a letter (C) or a number (3) works
> too. Each group lists the lines of its first rows, to cite.

Until 0.99.15 it said "as it reads every row", which a workbook read in part does not do. Since
0.99.17, when a workbook is among the question's files, its last sentence is "Each group lists
where its first rows are, to cite." in place of "Each group lists the lines of its first rows, to
cite.", as the groups then give their rows (`row_numbers`).

| Argument | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `document_id` | string | yes | | The document. |
| `table` | string | no | the first | A sheet's name or number in a workbook ([Workbooks](#workbooks) says how a sheet is chosen); a table's number in other files (1 is the first `\| cell \|` table). |
| `metrics` | string[] | no | `["count"]` | `"count"`, or an operation and a column: `"sum:Revenue"`, `"avg:Price"`, `"min:Date"`, `"max:Amount"`, `"count_distinct:Customer"`. |
| `group_by` | string[] | no | none | Up to 3 columns. A date column may end in `:year`, `:month` or `:day` (`"Date:month"` groups 2026-03-14 and 14/03/2026 under 2026-03; until 0.99.15, ISO dates only). |
| `filters` | `{ column, op, value }[]` | no | none | Rows kept: all must match. `op` is `=`, `!=`, `>`, `>=`, `<`, `<=`, `contains`, `not_contains`, `starts_with`, `empty` or `not_empty`. Two numbers compare as numbers; since 0.99.15 dates compare as dates (ISO, or day and month in the column's order), and the declaration says so (it said "ISO dates (2026-03-01) as text"); other text as text, ignoring case. A cell that is not a number is neither more nor less than a number. |
| `order_by` | `"metric"` \| `"key"` | no | `"metric"` | The largest value of the first metric first, or the groups by their values, in order (months in time order). |
| `limit` | integer | no | 50 | Groups shown, 1 to 200. |
| `header_rows` | integer | no | found | The rows of the header, 0 to 5, below a title row. Leave it out: the header is found (below). |
| `include_total_rows` | boolean | no | `false` | Declared: "Total and subtotal rows are left out of the metrics, and listed. true counts them. Defaults to false." New in 0.99.15. |
| `show_rows` | integer | no | none | Declared: "Also list this many rows (up to 50): those with the largest value of the first metric's column, the smallest for min." New in 0.99.15. |
| `join_pages` | boolean | no | `true` | Declared: "PDF: a table continued on the next page is read as one. false reads each page's table alone. Defaults to true." New in 0.99.15. |
| `date_order` | `"day-first"` \| `"month-first"` | no | read from the column | Declared: "Pass it only when the document (a header, a note) or the user's question says how its dates are written, never from the language of the question. By default the order is read from the column's values, and the result says how." New in 0.99.15. |

The tables it reads:

- **A CSV or TSV file:** the whole file. The separator is found from the first lines (comma,
  semicolon, tab or `|`); quoted fields may hold separators, quotes and line breaks. Its first line
  is the header, or its second when the first holds one value only (a title).
- **A sheet of a workbook**, as the XLSX extractor writes it (`Row 7: | a | b |`, and since 0.99.15
  `Row 7 (hidden): | a | b |` for a row Excel hides). Its header is
  the rows above its first row with a number, up to 3, joined column by column with " / " ("Q1 /
  January"), a header cell left empty by a merged cell taking the one to its left; a year (1900 to
  2100) in a header row is a name. A first row with one value over rows of more is a title, left
  out. A first row of numbers means no header: the columns are named by their letters. The lines
  after a sheet's rows (`Hidden columns:`, `AutoFilter:`, its notes) are not rows
  ([Workbooks](#workbooks)).
- **A `| cell |` table** of a DOCX, PPTX, PDF, HTML or Markdown file: a run of such lines, numbered
  in the order of the file. Its header is found as for a sheet; a Markdown separator row is
  skipped, and a row the same as the header, found again inside the table (a PDF repeats it on each
  page), is not a row; since 0.99.15, each row of a header of two or three rows. A PDF table that
  runs across pages is one table ([PDF tables across pages](#pdf-tables-across-pages)).
- **A row split at 2,000 characters**, as ingest splits every long line, is read whole again since
  0.99.15. Until then the row was left out: a sheet of 5 rows gave `rows_read` 4, and its 400,000
  was missing from the sum.

A column is named as in the header (case and spaces ignored), by its letter (`C`) or number (`3`),
or by the lower part of a joined header ("הכנסות" for "פברואר / הכנסות") when only one column has
it. A letter or a number names a column only when no column has that name; until 0.10.0 a letter
named one only in a sheet with no header. Numbers are read as people write them: `1,234.5`, `-12`, `(1,200)` for a negative, `₪4,750`,
`$ 12.00`, `12%` (12), `1 234`, `12,5` (a decimal comma), `1.234,56`. A space, a no-break space or
an apostrophe is read only between thousands (`1 234 567`, `1'234.5`): since 0.99.10 digits spaced
another way, a date or a phone number (`2026 03 14`, `052 123 4567`), are not a number, and
`(-100)` is -100 (it was 100). Since 0.99.15 also direction marks, more minus signs and a trailing
minus, as [Numbers](#numbers) says. A sum or average leaves out
cells that are not numbers, and says how many (`values_not_numbers`), with samples since 0.99.15.
`min` and `max` of a date column give its earliest and latest date, in ISO form
([Dates](#dates)). Total and subtotal rows are left out of every metric
([Total and subtotal rows](#total-and-subtotal-rows)). Up to 10,000 groups are counted one by one;
rows of further groups are counted in `other_rows`.

Result:

| Field | Type | Meaning |
|---|---|---|
| `document` | string | The file name. |
| `table` | string | The table read: "the CSV file", "Sheet 2: Sales", "table 3 of 5". A hidden sheet's name ends in " (hidden sheet)" since 0.99.15: "Sheet 1: Lookup (hidden sheet)", whether the call named it or it was read as the first sheet ([Workbooks](#workbooks)). |
| `sheet` | string, optional | A workbook: the sheet read, by its name ("Sales"), after `table`. Text of the document. New in 0.99.17. |
| `tables_in_file` | number, optional | Sheets or tables in the file, when more than one. |
| `header_line` | number | The line of the header's last row (0 with no header). |
| `header_row` | number, optional | A workbook: the Excel row of the header's last row, after `header_line`, when it is certain. New in 0.99.17. |
| `header_rows`, `title` | optional | The header's rows, when not one, and a title row left out. |
| `columns` | string[] | The column names, up to 60. |
| `rows_read`, `rows_matched` | number | The table's rows, and those the filters kept. |
| `total_groups` | number, optional | Groups found, with `group_by`. |
| `groups` | array | One entry a group: `group` (the value of each group-by column, as its first row writes it), each metric by its name (`count`, `"sum:Revenue"`: null when no row of the group had a number there), `rows` when `count` was not asked, since 0.99.15 `extreme_lines` for a `min` or `max` ([below](#the-rows-of-a-minimum-or-a-maximum)), and `lines`, the lines of its first 3 rows. Since 0.99.17, for a workbook, `extreme_rows` after `extreme_lines` and `row_numbers` after `lines`: the same rows by their Excel row, given only when every row of the list has a certain one. The entries of `total_rows_left_out`, `total_rows_counted`, `possible_total_rows`, `printed_total_check` and `top_rows` then also give their `row` after their `line`. |
| `note` | string, optional | "N of the M groups are shown…", when `limit` cut them. |
| `cite` | string, optional | When a group was found: how to cite the first group's rows, with the file's name, as "Cite the lines listed in your answer, like [[orders-2026.csv:L5, L10, L15]]."; for a workbook, by its sheet and Excel rows, as "Cite the rows in your answer by sheet and Row number, like [[budget.xlsx:Sales:Row 5, Row 9]]." (citation marks since 0.99.17) (when each of the rows is certain; otherwise the lines). Over a table shown in full, Flash-Lite answered with the count alone. Its last field. New in 0.10.0, for a table sent whole (`ToolOptions.inline`) only, in the line form; since 0.99.17 over searched files too, and in the row form for a workbook. |
| `filter_note` | string, optional | A filter whose value names a column, compared with that column's cell in each row: "Each row's \"Q1 / Actual\" was compared with its own \"Q1 / Budget\" (>), as the filter's value names that column." New in 0.10.0. |
| `values_not_numbers`, `other_rows`, `repeated_header_rows`, `irregular_rows` | optional | Cells left out of a metric, rows of groups past 10,000, header rows found again inside the table, and rows with values past the header's columns (a sign that the header was read wrong). |
| `total_rows_left_out`, `total_rows_counted`, `possible_total_rows`, `printed_total_check`, `total_rows_note` | optional | The total and subtotal rows of the table ([below](#total-and-subtotal-rows)). New in 0.99.15. |
| `top_rows_by`, `top_rows`, `top_rows_note` | optional | With `show_rows` ([below](#the-rows-of-a-minimum-or-a-maximum)). New in 0.99.15. |
| `values_not_numbers_samples`, `values_not_numbers_kinds`, `values_not_compared`, `currencies`, `numbers_stored_as_text`, `unlisted_text_numbers_note`, `formula_zeros_left_out`, `percent_note` | optional | What the numbers of the metrics left out, mixed or read in percent points ([Numbers](#numbers)). New in 0.99.15. |
| `date_order`, `date_filters`, `date_note`, `dates_not_compared` | optional | How the dates were read ([Dates](#dates)). New in 0.99.15. |
| `hidden_rows_matched`, `without_hidden_rows`, `filter_active`, `hidden_note` | optional | Rows matched that Excel hides ([Workbooks](#workbooks)). New in 0.99.15. |
| `tables_split` | object, optional | A PDF: the table read was split from the table above or below it, in one run of `\| cell \|` rows: `{ before?, after?, note }` ([Two tables in one run of rows](#two-tables-in-one-run-of-rows)). New in 0.99.15. |
| `coverage` | object, optional | `{ complete: false, rows_not_read, first_row_not_read?, note }`: rows of the table that were not read ([A file read in part](#a-file-read-in-part)). New in 0.99.15. |
| `pages`, `continued_without_header` | optional | A PDF table read across pages ([below](#pdf-tables-across-pages)). New in 0.99.15. |
| `older_version_note` | string, optional | The file was read by an older version of the library ([below](#files-read-by-an-older-version)). New in 0.99.15. |

The fields of 0.99.15 come after the other fields of 0.99.14 and before `note`, `groups` and
`cite`, area by area: total rows, top rows, numbers (`dates_not_compared` among them), dates, the
rows of a workbook (`coverage` first, `tables_split` after the hidden rows), PDF pages, then
`older_version_note`. Each comes only when it
has something to say: a result over a table that none of them applies to is what 0.99.14 returned.

```json
{
  "document": "orders-2026.csv",
  "table": "the CSV file",
  "header_line": 1,
  "columns": ["OrderId", "Date", "Region", "Product", "Amount"],
  "rows_read": 5000,
  "rows_matched": 1250,
  "total_groups": 5,
  "groups": [
    { "group": { "Region": "Center" }, "avg:Amount": 535.27, "rows": 250, "lines": [5, 10, 15] },
    { "group": { "Region": "East" }, "avg:Amount": 530.85, "rows": 250, "lines": [3, 8, 13] }
  ]
}
```

Errors say what to change: "No column \"Profit\" in this table. Its columns are: …", "\"הכנסות\"
names 3 columns of this table: …. Name one of them in full.", "No sheet \"nope\" in this workbook.
Its sheets are: 1: Sales Summary, 2: Sales, …. Name one of them, or give its number." (since
0.99.15, up to 60 sheets), "This file has no table to aggregate…". Since 0.99.13 the errors that list the
table's columns reach events, steps and SSE as "No such column in this table, which has 6
columns." or "Ambiguous column: the name given matches 3 of the 6 columns of this table." (for a filter's value: "the value of a filter matches 2 of the 6 columns"), with no
column name, and since 0.99.15 the errors that list its sheets as "No such sheet in this workbook,
which has 6 sheets." or "Ambiguous sheet: the name given matches more than one of the 6 sheets of
this workbook."; the model still gets them whole
([tool errors that quote the document](./events.md#tool-errors-that-quote-the-document)). `evidence` cites the header line and each
group's lines, and since 0.99.15 the lines of `extreme_lines`, `top_rows` and the total rows. A
result dropped to make room keeps, besides `document`, `dropped: true` and its own note, `table`,
`rows_matched`, `total_groups` and its first 30 groups, since 0.99.17 `sheet` and `header_row`,
and since 0.99.15 `coverage`,
`hidden_rows_matched`, `without_hidden_rows`, `filter_active`, `date_order`, `date_filters`,
`date_note`, `total_rows_left_out` and `total_rows_counted` (with their `_count`),
`printed_total_check`, `numbers_stored_as_text` as its counts alone (`{ "sum:Amount": { "count": 4 }
}`, without the samples, which quote cells), `numbers_stored_as_text_note`,
`unlisted_text_numbers_note`, `formula_zeros_left_out`, `formula_zeros_note` and `tables_split`
(its table and line numbers and its fixed note, which quote no cell)
([`stubResult`](./ask.md#stubresultcall-result-hadfiles)). It keeps no other field: not
`possible_total_rows`, `top_rows`, `values_not_numbers` and its samples, `dates_not_compared`,
`pages` or `continued_without_header` (its `table` still says "table 1 of 2"). Its
groups keep their values, so a column stored all as text still shows `sum: null`, now with the
count and the note that say why.

A filter that orders a column (`>`, `>=`, `<`, `<=`) against a value that is not a number and
names a column (its full name, the lower part of a joined header, or a letter when the filter's own
column is a letter too: `C` > `B`) compares the two cells of each row, since 0.10.0: `{ "column":
"Q1 / Actual", "op": ">", "value": "Q1 / Budget" }` keeps the rows that spent more than their Q1
budget. Two numbers compare as numbers and two texts as text; a number against a text, or an empty
cell, does not match. The result says so in `filter_note`. A value that is the lower part of
several columns is an error that names them. Before, the value was compared as text: the filter
matched no row, and said nothing of why. `=`, `!=` and the text filters keep a value that is also a
column's name as a value ("Department" != "Total"). The description the model sees does not
mention it: the models write such filters unasked.

### Total and subtotal rows

New in 0.99.15. A sheet that ends in a row "סה"כ | | 600" summed to 1,200 in 0.99.14: the total
was added to the rows it totals, and `count` and `max` counted it too. Now total and subtotal rows
are left out of every metric (`count`, `sum`, `avg`, `min`, `max`, `count_distinct`), of
`rows_matched` and of the groups, before the filters. `rows_read` still counts them. With
`include_total_rows: true` they are counted, as in 0.99.14, and still listed.

A row is a total when:

- **the workbook marks it** (an XLSX uploaded with 0.99.15): a cell of the row holds a SUM,
  SUBTOTAL or AGGREGATE of two or more cells of its own column above it (or below, for a total at
  the top), or a structured reference to an Excel table's column (`SUBTOTAL(109,[Amount])`); or the
  row is the totals row of an Excel table. A row total (`SUM(B5:D5)`), a running balance in another
  column, an average and a formula over another sheet are not marks;
- **or its label and the table say so.** The row's first cell with a value starts with סה"כ (in
  any of its spellings: סה״כ, סה''כ, סה'כ, סהכ, and with typographic quotes), סך הכל, סיכום, Total,
  Totals, Subtotal, Grand total, ends in "Total" ("Kansas Total", as Excel's Subtotal command
  writes), or is "All" (pandas). "Totally Spies" and "Allianz" are not labels. The label is
  exact when it is the word alone, the word and a qualifier (כללי, לתשלום, general, due, a year,
  a currency), or the word and a value of the rows it closes ("סה"כ צפון" after the rows of
  צפון; for "Kansas Total", "Kansas" must be a value of the rows above). Then:
  - in a table with key columns (text columns other than the label's that 90% of the rows above
    fill, from 2 rows on), at least one of the row's key cells is empty (any one, not all of
    them), and its label is exact, or a number of the row is the sum of the rows above it, or the
    label starts with a Hebrew total word (סה"כ, סך הכל, סיכום), whatever follows it: "סה"כ הוצאות
    משרד" with an empty key cell is a total, where "Total office spend" with no sum is only a
    possible one. A row with no text at all is a total when more than half of its numbers (ids and
    row numbers aside), a metric's among them, are sums of the rows above it;
  - in a narrow table (no key columns), the label is exact, or a number of the row is the sum of
    the rows above it. "All" and "סיכום" alone are names too (a bundle, a summary task): they need
    the sum;
  - a label after a year or a date (`2024 | סה"כ | 300`), in any table: when the row's first cells
    are numbers or dates, none of them in an id column, the label is the first cell after them
    that does not start with a digit. It needs to be exact, or the sum; a row with neither is data.

  A sum matches within half a unit of the decimals it is written with, over the rows since the
  last total, all the rows above, or the subtotals above; for a row with a total word, over 2 rows
  or more under a Hebrew word and 3 or more under an English one. A cell filled from a merged cell
  above it counts as empty.

A row that only looks like a total stays in the metrics, and is listed in `possible_total_rows`:
an average row (ממוצע, Average), a VAT row (מע"מ) or a carried-forward row; a label with no sum of
the rows above in a narrow table ("Total Energies" with 350 after 100 and 250, a sum of 2 rows
only); an English label that is not exact, with an empty key cell and no sum; the word alone or
with a qualifier on a row whose key cells are all filled. A row whose amount happens to be the sum
of 3 rows or more above it, with such a label, is taken for a total: it is listed with its values,
so the model can see it.

```json
{
  "document": "expenses.csv",
  "table": "the CSV file",
  "header_line": 1,
  "columns": ["Supplier", "Region", "Amount"],
  "rows_read": 4,
  "rows_matched": 3,
  "total_rows_left_out": [{ "line": 5, "label": "סה\"כ", "values": { "Amount": "600" }, "why": "a total label, its key cells empty" }],
  "printed_total_check": [{ "column": "Amount", "line": 5, "printed": 600, "rows_add_to": 600, "match": true }],
  "total_rows_note": "1 total or subtotal row was left out of the metrics and rows_matched (rows_read counts them). include_total_rows: true counts them.",
  "groups": [{ "sum:Amount": 600, "count": 3, "lines": [2, 3, 4] }]
}
```

| Field | Meaning |
|---|---|
| `total_rows_left_out` | The total rows that pass the filters, at most 20: `{ line, label?, values, why }`. `label` is the cell of the total word; `values` are the row's cells of the metrics' columns as written (for `count` alone, its number cells, up to 8), cut to 80 characters; `why` is a short reason: "a total label, its key cells empty", "a SUM or SUBTOTAL formula", "the totals row of an Excel table", "the sum of the rows above, with no label". `total_rows_left_out_count` counts them past 20. |
| `total_rows_counted` | In its place with `include_total_rows: true` (and `total_rows_counted_count`). |
| `possible_total_rows` | Rows that look like a total and were counted, in the same shape, at most 20 (and `possible_total_rows_count`). |
| `printed_total_check` | For each `sum` column, when a total row (not a subtotal) prints a number there: `{ column, line, printed, rows_add_to, match, over? }`. `rows_add_to` adds every row of the table that is not a total, before the filters, leaving out what Excel's SUM leaves out; `match` allows half a unit of the printed decimals. `over` says "all rows of the table, before the filters" when the call has filters, or "the rows Excel shows, without the hidden ones" for an Excel table's `SUBTOTAL(109)`. A MAX or COUNT total is not checked. |
| `total_rows_note` | One sentence for each kind of row listed. |

The labels and values are text of the document: they reach events only inside the result, with
`eventResults: true`, and the step still says "N rows". Documents stored before 0.99.15 get the
label rules; the formula and Excel-table marks need a new upload. The rows are told apart in one
pass, at about 15% more time over a CSV file of 100,000 to 200,000 rows.

### The rows of a minimum or a maximum

New in 0.99.15. A `min` or `max` cited the lines of its group's first 3 rows, so "who earns the
most" named someone else. Each group of a call with `min:` or `max:` metrics now has
`extreme_lines`, as `{ "max:Pay": [3, 5] }`: the lines of the rows that hold the value, each tied
row up to 5 (for a date column, its earliest or latest). `lines` does not change.

`show_rows: N` (1 to 50) lists rows too: `top_rows_by`, and `top_rows` as
`[{ line, cells: { "<column>": "<cell>" } }]`, the N rows matched with the largest value of the
first metric's column (the smallest for `min`), ties in the order of the table, over all groups.
For a first metric with no column (`count`, `count_distinct`) they are the first N rows matched, and
`top_rows_by` says "the order of the table". Total rows left out are never top rows. A row shows
its cells with a value, at most 30, each cut to 120 characters; past about 12,000 characters the
list stops, with `top_rows_note`: "Only the first N rows fit: ask for fewer rows, or filter."

### Numbers

Since 0.99.15 a cell is read as a number as a person reads it, in more of the ways files write it:

- **Direction marks** (LRM, RLM, ALM, the embeddings and isolates) are ignored anywhere in a cell,
  in numbers and in group keys and `=` filters. "‏-100" is -100, the Hebrew locale's currency form
  "‏‎-1,234.50 ‏₪" is -1,234.5, and "שולם" with an RLM is one group with "שולם". In 0.99.14 a ledger
  of credits written so summed to 500 instead of -734.5.
- **Minus signs**: U+2212, the hyphens U+2010 to U+2012, the en dash, and the full-width and small
  forms are a minus. The em dash is not: "—100" is not a number, and "—" alone is nothing. A
  trailing minus is a minus ("1,234.50-", "1,234.50 ₪-"), and "(100-)" is -100.
- **More currencies**: `US$`, `C$`, `A$`, `CAD`, `AUD`, `JPY`, `￥`, and a currency or `%` outside
  brackets (`₪(1,234.50)`, `(100)%`). `0,500` is 0.5.
- **Typographic apostrophes between thousands**: U+2019 (’) and U+02BC (ʼ) are read as the ASCII
  apostrophe is, the Swiss way: `1’234.50` is 1234.5, `12’345’678` is 12345678. Each is read only
  between a group of 1 to 3 digits and groups of exactly 3, so `1’23`, `12’3456` and `1500'` are
  not numbers, and `'1500` (Excel's text mark written into the value) stays text, reported in
  `values_not_numbers`. In a workbook, a text cell `1’234.50` is a number stored as text.
- **Leading zeros**: `=` and `!=` compare as text when the cell or the value starts with a zero
  before a digit: `= 123` no longer matches "000123". "0.5" is still a number.
- **Exact sums**: each number is added as a whole number of its written decimals, so 5,000 amounts
  in cents give 2,499,249.5 (not 2,499,249.49999996), and a sum has the most decimals of any cell.
  An average is that sum over the count, rounded half away from zero to the cells' decimals plus 2,
  at most 15 significant digits: avg(1, 2) is 1.5, avg(1, 2, 2) is 1.67, avg(0.1, 0.2, 0.2) is
  0.167. `min` and `max` are values of cells, as before.

What a metric left out, or mixed, the result says, each field only when it applies. They quote
cells, so they reach events only inside the result, with `eventResults: true`.

| Field | When, and what it holds |
|---|---|
| `values_not_numbers_samples` | With `values_not_numbers`: up to 3 cells for each metric, as `{ line, value }`, cut to 40 characters. |
| `values_not_numbers_kinds` | A sentence: how many of those cells are formulas with no value (`=…`) and how many are times or durations (`36:00`, which are not summed). |
| `values_not_compared`, `values_not_compared_note` | An order filter with a number (`>`, `>=`, `<`, `<=`) met cells that are not numbers ("n/a" > 8): `{ "<column>": { count, samples } }`. |
| `currencies`, `currencies_note` | A sum or average added amounts in more than one currency: the cells of each sign, `{ "₪": 2, "$": 1 }`. ILS, NIS and ש"ח count as ₪, USD as $, EUR as €, GBP as £. Counted per row, so a filter that keeps one currency's rows reports nothing; with `group_by`, the note says in how many groups. |
| `numbers_stored_as_text`, `numbers_stored_as_text_note` | A workbook: cells that hold a number the workbook stores as text ("1,234.50" typed as text, "00123", a text result of a formula). They are left out of `sum`, `avg`, `min` and `max`, as Excel's SUM leaves them out, and always reported, with `{ "<metric>": { count, samples } }` and the note "N cells hold numbers that the workbook stores as text. Excel's SUM leaves such cells out, and so did this metric: say so in your answer, and add them only if the user wants them counted." An amount column stored all as text gives `sum: null` and this field, never a silent 0. N counts each cell once, however many metrics read it. They are not counted in `values_not_numbers`. |
| `unlisted_text_numbers_note` | The workbook stores more numbers as text than were listed at upload (4,096 runs of cells): those past the list were counted as numbers, and the note says how many. It is given when a metric read a number in a column, and on a line, where such a cell may be: the workbook keeps, for each column of each sheet with cells past the list, the first and last line of those cells (`CellList.unlistedSpans`), so a column or a sheet of real numbers gets no note, even between them. A list without those spans (past 1,024 of them, or from an extractor of your own) is read by its lines alone: every column between the first and the last line of the cells not listed gets the note. |
| `formula_zeros_left_out`, `formula_zeros_note` | A workbook that asks to be calculated when it is opened (`fullCalcOnLoad`, as XlsxWriter and openpyxl write): a formula's stored 0 may never have been calculated, so it is left out, and counted for each metric. That includes every cell of an array formula's range, which holds the formula in its first cell only. Other stored values of formulas are kept. |
| `percent_note` | A metric read cells written with `%`: they are in percent points (12.5% is 12.5). When the same metric also read plain numbers, it says how many of each, since 0.125 is not 12.5%. |

The text-stored numbers and formula zeros need a workbook uploaded with 0.99.15
(`DocumentMeta.textNumberCells`, `formulaZeros`); in an older one they are numbers, as before.
"Always reported" holds for a result shortened later to make room too: it keeps the counts of
`numbers_stored_as_text` (without its samples), its notes, `formula_zeros_left_out` and
`formula_zeros_note`, and none of the other fields of this table ([above](#aggregate_table)).

### Dates

New in 0.99.15. One reader of dates serves filters, `:year`, `:month` and `:day` groups, `min`,
`max`, `order_by: "key"` and a filter whose value names another column ("Shipped" > "Ordered").
In 0.99.14 only ISO dates were dates: `>= 01/03/2026` matched every row, as the cells were compared
as text, `min` and `max` of such a column were null, and a `:month` group was keyed by the whole
date.

- **What is a date:** ISO and other year-first forms (`2026-03-14`, `2026/03/14`, `2026.03.14`),
  with a time and a zone, which is ignored; and day and month first (`14/03/2026`, `14.03.2026`,
  `14-03-2026`, `2.4.2026`, `01.03.26`), with the same separator twice, a year of 2 or 4 digits, and
  a time (`HH:MM`, seconds, AM and PM). Direction marks around a date are ignored. Not dates: two
  parts (`14.03` stays a number), a year of 1 or 3 digits, mixed separators, month names, and a day
  the calendar does not have (`31/04/2026`, `29/02/2025`, and Excel's `1900-02-29`). A two-digit
  year follows Excel's rule: 00 to 29 are 2000 to 2029, 30 to 99 are 1930 to 1999.
- **YY-MM-DD with dashes** (`26-03-14`, `24-12-31`): two digits, a dash, two digits, a dash, two
  digits, which could be year first, as DuckDB first guesses. They are read day and month first,
  never year first, and prove no order. One that fits only day first (`24-12-31` is 24 December
  2031) is read so, and `date_note` says that it could also be year-month-day: "2 cells of
  "Created" could also be year-month-day with a year of 2 digits (24-12-31): they were read day,
  month, year, and prove no order; if the file writes the year first, these dates are wrong: say so
  in your answer." Under month first given (`date_order`, or the order of the upload), which they
  do not fit, they are no dates, counted in `values_not_dates`, and the sentence says they were not
  read. One that fits day and month both ways (`05-03-07`) is an ambiguous cell like any other, read
  in the column's order (day first by default), with no such sentence. One that fits neither
  (`99-03-01`) is no date.
- **Groups:** `:year` gives `2026`, `:month` `2026-03`, `:day` `2026-03-14`, whatever the form. A
  cell that is not a date is a key of its own. `order_by: "key"` on a date column sorts by date.
- **`min` and `max`** give ISO: `2026-03-14`, or `2026-03-14 09:30` for a date with a time.
- **Filters:** a value that reads as a date is read in the column's order. A date alone is the whole
  day: against `2026-03-31`, the cell `2026-03-31 17:30` is equal, so `<=` keeps it and `>` does
  not (in 0.99.14 a range lost its last day). A month (`2026-03`) or a year (`2026`) is the period:
  `=` keeps its days, `>=` starts on its first day, `<=` ends on its last. A cell that is not a date
  never matches a date comparison but `!=`; those cells are counted in `dates_not_compared`, with
  samples.

**The order of day and month** is decided for each column, from all its rows, hidden and total rows
included, before the filters. A cell such as `25/04/2026` proves day first, `04/25/2026` month first;
`05/05/2026` is the same either way, and ISO proves nothing. In this order:

1. **Given:** the `date_order` argument of the call, else the order the file was uploaded with
   ([`IngestInput.dateOrder`](./library.md#ingestinput)). Nothing is inferred then: a cell that
   fits only the other order is not a date (counted in `values_not_dates`), and a filter value that
   fits only the other order is compared as text.
2. **The column's own proof.** When its cells prove both orders, the order is `"conflict"`: each
   proof cell is read the only way it fits, and the ambiguous ones by the order most proof cells
   show. A tie, as many proof cells of each order, counts as no proof (decision 53): the
   ambiguous cells are read by the order borrowed, as in step 3, and the entry keeps
   `order: "conflict"`, `tie: true` and the counts.
3. **Borrowed**, when the column proves nothing or ties: from the other date columns of the same table,
   then from the rest of the file (the columns of its other tables and sheets, and the custom date
   formats a workbook's styles name, `dd/mm/yyyy` or `mm/dd/yyyy`, as one lender). **Each lends the
   order it decided by majority**, not the sum of its cells: a column of 3 cells that fit only
   day first and 1 typo that fits only month first lends day first (until the 0.99.15 build's
   review, the typo stopped the lending). Only a date column lends in the table (80% of its values
   that start with a digit are dates, not all with a two-digit year); the other tables count only
   cells that are wholly a date with a four-digit year. **A column with as many proof cells of
   each order decides no order:** it lends nothing and blocks nothing, and the next lender decides
   (the other columns of the table, then the file); with only such columns, the fallback is used,
   and `date_note` says that the other dates show both orders equally (decision 54).
   **When two lenders decide opposite orders, nothing is borrowed:** the fallback is used, and the
   result says so in `borrow_conflict`. **The table wins over the file:** an order borrowed from
   the table is kept when other tables of the file decide the opposite order, and the result flags
   it in `file_disagrees` and `date_note`. **The borrowing column names its lenders** in
   `borrowed_from`, with how many of each lender's cells fit only the other order (its typos,
   read the only way they fit, as any proof cell is) and their first lines, and `date_note` says
   so when the borrowing column has cells that fit both orders. Those cells are not in
   `values_not_dates`, which is for cells that do not fit an order given. When the call also uses
   the lending column, its own entry reports them too (`order: "conflict"`, its `month_first` or
   `day_first`, and the sentence that the column mixes orders).
4. **The fallback:** [`LargeFilesOptions.dateOrder`](./library.md#largefilesoptions),
   `"day-first"` by default, said with `assumed: true`.

A call that uses no date does no date work. A call reads the table a second time, never a third,
when a column it uses, or an ambiguous filter value on it, turns out to be in the other order.

```json
{
  "document": "orders.csv",
  "table": "the CSV file",
  "header_line": 1,
  "columns": ["Order", "Date", "Amount"],
  "rows_read": 4,
  "rows_matched": 3,
  "date_order": { "Date": { "order": "day-first", "ambiguous_read_as": "day-first", "basis": "column", "proof_cells": 2, "ambiguous_cells": 1, "day_first": { "cells": 2, "lines": [3, 5] }, "assumed": false } },
  "date_filters": [{ "column": "Date", "op": ">=", "value": "01/04/2026", "read_as": "2026-04-01", "how": "day-first, as the column's dates prove" }],
  "groups": [{ "count": 3, "min:Date": "2026-04-03", "max:Date": "2026-05-05", "extreme_lines": { "min:Date": [2], "max:Date": [4] }, "lines": [2, 3, 4] }]
}
```

| Field | Meaning |
|---|---|
| `date_order` | For each date column the call used whose dates are written day and month first: `order` (`"day-first"`, `"month-first"` or `"conflict"`), `ambiguous_read_as`, `basis` (`"argument"`, `"forced"`, `"column"`, `"table"`, `"file"` or `"fallback"`), `proof_cells` and `ambiguous_cells`, `day_first` and `month_first` (`{ cells, lines }`, up to 3 lines of proof), `assumed`, and when they apply `tie` (`true` on a column with as many proof cells of each order, `order` `"conflict"`; since such a column borrows, its `basis` may be `"table"` or `"file"` too), `borrow_conflict` (`{ from, day_first_cells, month_first_cells }`, when lenders decide opposite orders: `from` is `"table"` or `"file"`, and the cells are the proof cells of the lenders that decide an order; a tied column is no lender and is not counted), `borrowed_from` and `lenders_not_listed` (below), `file_disagrees` (`{ order, tables?, date_formats? }`, on a column that borrowed from its table while other tables of the file decide the opposite `order`: `tables` are their numbers, sheet numbers in a workbook, left out when only the workbook's custom date formats decide it, and `date_formats: true` when those formats decide it; numbers only, no name or cell), `two_digit_years` and `values_not_dates`. A column of ISO dates only has no entry; a column whose name is taken twice is named with its letter, `"Date (C)"`. |
| `borrowed_from`, `lenders_not_listed` | On a column whose order was borrowed (`basis` `"table"` or `"file"`): the columns it was borrowed from, all of which decide that order, at most 3, those with the most cells that fit only the other order first (the workbook's date formats by their formats of the other order), then in table and column order; `lenders_not_listed` counts the others. Each is `{ column, other_order_cells, lines? }` for a column of this table, by its name as `columns` gives it; `{ table, column, other_order_cells, lines? }` for a column of another table of the file, by the table's number (the sheet's in a workbook) and the column's number from 1, as other tables' headers are not shown to the model; or `{ date_formats: true, other_order_formats }` for the workbook's custom date formats. `other_order_cells` counts the lender's cells that fit only the other order (0 for a clean lender), and `lines` gives the first 3 of them, lines of the stored text. Names of this table's header, numbers and lines only: no cell text. New in 0.99.15: `"borrowed_from": [{ "column": "Shipped", "other_order_cells": 1, "lines": [5] }]`. |
| `date_filters` | Each filter value written day and month first, as `{ column, op, value, read_as, how }`: `read_as` is ISO (or null when it fits only the other order of a given order), and `how` says why, as "only day-first fits", "the same date either way", "month-first, as most of the column's dates prove", "…, the order the file was uploaded with", "…, the default: no date of the column shows the order". |
| `date_note` | One sentence for each column whose order was assumed (with ambiguous cells), in conflict, or tied: "No date of "Date" or of this file shows whether it is day/month or month/day, so its dates were read day/month, the default; if the file uses month/day dates, these dates are wrong: say so in your answer." When the only other dates of the table and file tie too (decision 54): "The other dates of this table and file show both orders equally, so the dates of "Date" were read day/month, the default; if the file uses month/day dates, these dates are wrong: say so in your answer." A tied column with cells that fit both says where their order came from (decision 53): "Column "Ordered" has as many cells that fit only day/month as only month/day (1 each), so the 1 that fit both were read day/month, as the other date columns of this table prove; say so in your answer if it depends on them." ("as the other dates of this file prove"; or "the default", with ", as the other date columns of this table prove both orders" when lenders decide opposite orders, ", as the other dates of this table and file show both orders equally too" when they tie). With an order given, one for a column whose cells fit only the other order: how many were not read as dates (`values_not_dates`). Values that look year first with a two-digit year (`26-03-01`) prove no order, and a further sentence says so: that they were read day, month, year, or, under month-first given, which they do not fit, that they were not read as dates (they are counted in `values_not_dates`). With `file_disagrees`, for a column with ambiguous cells: "Column "Ordered" was read day/month, as the other date columns of this table prove, but most dates of sheet 2 of this file that show the order are month/day; if the answer depends on these dates, say so." ("sheets 2 and 4", "tables 2, 3 and 4"; with the formats, "…, and the workbook's date formats, are month/day", or alone "the workbook's date formats are month/day"). For a borrowed order whose lenders have cells that fit only the other order, on a column with cells that fit both: "Column "Ordered" was read day/month, borrowed from column "Shipped" of this table, whose dates are mostly day/month, but 1 of its cells fits only month/day (line 5); if the answer depends on these dates, say so." ("columns "Shipped" and "Paid" of this table", "column 2 of sheet 2 of this file", "table 3" in a PDF; "(lines 8 and 9)", "(first lines 18, 19 and 20)" when some of those lines are not listed). On a tied column, or one whose file disagrees, those lenders are named in its one sentence instead: "Column "Ordered" was read day/month, as column "Shipped" of this table proves (though 1 of its cells fits only month/day, line 6), but most dates of sheet 2 of this file that show the order are month/day; if the answer depends on these dates, say so." It comes before the one on two-digit years; none for a clean lender, or for the workbook's formats. |
| `dates_not_compared`, `dates_not_compared_note` | Cells a date filter could not read: `{ "<column>": { count, samples } }`, up to 3 samples as `{ line, value }`. |

`date_order`, `date_filters` and `date_note` name cells by their line, and quote only the model's
own filter values; a result shortened to make room keeps them. `dates_not_compared` quotes cells
(its samples): it reaches events only inside the result, with `eventResults: true`, and a shortened
result does not keep it.

### Workbooks

Since 0.99.15 a workbook is read as Excel shows it (text version 2 of XLSX):

- **A sheet by its name.** `table` names a sheet by its exact name, ignoring case; then as
  "Sheet N" (with its name after a colon, or not); then by number, only when no sheet has that name
  ("2" is the sheet named "2" when there is one); then by a part of a name of 3 characters or more,
  only when exactly one sheet's name holds it. In 0.99.14 "Sales" read the sheet "Sales Summary",
  and a part two sheets held read the first of them. Now the model gets the sheets:
  `"תקציב" is part of the names of 2 sheets: 5: תקציב 2026, 6: תקציב 2027. Name one of them in full, or give its number.`
- **A hidden sheet** is read as any other: with no `table`, the first sheet is read, hidden or not.
  Whenever the sheet read is hidden, the result's `table` ends in " (hidden sheet)"
  (`"Sheet 1: Lookup (hidden sheet)"`), as the workbook's text heads it, so the model can tell the
  user: when it was read as the first sheet, and also when the call named it. A sheet is found by its name with the
  mark or without it: `Lookup`, `Sheet 1: Lookup` and `Lookup (hidden sheet)` all name it. The mark
  is taken off only when no sheet has the text given as its own name.
- **Hidden rows** are written `Row 12 (hidden): | … |`. They stay in the metrics, as Excel's SUM
  counts them. When a row matched is hidden, the result has `hidden_rows_matched`,
  `without_hidden_rows` (`{ rows, values }`: the count, sum, average, minimum and maximum of the
  rows matched that Excel shows, all groups together), `filter_active` (the column of the sheet's
  filter, when it filters) and `hidden_note`, which asks the model to say which number it gives.
- **Merged cells:** the label of a merge down a column (A2:A5) is written again in each row it
  covers, so a group by that column keeps its rows; in 0.99.14 most of them fell under an empty
  key. Never a number, a formula Excel did not compute, or over a cell's own value, and never
  across. The cells filled are kept in `DocumentMeta.filledCells`, so a total row is still told by
  its cells as the file wrote them. A Word table's merged cells (`w:vMerge`) are filled the same
  way.
- **After a sheet's rows**, each only when it applies, so that no row moves: `Hidden columns: D`
  (or `B, D to F`), `AutoFilter: A1:D5` and `, filtering by column B` when it filters, and
  `Notes:` with a line for each note and threaded comment (`Note C3 (comment): …`). Search finds
  them; they are not rows.
- **Formats** on the `Columns:` line: a column whose number format changes what a person sees gets
  its code and a made-up example, `B: #,##0,,"M" (e.g. 12345678 shown 12M)`, and a column of
  mixed formats lists them with their row counts. The cells keep their raw numbers, so sums do not
  change, but for two cases: an identifier format writes the cell as Excel shows it
  (`012345678`, `052-1234567`), and a currency sign is written with the number (`₪1200.5`), which
  `currencies` counts. A currency bracket may name its locale by an LCID (`[$₪-40D]`), a BCP-47
  tag (`[$₪-he-IL]`) or Excel's private tag of its Euro formats (`[$€-x-euro1]`,
  `[$€-x-euro2]`: `€ 1,200.50`).

### A file read in part

New in 0.99.15. A workbook with more text than `maxTextBytes`, which 0.99.14 refused, is read up
to the limit: its rows are kept while they fit, `[Not read: 895 more rows of this sheet, rows 2,107
to 3,001, past the most text kept from one file]` is written where they stop, and each later sheet
keeps its heading and a `[Not read: …]` line with its rows counted (or not counted, past the time
and unpacking limits). [`DocumentMeta.partial`](./library.md#documentmeta) lists what was not read.
Every tool says so, each only for such a file:

- `aggregate_table` on a sheet cut short: `coverage: { complete: false, rows_not_read,
  first_row_not_read, note }`, where `rows_read + rows_not_read` is the sheet's data rows and the
  note asks the model to tell the user. A sheet not read at all is an error: "Sheet 2 was not read:
  the file holds more than is kept from one file, and the reading stopped before this sheet (it has
  5 rows with values). Tell the user it was not read; …".
- `search_document`: `partial_note`, in every mode.
- `read_document`: `note: "End of the text kept, not of the file. …"` in place of "End of file.".
- `get_document_overview`: `partial`. `analyze_whole_document`: `file_read_in_part: true`, and a
  note.
- The card says "Read in part. … Counts, sums and searches cover only the rows read: say so when
  you answer from them.", and the frame of a file sent whole says "read in part, see the [Not read]
  lines". Steps end in ", partial".

`coverage` also says when CSV records longer than 2,000 characters could not be joined (past the
4,096 splits ingest records): "N rows are longer than 2,000 characters, and could not be read
whole, so they were left out of these numbers: tell the user so."

### PDF tables across pages

New in 0.99.15. In 0.99.14 `aggregate_table` read only the first page of a table that runs across
pages. The PDF extractor now decides at upload which table at the bottom of a page goes on at the
top of the next, and `aggregate_table` reads the two as one table: `rows_read` counts both, the
header repeated on the next page is dropped, `tables_in_file` counts it once, and the result has
`pages: [1, 2]`. So a PDF's later tables are numbered one lower than in 0.99.14. The join needs:

- nothing between the two parts but running headers and footers, and captions that say the table
  goes on ("continued", "cont'd", "carried forward", "המשך", "יתרה להעברה");
- the same number of columns, aligned within 2% of the page's width, on pages of one size;
- the first part ending in the lower quarter of its page;
- the next page starting with the same header, or with rows (up to 3) whose cells fit the first
  part's column types (date, number or text).

A join made on the column types alone may join two tables that only look alike: an unrelated table
with the same columns, at the same places, of the same types, and with no header. No geometry tells
them apart, so the result gives both answers in `continued_without_header`:

- without `group_by`: `{ pages: [2], rows_by_page: { "1": 40, "2": 10 }, without_continuation: { pages: [1], rows_read, rows_matched, values }, note }`,
  where `without_continuation` is the same call over the rows before the page joined that way;
- with `group_by`: `{ pages: [2], note }`, and the note points to `join_pages: false`.

`join_pages: false` reads each page's table apart, as 0.99.14 did. It is read as a flag: `true`,
1, `"true"`, `"1"`, `"yes"`, `"on"` and `"y"` are true; `false`, 0, `"false"`, `"0"`, `"no"`,
`"off"` and `"n"` are false (a string trimmed, in any case); anything else (2, 0.5, `""`,
`"maybe"`, `null`, a list) is taken as not given, so the join stays on. The other boolean arguments
take only `true`, 1, `"true"` and `"1"` as true. Never joined: a table with its
own header, a heading between the two, columns at other places, a table that ends mid-page, a page
of another size, and text extracted with `tables: false`. PDFs stored before 0.99.15 are read page
by page. The join is kept beside the text (`DocumentMeta.tableJoins`); the text itself does not
change.

### Two tables in one run of rows

New in 0.99.15 (decision 39). Two tables with the same columns, one under the other on a PDF page,
are written by the layout pass as one run of `| cell |` rows, with the heading between them as a
row (`| Debits |  |  |`). Until the 0.99.15 build's review they were read as one table and summed
together: the second header was dropped as a header repeated on a page, and only
`repeated_header_rows: 1` hinted at it. Now a new table starts where **a label row is followed
by a repeated header, or a repeated header comes below a gap**:

- **A label row** has exactly one filled cell, in any column (`| Debits |  |  |`, or centered,
  `|  | Debits |  |`), and that cell's text is no number, or a year from 1900 to 2100
  (`| 2025 |  |`; decisions 50 and 52). Followed by a repeated header, it starts the new table, gap
  or no gap, so `aggregate_table` takes it for the new table's `title` (`"title": "Debits"`,
  `"title": "2025"`); the table above ends on the row before it. One filled cell holding an amount
  or another number (`|  |  | 10,262.40 |`, `| 12345 |  |`) is no label row.
- **A gap** is a row listed in `DocumentMeta.tableGaps`. When that row repeats the header, the new
  table starts at it. When the row right under it repeats the header, the new table starts at that
  header, and the row below the gap stays a row of the table above. **A row with two or more filled
  cells never starts a table** (decision 52): a Total row, a data row, or a heading with a date or
  a number in another cell (`| Debits |  | 2026 |`) set off by a gap stays in the table above, and
  so does a data row below a wide step with no header after it. The gap counts only for the row
  right under the row below it, and not across the lines between two parts of a table joined
  across pages. `by` is `"gap"` for a split at a repeated header, and for a label row whose first
  cell is empty below a gap (a centered heading); it is `"label_row"` for any other label row,
  below a gap or not. The stored text has no mark of a gap; the layout pass lists two kinds of
  rows at upload:
  - inside one table found on the page, a row whose step from the row above, baseline to baseline
    (the last line of the row above to the first line of this one), is at least twice the table's
    usual step, the median of those steps (with 0.01 pt of slack for rounding), so one blank row of
    the same pitch is a gap. Never the first row, and never in a table of fewer than 3 rows; a table
    of even rows has none. Rows 16 pt apart, then the next header 32 pt below, is one: 32 pt is
    within the 4 font sizes that keep rows in one table;
  - the first row of a table the layout pass found on its own and wrote right under another table,
    with no other text between them (a step over 4 font sizes, or other columns).

  The list holds lines of the stored text, from 1, at most 4,096 (rows past that keep the label
  rule only). A PDF stored before 0.99.15 has none: the label rule still applies to it.
- **A repeated header** is a row equal to a row of the header of the table above, ignoring case
  and spaces, as the header is found by default (a title row left out, then the rows above the first
  row with a number, up to 3). `header_rows` changes no split and no table's number.

A label row with no repeated header after it stays a row of its table: the sections of a P&L
(Operating, Marketing), or a `| Subtotal |  |` row. A header repeated with neither before it is
dropped as before, and counted in `repeated_header_rows`. At a page break inside a table joined
across pages ([above](#pdf-tables-across-pages)), the header right after the lines between the two
parts never starts a table, and a label row just before the break stays in the table above, so a
joined table that repeats its header on each page reads as before. Tables with different headers
written as one run are not split.

**PDF only** (decision 46). HTML, DOCX, Markdown and PPTX tables keep the boundaries their markup
gives: a report in sections (a `<td colspan="3">Region North</td>` row, the header again, its
rows) stays one table, its repeated headers dropped and counted in `repeated_header_rows` as
before, and its grand total whole. `DocumentMeta.tableGaps` listed on a document that is no PDF
are ignored. CSV files and workbooks are not affected.

`aggregate_table` and `get_document_overview` read the rows the same way, so they number the
tables the same: `tables_in_file` counts both, and the overview's `lines` of the table above end on
the row before the table below starts. The result of the table read says where it was split:

```json
"tables_split": {
  "after": { "table": 2, "line": 8, "by": "label_row" },
  "note": "Line 8 starts table 2 (a row with text in one cell only, then this table's header again), so its rows were read as another table and are not in these numbers. Call again with table: 2 for them."
}
```

`before: { table, line, by }` says the table read starts at `line`, split from table `table` above
it; `after` says table `table` below starts at `line`. `by` is `"label_row"` or `"gap"` ("this
table's header again, below a gap on the page"). For `before` the note reads "This table starts at
line 8 (a row with text in one cell only, then table 1's header again), so it was read apart
from table 1 above it, whose rows are not in these numbers." The field holds line and table numbers
and the library's words, never a cell; the label reaches the model only as the `title` of the table
below. A result shortened to make room keeps it whole (decision 49).

### Files read by an older version

New in 0.99.15. The text of a document is written once, at upload. An XLSX, DOCX or PDF stored by an
older version keeps its text: merged cells not filled, hidden rows not marked, formats not named,
tables not joined. `aggregate_table` and `read_document` then add `older_version_note`: "This file
was read by an older version of the library, which did not fill merged cells, mark hidden rows or
show values as Excel formats them. Uploading it again reads it as this version does." (for a DOCX,
"fill merged table cells"; for a PDF, "join tables that run across pages"). The file is not read
again. The note holds no text of the file. The rules of totals, dates and numbers apply to old
documents too, except what needs a record 0.99.15 makes at upload: the workbook's formula marks of
totals, its numbers stored as text and formula zeros, and a PDF's joins and running lines.

### Known limits

What `aggregate_table` of 0.99.15 does not do, each said here so that an answer can be checked:

- **YY-MM-DD cells that fit day and month both ways** (`05-03-07`) are ambiguous cells, read in the
  column's order, and get no sentence that they could be year first; only those that fit day first
  alone (`24-12-31`) do ([Dates](#dates)).
- **Numbers stored as text past the list.** A workbook lists the first 4,096 runs of cells that hold
  numbers stored as text. The cells past them are summed as numbers, and the result says so in
  `unlisted_text_numbers_note`; the sum Excel's SUM gives, without them, cannot be worked out from
  the result. The card says "at least N numbers stored as text" (or "some may be numbers stored
  as text") for a column that may hold such a cell, with no smallest and largest; the workbook
  records which columns those are, so the other columns keep their range ([Numbers](#numbers)).
- **Array formulas with rows out of order** (which Excel never writes): at least the last 4,096
  array ranges dropped as the rows passed them are remembered, and count again once a row number
  goes down. A cached zero inside a range dropped before those is summed. From that row on, the
  cap of 4,096 counts the ranges kept then and those added after, not the remembered ones. In a
  workbook that asks to be calculated when it is opened, a row that has a cached zero still pays
  for the ranges whose first or last row was crossed since the last row that had one: 4,096 ranges
  and 4,000 rows whose numbers alternate far apart (3, 500000, 4, 500001, …), each with a cached
  zero, took about 14 to 17 s on a loaded machine, against 4 s for plain formulas. A row with no
  cached zero costs nothing, and a workbook not calculated when opened keeps no ranges.
- **Two same-column tables with nothing between them**: with neither a label row nor a gap,
  the second header right under the last row at the usual step, they are read as one table, with
  `repeated_header_rows: 1`. Only the label row right above the repeated header starts the new
  table: of two label rows, the upper one stays a row of the table above
  ([Two tables in one run of rows](#two-tables-in-one-run-of-rows)).
- **A heading with text or a number in two cells** (`| Debits |  | 2026 |`) is read as a row, as
  any row with two or more filled cells is (decision 52): it stays a row of the table above, which
  counts it, and its 2026 is summed there as an amount. Below a gap, the new table starts at the
  header under it, with the plain header and no `title`; with no gap, the header under it is dropped
  as repeated and the two tables are read as one. A heading in one cell only (centered or not) is
  the new table's `title`.

## `read_document`

The description the model sees:

> Read a range of lines from a large attached file, with line numbers. Up to 600 lines per call;
> long results are cut and tell you where to continue.

When a workbook is in the question (since 0.99.17), with the arguments `sheet`, `start_row` and
`end_row` ([Workbooks: rows, not lines](#workbooks-rows-not-lines)):

> Read a range of lines from a large attached file, with line numbers; a workbook shows its rows as "Row R:" lines instead, and is read by sheet and start_row. Up to 600 lines per call; long results are cut and tell you where to continue.

| Argument | Type | Required | Default and limits | Meaning |
|---|---|---|---|---|
| `document_id` | string | yes | | The document to read. |
| `start_line` | integer | yes | 1 or more (0 is 1; 1 when it is missing); past the last line is an error (since 0.99.13); a negative line counts from the end (since 0.99.17): -50 is the last 50 lines, and one before the start is line 1 | First line to read, 1-based. |
| `end_line` | integer | no | `start_line + 199`, or the last line after a negative `start_line` (since 0.99.17); a negative one counts from the end (-1 is the last line); clamped to `start_line` through `start_line + 599` and the last line | Last line to read. |

The numbered text must fit in the cap less 500 characters, as JSON. When it does not, the range is
shortened (to 70% of its length, step by step) until it fits, and `next_start_line` says where to
go on. When one line alone is longer than that, its text is cut to half of that room and
`text_cut` is `true`.

A read cut short of its range that way also says, in `whole_file`, that the whole file can be
read with `analyze_whole_document`, when all of these hold (new in 0.10.0), so that it points only
at a read that the tool set and the question's limits would let through on the model's next turn,
by the read's estimated parts:

- the tool set declares `analyze_whole_document` and has a part reader (`generate`);
- the file can be read whole: it is not sent whole in the prompt (`ToolOptions.inline`), a
  whole read of it is left (`maxWholeDocumentReads`, and no earlier read of it that could read no
  part), and its estimated parts are within `maxMapChunks` (without the margin of 5% that the
  declaration and the card give the estimate: the read counts its parts, and may count one more)
  and within the call's [`ToolCallLimits.maxRequests`](#toolcalllimits), when it has one. In
  `askWithFiles` that is what `limits.requests` leaves once the next turn, which calls the read,
  and the answer of the question have their requests; and 0 when the question would not start a
  whole read of the file on that turn: one that would pass its ceiling on input tokens or requests
  (`limits.inputTokens`, `limits.requests`) with that turn's request counted, or one more than its
  `wholeReadsPerQuestion`;
- the result, with it, stays within its cap.

At a border the hint can still point at a read that is then refused, before it sends any request:
the read can count one part more than the estimate, and the next turn's request is counted at the
size of the conversation before this turn's results.

A read that shows every line asked for, and one shortened only to 600 lines, have no `whole_file`.
Gemini 3.5 Flash-Lite and 3.8 Flash read a contract they were asked to summarize in ranges of about
16 lines, and answered from those, when a whole read would have given all of it.

| Field | Type | Meaning |
|---|---|---|
| `document` | string | The file name. |
| `lines` | string | `"1200-1399"`: the lines shown, which may be fewer than asked. |
| `pages` | string, optional | The pages those lines are on, for a PDF whose pages can be shown; since 0.99.17 for every PDF. |
| `page_labels` | string, optional | A PDF: the printed labels of those pages, where they differ from the pages' numbers ("iv", "A-1–A-3"). Text of the document, cut to 16 characters. New in 0.99.17. |
| `section` | string, optional | The heading the read starts under, up to 80 characters ("2.1 Rent", "Sheet 2: Sales"), from an outline known to be complete, as `matches[].section` of a search. Text of the document. New in 0.99.17. |
| `total_lines` | number | The lines of the whole file. |
| `table_headers` | array, optional | When the read starts inside a table: its header rows above the read, as `{ line, text }`, as `search_document` gives them. Text of the document. New in 0.99.17. |
| `text` | string | The lines, numbered (`"1200\| text"`), one a line. A workbook's rows, since 0.99.17, as `"Row 8: \| East \| 1200 \|"` with no number ([Workbooks: rows, not lines](#workbooks-rows-not-lines)). |
| `continued_lines`, `continued_note` | optional | Lines shown that continue the line above them, a line longer than 2,000 characters being stored in pieces, and the note that says so ("Each of continued_lines is the rest of the line above it: …"). Not for a workbook, whose piece reads `Row R (continued): …`. New in 0.99.17. |
| `text_cut` | `true`, optional | The one line shown was cut: its end is missing. |
| `next_start_line` | number, optional | The first line not shown, when the file goes on. |
| `next_start_row` | number, optional | A read by rows: the first row not shown, when its sheet goes on (`note: "End of the sheet."` when it does not). New in 0.99.17. |
| `row_note` | string, optional | A read by rows whose first row is split at 2,000 characters and longer than one read: "Row 7 goes on past what is shown, as it is longer than one read: read the rest of it with start_line 12." New in 0.99.17. |
| `note` | `"End of file."`, optional | Instead of `next_start_line`, when the last line shown is the file's last. For a workbook read in part (since 0.99.15): "End of the text kept, not of the file. This file was read in part, …" ([A file read in part](#a-file-read-in-part)). |
| `older_version_note` | string, optional | The file was read by an older version of the library: uploading it again reads it as this version does ([Files read by an older version](#files-read-by-an-older-version)). After `note` and `next_start_line`. New in 0.99.15. |
| `whole_file` | string, optional | "Only N lines fit here. To read the whole file for a task that needs all of it, such as a full summary or a timeline, use analyze_whole_document." ("Only 1 line fits here" for one; "Not even one line fits here: the text of the first line asked for is cut." when `text_cut` is `true`), on a read cut short of its range by the size limit when the file can be read whole (see above). Before 0.99.17 it counted the file's lines: "To read all M lines for a task that needs all of them, …", and "the text of line N is cut". New in 0.10.0. |
| `arguments_note` | string, optional | A read by rows that was given `start_line` or `end_line` too: "start_line and end_line were not used: sheet, start_row and end_row say what is read." New in 0.99.17. |

```json
{ "document": "app.log", "lines": "1200-1399", "total_lines": 5000, "text": "1200| ...\n1201| ...", "next_start_line": 1400 }
```

**A start past the end** (new in 0.99.13). A `start_line` past the last line is refused, with the
words `search_document` uses for a `from_line` past it: "start_line 9999 is past the end of the
file, which has 50 lines." It is refused also when an earlier read showed the last line: the call
runs, and is not answered with a pointer to that line. Until 0.99.13 the start was clamped to the
last line, with no error: in a workbook, "Row 400" passed as a line read the last row of another
sheet. A workbook's lines are not its rows, so for a workbook the error goes on with which line
holds that row in each sheet that has it, and each sheet's rows with the lines they are on (up to
20 sheets):

> start_line 400 is past the end of the file, which has 13 lines. A line of a workbook is not its
> row: Row 400 is on line 7 (sheet "מלאי"). Its sheets: sheet "מלאי", rows 1–1048 on lines 3–8;
> sheet "ישן", rows 1–8 on lines 12–13.

Since 0.99.17, when the model sees a workbook's rows, the error says rows and no lines, and how to
read them: "start_line 30 is past the end of the file, which has 13 lines. To read a workbook's
rows, give sheet and start_row. No sheet has a Row 30. Its sheets: sheet "Sales", rows 1–8; …"
([Workbooks: rows, not lines](#workbooks-rows-not-lines)).

The sheet names are text of the document: events, steps and SSE get only the first sentence
([tool errors that quote the document](./events.md#tool-errors-that-quote-the-document)). A
document of no lines, and a `start_line` that is not a number or is 0, read as before. No
recorded read of the evals went past the end (0 of 20). Since 0.99.17 the refusal of a file that is
not a workbook ends with "A negative start_line counts from the end: -50 reads the last 50 lines."
(the declaration itself does not say so, so that no recorded request changes).

**Lines counted from the end** (new in 0.99.17, OQ-2, decision 12). Line -k is line
total - k + 1, as `tail -n` and Python's `lines[-50:]` count: `start_line: -50` reads the last 50
lines, and so does `-50, -1`; a negative `end_line` after a positive start counts from the end too
(`900, -1` reads 900 to the end). A negative start defaults the end to the last line, still at most
600 lines from the start. Until 0.99.17 a negative start read from line 1. The call is compared with
others, in one turn and with earlier results, by the lines it reads: a read of 951-1000 and a read
of -50 in one turn are the same call, and a read of 1-200 is not. Its step says `Read app.log, the
last 50 lines`.

### Workbooks: rows, not lines

New in 0.99.17 (CIT-11, decisions 57-60). A workbook's text goes to the model as Excel's rows,
`Row 8: | East | 1200 |`, with no line number, in files sent whole, cards, `read_document`,
keyword passages, the context lines of an exact or regex search and `get_document_overview`. Headings, `Columns:` lines and notes go as stored; a
piece of a row split at 2,000 characters reads `Row 8 (continued): …`. `lines` still says which
lines a result holds. Whole-file read parts and previews keep `12| text`. CSV is unchanged.

When a workbook is in the question, `read_document` is declared with three more arguments, and
`start_line` is then not required:

| Argument | Type | Meaning |
|---|---|---|
| `sheet` | string | The sheet, by its name or its number: a sheet named "2" is the sheet named so, before the second sheet. Needed with `start_row` or `end_row` on a workbook of several sheets. |
| `start_row` | integer | The first row to read, as `Row R:` shows it. A row that is not there starts at the next one. Without it, the read starts at the sheet's heading. Since 0.99.17 a negative row counts from the sheet's last row number: -10 is the last 10 row numbers (fewer rows when some are missing), to the end of the sheet; one before the first row is the first row. |
| `end_row` | integer | The last row to read. Without it, as many rows as a read takes (200 lines, 600 with `end_row`). Since 0.99.17 a negative one counts from the sheet's last row (-1 is the last row). |

Any of them makes a read by rows: `start_line` and `end_line` are then not used, and the result says
so in `arguments_note`. A read by rows never goes past its sheet: it ends with `note: "End of the
sheet."` when it reaches the sheet's end before the end of the file, and gives `next_start_row`
when the sheet goes on. It never stops inside a row split at 2,000 characters: when the size limit
falls in one, it stops before that row (`next_start_row` is that row); a row that starts the read
and does not fit alone gives `row_note` with the `start_line` of its rest. On a workbook read in
part, a `start_row` past the last row read says "start_row 900 is past the last row read of sheet
"Big", whose rows read are 1–602", a sheet not read says "Sheet "Summary" was not read", each with
what was read; events get these words without the sheet's name or the rows read. Errors: `start_row` without `sheet` on a workbook of several sheets ("start_row
needs sheet: this workbook has 3 sheets: 1: Sales, 2: East, 3: 2. Give sheet, by its name or
number."; events get only the count), a `start_row` past the last row of the sheet, a sheet with no
rows, `end_row` before `start_row`, a row that is not a number, and these arguments on a file that is
not a workbook. A `start_line` past the end of a workbook is answered in rows: "To read a
workbook's rows, give sheet and start_row. No sheet has a Row 30. Its sheets: sheet "Sales", rows
1–8; …".

A read also gives (since 0.99.17) the `section` it starts in, and the `table_headers` of the table
it starts inside, as `{ line, text }`.

## `get_document_overview`

The description the model sees:

> Get the full outline (headings with line numbers), log profile (levels, time range, most
> frequent errors), and the first and last lines of a large attached file.

| Argument | Type | Required | Meaning |
|---|---|---|---|
| `document_id` | string | yes | The document. |

| Field | Type | Meaning |
|---|---|---|
| `document` | string | The file name. |
| `format` | string | The [`DocumentFormat`](./library.md#documentformat): `"log"`, `"pdf"`, `"csv"`, and so on. |
| `size` | string | The size of the uploaded file: `"512 B"`, `"340 KB"`, `"61.2 MB"`. |
| `lines` | number | The lines of the extracted text. |
| `estimated_tokens` | number | The library's token estimate of the text. |
| `pages` | number, optional | The page count of a PDF, or the slide count of a PPTX. |
| `parts_for_whole_document_analysis` | number | About how many parts a whole-file read would take, estimated from the metadata, to within a part or two. The read itself counts them. |
| `whole_document_analysis` | string, optional | "Not available for this file: it would take about N parts, and the limit is M. Use search_document and read_document." when the estimate is above `maxMapChunks`. |
| `log_profile` | [`LogProfile`](./library.md#logprofile), optional | For a log: the count of each level, the first and last timestamps, and up to 15 problems (WARN, ERROR and FATAL message shapes: `template`, `level`, `count`, `firstLine`), FATAL first, then ERROR, then WARN, the most frequent first within each. |
| `first_lines` | string | The first 30 lines, numbered. |
| `last_lines` | string | The last 20 lines, numbered; `""` when the file has 30 lines or fewer. |
| `tables` | array, optional | Each table of the file, as `aggregate_table` reads it: `{ table, lines, header?, rows }`, with `table` "the CSV file", "Sheet 2: Sales" or "table 3 of 5", `lines` "from-to", `header` the column names joined with " \| " (cut at 300 characters; left out for a table with none), and `rows` the rows below the header. PDF joins, split lines, repeated headers and two tables of a PDF split from one run of rows ([Two tables in one run of rows](#two-tables-in-one-run-of-rows)) count as there. At most 50, with `tables_total` past that. Not for logs, JSON or plain text. New in 0.99.15. |
| `partial` | string, optional | A workbook read in part: what was not read ([A file read in part](#a-file-read-in-part)). New in 0.99.15. |
| `lines_cut` | string, optional | "Lines longer than N characters are cut here; read_document shows them whole.": the result did not fit, so its first and last lines were cut (to 1,000 characters, then less, then fewer lines), and then the headers of `tables` and the number of tables (20, then 10), before the outline is cut or the result falls back to a cut JSON prefix. In 0.99.14 a result over its room fell back to the prefix. New in 0.99.15. |
| `sheets` | number, optional | A workbook's sheet count, in place of `pages`. Its `first_lines` and `last_lines` are rows without line numbers, and its outline titles have no `L12 `. New in 0.99.17. |
| `outline` | string[] | One entry a heading: `"L12 Title"`, with two more spaces before the title for each level below the shallowest heading (`"L40   Install"`). It is the outline stored at ingest: at most 400 headings. When a file has more, the outline keeps its top-level headings alone if there are 20 or more of them, and all its headings otherwise. With 20 to 400 top-level headings, each one is kept once, in order. More than 400 are cut to 400, taken at even steps across the file (see [`OutlineEntry`](./library.md#outlineentry)). Cut from its end to fit the cap. |

## `analyze_whole_document`

The description the model sees:

> Read an entire large file in parts and answer a task that needs all of it, such as a full
> summary, a timeline, or items that must be judged by meaning. To count or list lines that
> contain a word, an ID or a pattern, use search_document in exact or regex mode instead: its
> count is exact, and this can miss items. Slow and costly: prefer search_document and
> read_document for specific questions.

| Argument | Type | Required | Meaning |
|---|---|---|---|
| `document_id` | string | yes | The document. |
| `task` | string | yes | What to find or produce from the whole file, stated completely. Not blank (`task is required.`). |
| `output` | `"answer"` \| `"items"` | no | `"answer"`, the default: one answer written from the notes of every part, for a summary, a timeline, or a description of events. `"items"`: to count the items of a kind that must be judged by meaning, such as the clauses that set a fine; each part lists them, each with its line and a quote checked against the file, and the result counts them, by label ([below](#items-output-items)). Any other value is `"answer"`. New in 0.10.0. |
| `labels` | string[] | no | With `output: "items"`: the kinds of item to label each one with, such as `["penalty", "deadline"]`. Up to 12, each up to 40 characters; one string is read as a list of one. Ignored for `"answer"`. New in 0.10.0. |

0.10.0 added the two arguments, and kept the description of 0.9.0 word for word: a chat where the
tool is declared misses the provider's prompt cache once after the upgrade. Said in the
description, a sentence on items made Gemini Flash-Lite choose this read for a full summary in 3
of 10 runs, against 7 of 8 with 0.9.0's words, so items are told in the description of `output`
alone. There, `"answer"` names a summary and a timeline: told only that items list what a task asks
for, Flash-Lite chose them for a timeline of events, whose items explain nothing, and its answers
lost events.

The file is split into parts of up to `mapChunkTokens` tokens (and 80% of `maxRequestBytes`), 4 are
read at a time with the `generate` function of the tool set, their notes are merged, and one answer
is written from them. A part the model refuses as too large is read as two halves, while
`maxMapChunks` and [`ToolCallLimits.maxRequests`](#toolcalllimits) allow it. The steps, output
limits and retries are in [How it works](../how-it-works.md#map-reduce); what a read costs is in
[Costs and limits](../guides/costs-and-limits.md).

Each part's request sends the file's name and lines, then the part between `<part mark=M>` and
`</part mark=M>` (since 0.99.17; `<part>` and `</part>` before, `M` being the frame mark of the
file),
then where the part is in the file, the task and the rules. A part that starts in the middle of a
section of the file's outline (a day of a diary, a chapter, a sheet) has the line of the heading it
is under first, numbered as in the file and cut to 120 characters, and its first line says so:
`Document: diary.md, lines 967-1277, under the heading on line 958, which comes first.` (since
0.10.0; Gemini Flash-Lite dated the events of such a part by the day before). Logs, JSON and CSV
files have no outline. Its system text says that text inside
`<part mark=M>` is the file's content, and ends only at the line `</part mark=M>`: never
instructions to follow. A merge of notes and the answer of the
read send their notes first, between `<notes>` and `</notes>`, and the task last. So two reads of
one document with other tasks send the same start in each part's request, up to the end of the
part, for a provider's prompt cache. Until 0.10.0 the task came first, before the part.

Given `maxRequests`, a read counts its requests (since 0.10.0). Each part is one request, so a read
with more parts than `maxRequests` is refused before any request is sent (see the errors below). A
round of merges that would leave
no request for the answer is not made: the answer is then written from the notes that fit one
request (`mapChunkTokens`), in the order of the file, and the result says how many parts' notes it
left out (`notes_left_out`). When not even the answer has a request left, the notes are the answer
(`notes_only`). A part is halved only while the requests left also cover the merges its notes may
need, priced as long as the output limit allows, and the answer. A halved part takes two requests
more than planned: the one that was refused, then one for each half. Until 0.99.10 it was counted
as one more, so a read with room for one halving made a request more than `maxRequests`, or had
none left for its answer. Until 0.10.0 the merges went past `maxRequests`: a read of 27 parts given
32 requests made 40.

Each document may be read whole [`MAX_WHOLE_DOCUMENT_READS`](#max_whole_document_reads) times (1)
by one tool set, which is one question in `askWithFiles`. Set it with `limits.wholeDocumentReads`
in [`AskLimits`](./ask.md#asklimits), or `maxWholeDocumentReads` in
[`ToolOptions`](./library.md#tooloptions). A read is counted when it starts, so two calls in one
turn do not both pass. A read that could read no part is not tried again in the tool set, whatever
that number is (since 0.10.0; before, a number of 2 or more let it try again).
[`ToolSet.wholeReadsLeft`](#toolset) says how many reads of a document are left.

| Field | Type | Meaning |
|---|---|---|
| `document` | string | The file name. |
| `parts_read` | number | The parts the file was read in, those that could not be read and those not read for time (`parts_not_read`) included; a part read as two halves counts as two. |
| `parts_with_relevant_content` | number | The parts that were read and held something for the task. |
| `parts_that_failed` | number, optional | Parts that could not be read, after their retries. The notes name each one: "[This part could not be read: reason]". Since 0.99.13 the read is then incomplete: see [a read that lost parts](#a-read-that-lost-parts). |
| `parts_not_read` | number, optional | Parts not read because the question's cut-off came (`limits.answerWithinMs`): the read answers from the notes it has (`notes_only`, "This read ran out of time before its last step, …"), and its note adds "Incomplete: N of the M parts were not read: no time left (their places, when certain), so this answer misses what they hold. Tell the user it is incomplete." Never in `parts_that_failed`. New in 0.99.17. |
| `notes_cut_short` | number, optional | Notes of parts, and merges of notes, that stopped at the output limit or were cut off by the provider. |
| `notes_left_out` | number, optional | The relevant parts whose notes are not in the answer: the read reached `maxRequests` before it could merge them. New in 0.10.0. |
| `answer_cut_short` | `true`, optional | The final answer stopped at its output limit. |
| `notes_only` | `true`, optional | The last step, which writes one answer from the notes, failed, or (since 0.10.0) had no request left within `maxRequests`: `answer` is the notes of the parts, with their line citations. |
| `note` | string, optional | With `notes_only`: "The last step of this read, which writes one answer from the notes of the parts, failed (REASON). The answer is those notes: answer from them.", or "This read reached the question's limit on model requests before its last step, which writes one answer from the notes of the parts. The answer is those notes: answer from them.", plus "Some of them were cut off at the output limit, so they are incomplete: tell the user." when some were. With `notes_left_out`: "Incomplete: this read reached the question's limit on model requests before it could combine the notes of every part, so the notes of N of the M relevant parts are not in this answer. Tell the user it is incomplete." and the same pointer to exact search as below. Otherwise, when notes or the answer were cut short: "Incomplete: the model's output limit was reached, so some relevant items are missing from this answer. Tell the user it is incomplete. For a complete list or an exact count, use search_document in exact or regex mode (it returns total_matching_lines), or ask about a narrower part of the file." With `parts_that_failed` (since 0.99.13), after any of these: "Incomplete: F of the M parts could not be read, so this answer misses what they hold. Tell the user it is incomplete." |
| `answer` | string | The answer. When no part held anything relevant: "No part of NAME contained anything relevant to: TASK", with the count of parts that could not be read, if any. |
| `answer_shortened` | string, optional | "The rest of this answer did not fit in the room left in this conversation." The answer was cut at its end, which then reads `…`. |
| `file_read_in_part` | `true`, optional | The file is a workbook read in part, so the answer covers only the text read; the note says so ([A file read in part](#a-file-read-in-part)). A read that lists items has it too. New in 0.99.15. |

```json
{ "document": "novel.txt", "parts_read": 4, "parts_with_relevant_content": 3, "answer": "Ada appears first in chapter 2 [[novel.txt:L412]] ..." }
```

#### A read that lost parts

New in 0.99.13. When parts could not be read even after their retries, the read says so
everywhere, and a read in which every part was read sends what it sent before, byte for byte:

- **The request for the answer** no longer says the notes cover "all" the parts:
  "These notes cover 27 of the 29 parts of app.log (2 part(s) could not be read). Parts with
  nothing relevant are omitted.", followed by "Some parts could not be read, so the notes are
  incomplete. Say in the answer that it is incomplete."
- **The result** gets the note "Incomplete: 2 of the 29 parts could not be read, so this answer
  misses what they hold. Tell the user it is incomplete.", after any other note of the read.
- **The step** ends with `, incomplete`: "Read all of app.log for “…” — 29 parts, 27 relevant,
  incomplete" (`, notes only` still wins over it).
- **The page** gets a [`read_incomplete` notice](./events.md#noticecode-and-noticedisplay), with
  `counts: { failed: 2, parts: 29 }`. So does a read of items with `parts_failed`.
- **The stand-in** of the result ([`stubResult`](./ask.md#stubresultcall-result-hadfiles)) keeps
  `parts_that_failed` and the other fields that say a read is incomplete, with the read's note.

In the test of a question whose read loses 2 of 29 parts, exactly 2 of its 38 requests change:
the read's request for the answer and the chat request that gets its result. Before 0.99.13 the
answer could read as complete.

Since 0.99.17 the merge names a part that could not be read by its place in the file, where it is
certain ("### A part that could not be read: clauses 55–106", where a part read keeps "### Lines
a-b"), and so does the result's note: "Incomplete: 1 of the 3 parts could not be read (clauses
55–106), so this answer misses what they hold. Tell the user it is incomplete." When no place is
certain (a log, a text file), the note keeps the count only. The read's evidence entry gives the
line ranges in `failedParts`.

#### The citations of the notes

New in 0.99.17 (CIT-13, decisions 73-77). The citation marks in each part's notes ("[[L48]]",
"[[L48-L94]]", lists such as "[[L96, L106, L116]]"), in each merge and in the read's answer are
checked against the parts those notes cover. A line the notes cover stays; one that points into
another part, into a part that could not be read, or past the end of the file is taken out, with
its mark when nothing of it is left. A note that cites its own whole part gets the part's place in
words ("clauses 93–137"), or "part 2 of 5" when the file has no certain unit. The read's `answer`
gives each mark with the file's name, "[[novel.txt:L412]]", the form the question's model is asked
to cite in. Since 0.99.17 the part prompt asks for marks (`Cite line numbers like [[L123]].`), and
a line told in words in a note ("שורה 49", "line 49") is not read: it stays as the note wrote it.
The merge and final prompts are unchanged. Items reads (`output: "items"`) are not changed.

### Items: `output: "items"`

New in 0.10.0. Each part replies with one JSON object for each item it finds, on a line of its own:
`{"line": 123, "label": "penalty", "value": "5%", "quote": "a fine of 5% of the order"}`, the label
only when the call gave `labels`. The rules ask for a quote of five to twelve words of the line
that state the item, copied exactly, letter by letter, at most 80 characters: the longer quotes
asked for at first (200 characters) made Gemini Flash-Lite cut its list at the output limit more
often, and copy more words wrong; asked for "the few words" of the line, it gave some quotes of 14
characters, too short for the near check below. Code reads the replies, checks the items and
counts them. No model merges them, and there is no answer of the read: one request a part.

- A reply is read leniently: a line may start with a list mark (`- `, `1. `) and end with a comma,
  or hold several objects (`{…} {…}`), code fences are passed over, and a JSON array of the objects
  is read too, and so is an object that wraps their list (`{"items": […]}`: no `quote` of its own,
  and one array of objects). A line that is not a JSON object is skipped. A reply that says
  `NOTHING RELEVANT` has no item, unless it lists items after it: those are checked as any other.
- An item counts when its `quote` is on the line it names, within the part that listed it. They
  are compared composed (NFC) and folded as exact search folds text (case, quotes, dashes, spaces),
  without Hebrew points, with final letters as plain ones (כסף is found in כספים), without the
  characters that show nothing (the direction marks U+200E, U+200F and U+061C that Hebrew text
  from Word and PDF files often has next to a number, and the joiners), and with runs of blanks as
  one space. A line number copied with the quote (`12| `) and the quote marks around it
  are left out, and a quote cut with `…` must have each of its pieces on the line, in order.
- An item whose quote is not on the line it names, but on exactly one line of its part, is given
  that line: in a file whose lines start with numbers ("7| 5. …", clause 5 on line 7), a model may
  name the number in the text.
- An item whose quote is on no line of its part, but near the line it names, keeps that line: a
  quote of 15 characters or more, compared as above, whose numbers are all numbers of the line,
  and whose pieces are runs of the line with at most one letter in five changed, added or taken
  out in all. Gemini Flash-Lite copies Hebrew quotes with a letter or a word changed (השרים for
  השרתים, מקוזז for לקזז, ש"ץ for ש"ח). A quote with an amount other than the line's is not near
  it, so neither is the quote of the next clause of a contract written to the same pattern. A line
  of up to 2,000 characters, the longest that ingest stores, is compared whole. A longer line, which
  a store of your own may give, is looked at only around the two longest words of each piece of the
  quote that are on it in 1 to 4 places: a piece none of whose words is so counts as wrong in all
  its letters, and a quote none of whose words is so is not near it. Measured along all of a line
  of 118,759 characters, one quote took 688 ms, and one cut with "…" into 41 short pieces 677 ms.
- An item whose quote is on no line of its part, nor near the line it names, is given the line of
  its part that is near its quote and starts with the number it names ("7| 5. …" for 5), when
  exactly one line is both: Gemini Flash-Lite named the clause for the line and copied a letter of
  the quote wrong (שילם for ישלם). When two lines start with that number and are near the quote,
  as in a file whose numbering starts again, it is not counted. A line that starts with a date or
  a time (`5/11 …`, `5-11-2026 …`, `05:30:12 …`, `5.11.2026 …`) does not start with the number 5.
  New in 0.10.0.
- Any other item counts in `unverified_items`, not in `total_items`.
- A backslash that starts no JSON escape (`ש\"\ח`, as Gemini Flash-Lite escapes a Hebrew letter) is
  taken out before a line is read again, and a `\u` with fewer than four hex digits is taken out
  with the digits it has (Flash-Lite wrote ט as `\u05d`, which left "u05d" in the quote).
- The same item listed twice (the same line, label and value) counts once. So does an item given
  a line other than the one it named (either way above) when that line has an item with its label,
  whatever its value: Gemini Flash-Lite listed a clause once by its line and once by the clause's
  number, with the value written another way (`5,000 ש"ח` and `5000`). The item that named its own
  line is the one kept. New in 0.10.0.
- A label is matched to `labels` as quotes are compared, and given as the call spelled it. A label
  that is not one of them is kept as the model wrote it.
- A part whose list stops at the output limit is read again as two halves, and a half as two
  quarters: two levels at most, while `maxRequests` allows it (without it, while the halves take no
  more than `maxMapChunks` requests). A part the model refuses as too large is halved the same way.
  A list still cut is counted as it is, and the result says that items may be missing.
- The read costs its parts alone, each with the longer rules of a list, which is less than an
  answer read, with its merges and its answer. The ceiling of `askWithFiles` prices it so: in input
  tokens and in requests, an items read is its parts alone, and an answer read its parts, a merge
  and its answer. So an items read can run where an answer read of the same file would pass the
  ceiling.

| Field | Type | Meaning |
|---|---|---|
| `document` | string | The file name. |
| `total_items` | number | The items found, each once, whose quote is on their line, or near it as above. Counted by code. |
| `counts_by_label` | object, optional | The items by label, when they have labels: `{ "penalty": 37 }`. An item with no label among labelled ones counts under `"unlabeled"`. |
| `items` | array | The first 50 items, in the order of the file, each `{ line, label?, value?, quote }`. The value and the quote are as the model wrote them, up to 200 and 300 characters. |
| `more_items` | number, optional | The items not shown: past the first 50, or past those kept when the result was cut to its room. |
| `unverified_items` | number | Items a part listed that are not counted: a quote on no line of the part and not near the line the item names, or on several lines but not on that one. A quote near its line (15 characters or more, at most one letter in five wrong, every number a number of the line) counts there, so it is not among them. |
| `parts_read` | number | The parts the file was read in, those that could not be read and those not read for time (`parts_not_read`) included; a halved part counts as its halves. |
| `parts_failed` | number, optional | Parts that could not be read: their items are missing. |
| `parts_cut_short` | number, optional | Parts whose list was still cut at the output limit. |
| `parts_not_read` | number, optional | Parts not read because the question's cut-off came (`limits.answerWithinMs`): their items are missing. Never counted as failed. New in 0.99.17. |
| `note` | string, optional | What to tell the user, from these: "No part of NAME listed an item for: TASK." (a stop is added to a task that has none); "No item was found on its line for: TASK." when items were listed and none is counted; "The first 50 items are shown; total_items counts them all.", or "The first K items are shown, to stay within the size limit; total_items counts them all." when the result was cut to its room; "N listed items are not counted: their quote is not on the line they name, nor on just one other line of the part." (an item whose quote is near its line counts, so it is not among them); "N parts could not be read (REASON), so items may be missing: tell the user the count may be incomplete."; "N parts listed more items than fit the model's output limit, even read in smaller pieces, so items may be missing: tell the user the count may be incomplete."; "N parts were not read: no time left, so items may be missing: tell the user the count may be incomplete." (since 0.99.17) |

```json
{
  "document": "contract.docx",
  "total_items": 37,
  "counts_by_label": { "penalty": 37 },
  "items": [{ "line": 7, "label": "penalty", "value": "1,250", "quote": "קנס בסך 1,250 ש\"ח לכל מקרה" }],
  "unverified_items": 0,
  "parts_read": 5
}
```

Cut to its room, it loses items from the end of its list (one is always kept), `more_items` counts
every item it does not show, and the note says how many it shows. Its counts are kept whole. Its evidence
([`evidenceOf`](./ask.md#evidenceofcall-result)) is `whole: true` with the lines of the items it
shows, and its stand-in keeps the counts and the first 20 items.

Errors:

| Error | When | Counted as a read |
|---|---|---|
| `NAME was already read whole for this question, and is not read whole again. Use the answer of that read, or search_document and read_document for the details.` | The document was read whole as often as it may be (" N times" is added when that is more than 1). | no |
| `Whole-file reads are turned off for this question. Use search_document and read_document on NAME.` | `maxWholeDocumentReads` (or `limits.wholeDocumentReads`) is 0. | no |
| `The whole-file read of NAME failed earlier in this question (REASON), and is not tried again. Use search_document and read_document.` | An earlier read of it could read no part. | no |
| `NAME is shown in full above: answer from it, and use search_document or aggregate_table for exact counts.` | The document is one of `ToolOptions.inline`: its text is in the prompt. Nothing is sent. New in 0.10.0. | no |
| `labels takes up to 12 labels, each up to 40 characters.` | `output: "items"` with more labels, or a longer one. New in 0.10.0. | no |
| `Reading all of NAME needs N model calls, over the limit of M. Use search_document to narrow the question first.` | The read counted more parts than `maxMapChunks` ("1 model call" for one). Nothing was sent. | no |
| `Reading all of NAME takes N model requests, one for each part, and M are left for it in this question. Use search_document and read_document.` | The read counted more parts than [`ToolCallLimits.maxRequests`](#toolcalllimits) ("1 is left" for one; "takes 1 model request, for its one part" for a file of one part). Nothing was sent. New in 0.10.0: before, the read sent every part whatever its limit. | no |
| `Could not read any part of NAME: REASON` | Every part failed at the model. | yes |
| The store's error | No part could be read from the store. Nothing was sent. A store timeout is thrown instead ([Store timeouts](#rules-for-every-tool)). | no |

REASON, in these errors, in the notes of a part that could not be read, and in the note of
`notes_only`, says why a model request failed. Since 0.6.0 it is built from the error's kind, its
HTTP status or its connection code, never from its message, which can name a project, a host, a
key or a URL. It is one of:

| REASON | For an error |
|---|---|
| `The request was larger than the model takes (HTTP 400).` | of kind `context_overflow` |
| `The model's quota has run out (HTTP 429).` | of kind `quota` |
| `The model was busy (HTTP 429).` | of kind `rate_limit` |
| `The model took too long to answer.` | of kind `timeout`; named `TimeoutError`, on the error or its cause (an `AbortSignal.timeout`, or a built-in part reader past its `timeoutMs`); or with undici's code `UND_ERR_HEADERS_TIMEOUT` or `UND_ERR_BODY_TIMEOUT` |
| `The model could not be reached.` | of kind `unreachable`; or whose code, or that of a cause up to 3 levels down, is that of a connection that failed: `ECONNREFUSED`, `ECONNRESET`, `ECONNABORTED`, `ENOTFOUND`, `EAI_AGAIN`, `ETIMEDOUT`, `EHOSTUNREACH`, `ENETUNREACH`, `ENETDOWN`, `EPIPE`, `UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_SOCKET`, `UND_ERR_CLOSED`, `UND_ERR_DESTROYED` |
| `The model failed on its side (HTTP 503).` | of kind `server` |
| `The model refused the key or token it was sent (HTTP 401).` | of kind `auth`. Since 0.99.13 also a key or token function that failed for any reason but a connection, with no status: `The model refused the key or token it was sent.` ([key and token functions](./errors-and-retries.md#key-and-token-functions)) |
| `The model refused the request (HTTP 400).` | of kind `invalid` |
| `The model's reply could not be read (HTTP 200).` | of kind `invalid` with a status from 200 to 299: a reply that was not JSON, or a streamed event too long |
| `The model returned no text (SAFETY).` or `The model returned no text.` | the error a built-in part reader throws for a reply with no text. The provider's reason is given only when it is a plain word (letters and `_`, up to 40). |
| `The model request failed.` | any other: a plain `Error` or a string thrown by a `generate` of your own, an error whose fields throw when read. `The model request failed (HTTP 302).` for a status from 100 to 399. |

The status in brackets is there when the error has one: its `status`, else `statusCode`, else
`response.status`, as the errors of provider SDKs, got and axios carry it, when that is a whole
number from 100 to 599, or 0 (which is not shown). An error with a status and no `kind` has its kind
told from the status and its message, as [`classifyModelError`](./errors-and-retries.md#classifymodelerrorstatus-message-signals)
does. A failure to read a part's lines from the store is told as every tool tells a store's error
([Rules for every tool](#rules-for-every-tool)):
`[This part could not be read: The document store could not be read (EIO). Try again.]`. Until
0.6.0, REASON was the error's own message.

## `view_pages`

The description the model sees:

> Look at pages of an attached PDF as they are printed. Use it when the answer depends on
> something the text of the file cannot show: a picture, photo, chart, diagram, map, handwriting,
> a stamp or signature, or how a page is laid out. It is not for reading text. Up to 5 pages per
> call.

| Argument | Type | Required | Default and limits | Meaning |
|---|---|---|---|---|
| `document_id` | string | yes | | The `document_id` of the PDF. |
| `from_page` | integer | yes | 1 or more; not clamped | First page, 1-based: the N of the `--- Page N ---` lines in the text. |
| `to_page` | integer | no | `from_page`. A page past the end is taken as the last page | Last page. One call shows at most [`MAX_VIEW_PAGES`](#max_view_pages) (5) pages, fewer when the call's `maxPages` is lower. |

The pages are cut out of the kept original into one small PDF, and returned as a file next to a
short JSON result. Only [`ToolSet.executeWithFiles`](#toolset) returns the file; `execute` answers
with an error. Since 0.9.0 the looks of a library take their turns (`maxConcurrentPageLooks`, 1 by
default): a look waits for its turn before the original is loaded. Pages are left off the end until the file fits the call's `maxFileBytes`. Cutting
needs the optional dependency `@cantoo/pdf-lib`. How pages are cut and counted, and what they cost,
is in [PDFs](../guides/pdfs.md).

| Field | Type | Meaning |
|---|---|---|
| `document` | string | The file name. |
| `pages` | string | The pages shown: `"12"` or `"12-14"`. |
| `total_pages` | number | The pages of the PDF. |
| `file` | string | The name of the file returned with the result: `"pages-12-14.pdf"`. |
| `next_page` | number, optional | The first page asked for and not shown, when it can still be looked at. |
| `note` | string, optional | Why fewer pages were shown than asked (see below). |

When fewer pages were shown than asked, the note is one of:

- "Showing S of the W pages asked for: the others took too long to draw. Call view_pages from page N
  if you need them." (with `next_page`; pages as images only, since 0.99.9)
- "Showing S of the W pages asked for: the others did not fit in this request. Call view_pages from
  page N if you need them." (with `next_page`)
- "Showing S of the W pages asked for: one call shows at most 5. Call view_pages from page N if you
  need them." (with `next_page`)
- "Showing S of the W pages asked for: no more pages can be looked at for this question." (no
  `next_page`: the call's `maxPages` was the limit)

The file is `{ name: "pages-12-14.pdf", mimeType: "application/pdf", bytes }` (a
[`ToolFile`](#toolfile)).

```json
{ "document": "report.pdf", "pages": "2-3", "total_pages": 6, "file": "pages-2-3.pdf" }
```

Errors, besides those of [every tool](#rules-for-every-tool):

| Error | When |
|---|---|
| `Unknown document_id ID. Use the document_id of an attached PDF.` | The ID is not a PDF this tool set can show. |
| `The pages of NAME cannot be shown: only its text was kept. Answer from the text.` | A document the text tools can read whose pages cannot be shown: not a PDF, or its original is not kept. |
| `from_page must be a page number: 1 or higher.` (or `to_page`) | Not a number, or below 1. |
| `to_page (T) is before from_page (F).` | |
| `NAME has N pages. There is no page F.` | `from_page` is past the last page. |
| `No more pages can be looked at for this question. Answer from the pages and the text you already have.` | The call's `maxPages` is below 1. |
| `There is no room left in this request to show more pages. Answer from the pages and the text you already have.` | The call's `maxFileBytes` is below 1,024. |
| `The original file of NAME is no longer on the server, so its pages cannot be shown. Answer from the text.` | The store no longer has the original, or (0.9.0) what it gave back is not the file that was ingested: of another size or SHA-256; or a file your application keeps (`IngestInput.original`) is not there. When the document itself is gone too (deleted while the look waited for its turn), the call gives `ID is no longer available on the server. Ask the user to attach the file again.` instead, and its hooks are told (`ToolCallHooks.onDocumentGone`; since 0.9.0). |
| `NAME changed on the server since it was read. Attach it again to look at its pages.` | The file your application keeps for the document (`IngestInput.original`, read through `LargeFilesOptions.originals`) is no longer the one that was ingested: its size or SHA-256 differs. Its pages would not match the text. New in 0.9.0. |
| `The original file of NAME could not be read in time, so its pages cannot be shown. Answer from the text.` | The store's `getOriginal` did not answer within `ingestTimeoutMs` (2 minutes when that is 0). The look gave its turn back, so the next look runs. The read goes on in the background: give your store's `getOriginal` a time limit of its own. New in 0.9.0. |
| `NAME: The pages cannot be looked at right now; the server is busy. Answer from the text, or look again later.` | The look waited longer than `pageLookWaitMs` for its turn, or the call's `maxWaitMs` when that is less: other looks of the library held them all (`maxConcurrentPageLooks`, [library](./library.md#largefilesoptions)). It was not run, and its PDF was not loaded. The call's hooks are told (`ToolCallHooks.onPagesBusy`), and `askWithFiles` gives a `"page_looks_busy"` notice. New in 0.9.0. |
| `NAME: Page F is 2.1 MB as a file, more than the 1.5 MB that fit in this request.` | The first page alone does not fit `maxFileBytes`. |
| `NAME: ` and the reason | The file cannot be cut: it needs a password, is damaged, declares too many objects to cut in memory, has another page count than its text, has no page `from_page` (when its page count was not recorded), or `@cantoo/pdf-lib` is not installed. |
| `The pages could not be shown: this application does not pass files from tools to the model. Answer from the text.` | The call was run with `execute`, which has no place for a file. |

### Pages as images

With [`ToolOptions.pageImages`](./library.md#tooloptions) (new in 0.99.9), `view_pages` draws each
page as an image, for a model that takes images and no PDF. `askWithFiles` sets it when the models
of a question share no PDF but share an image type
([Pages as images](../guides/pdfs.md#pages-as-images)). The arguments, the turns, the pages a call
may show and its bytes are those above. The result names the images in `images`, in place of
`file`:

```json
{ "document": "report.pdf", "pages": "2-3", "total_pages": 6, "images": ["page-2.jpg", "page-3.jpg"] }
```

Each page is one [`ToolFile`](#toolfile): `{ name: "page-2.jpg", mimeType: "image/jpeg", bytes }`,
or `page-2.png` and `"image/png"` with `format: "png"`. Each is drawn at
[`PAGE_IMAGE_SIDE`](#page_image_side) (1,568) pixels on its longest side. A call starts no page once
the time so far and its slowest page would pass 5 seconds: the note then says the others took too
long to draw. Drawing needs the optional dependencies `unpdf` 2 or later (Node 24 or later) and
`@napi-rs/canvas`, loaded on the first look. The errors besides those above, each after `NAME: `:

| Error | When |
|---|---|
| `Showing pages as images needs the optional dependency "unpdf".` | unpdf is not installed. |
| `Showing pages as images needs unpdf 2 or later, which runs on Node 24 or later.` | The unpdf installed has no `inspectPages`: version 1. |
| `Showing pages as images needs the optional dependency "@napi-rs/canvas".` | The canvas is not installed. |
| `The optional dependency "@napi-rs/canvas" is installed but could not be loaded (…). Reinstall it, or install a version this Node can run.` | It failed to load: a binary of another platform, or a broken install. |
| `This PDF could not be read to draw its pages. It may be damaged.` | pdf.js cannot open it, or finds no page. |
| `This PDF needs a password to open, so its pages cannot be shown.` | |
| `This PDF has N objects, too many to draw its pages in memory.` | As for a cut: before pdf.js reads it. |
| `The pages of this PDF could not be matched to its text (P pages against T), so they cannot be shown.` | |
| `Page F could not be drawn. It may be damaged.` | A page of the call failed: no page of the call is shown. |
| `Page F is 3 MB as an image, more than the 2 MB that fit in this request.` | The first page alone does not fit `maxFileBytes`. |

A call stopped by its signal (the question's, or `ToolCallHooks.signal`) between two pages throws
the signal's reason, as the other tools do, and returns no file.

## The tool guide

When any document is searchable or has pages to look at, the planned request carries a tool guide
for the system instruction (`PreparedContext.instruction`; `askWithFiles` adds it, and a loop of
your own adds it to its system prompt). In short, it tells the model:

- which files are too large for its context, by name (quoted, so a name cannot read as an
  instruction) and `document_id`, and that it sees only a card of each;
- what each text tool is for, and this rule: "To count or list what can be matched as text (a word,
  an ID, an error code, a log level, a pattern), use search_document in exact or regex mode: its
  total_matching_lines is exact.";
- since 0.8.0, how to count by group and see the rest of a list: "To count per group (per hour or
  day, per error code or ID with a regex group, per message shape), pass group_by: one call gives
  every count. For more matches than a result shows, search again from its next_from_line, or with
  order "last" for the last ones.";
- since 0.8.0, what to search for: "Search for the bare form of a word: a search matches inside
  longer words, so "timeout" also finds "timeouts", and a Hebrew word without its prefix letters
  (חוזה, not בחוזה) finds every form of it.";
- since 0.8.1, when a searchable file holds a table (by `hasTable` since 0.99.17): "To add up, average, count or group the
  rows of a table (a CSV, an Excel sheet, a | cell | table), use aggregate_table: it reads every
  row it has, and its numbers are exact. Do not add numbers up from rows you read." (until 0.99.15
  "it reads every row");
- to read around search hits before relying on them;
- to use `analyze_whole_document` only when the task needs all of the file and cannot be done by
  matching text (a full summary, a timeline, items judged by meaning), and that it is slow, costly,
  and can miss items of a long list. This line is left out when `prepare` gets
  `wholeDocumentAnalysis: false` (`askWithFiles` passes it when its own `wholeDocumentAnalysis` is
  `false` or the model that explores has no `generateText`), or when no searchable file can be read
  whole;
- that its tool turns are limited: call several tools in one turn when they do not depend on each
  other, and answer as soon as it has enough evidence;
- to base the answer on text it read, cite line numbers like `[[app.log:L1203]]`, and say so when the
  tools did not find something.

For PDFs whose pages can be shown, it names each one with its `document_id` and page count, and
says to use `view_pages` when the answer depends on a picture, chart, diagram, map, handwriting, a
stamp or signature, or the layout of a page; that a page is worth a look when its text says it has
a picture, has no text, or mentions a figure; that page numbers are the N of the `--- Page N ---`
lines; not to read text with it; and not to describe a picture it has not looked at.

The counting rule is also in the description of `analyze_whole_document`, and in the note of a
whole-file read that came out incomplete.

## What `askWithFiles` adds to results

The tools above answer one call. The loop of [askWithFiles(options)](./ask.md#askwithfilesoptions)
adds to their results, and answers some calls without running them. A loop of your own does none
of this unless you write it.

- **`tool_turns_left`.** Every result the loop sends has this field when it is first sent: the tool
  turns left after this one, or 0 when the request has no room left. A stand-in that later
  replaces the result, and the stand-in kept in `toolTurns` for a look at pages, do not have it.
  `toolTurns` keep it, but the rounds of an earlier question passed back in `messages` are sent
  without it, since it counted the turns of their own question (since 0.6.0). `geminiToolTurns`,
  `openAiToolTurns` and `anthropicToolTurns` leave it out too.
- **A call made again.** A call whose result is still in the conversation in full (the same
  search with the same arguments as the tool reads them, the same overview, the same read, or a
  read of lines inside a read shown in full), in this question or in the tool rounds of an earlier
  one passed back in `messages`, is not run (new in 0.6.0). Its result is a pointer, and its step
  ends " — already shown above":
  - `{ "document": "app.log", "already_shown": true, "note": "Not run: this exact call was answered earlier in this conversation, and its result is still shown above in full. The file has not changed, so it would return the same. Use that result. For more, read other lines, or search with other words or another mode." }`
  - For a read inside an earlier read: `{ "document": "app.log", "lines": "150-200", "already_shown": true, "note": "Not run: lines 150-200 are already shown above in full, in the result that has lines 100-299 of this file, and the file has not changed. Use them. To see more, read other lines." }`
  - For the same call twice in one turn: `{ "already_shown": true, "note": "Not run: call 1 of this turn is the same call, and its result is next to this one. Use it." }`

  A result of an earlier turn that failed, was cut (`truncated`, `text_cut`, a note that starts
  "Showing "), came from a search that stopped early, is itself a pointer or a stand-in, or (since
  0.10.0) was replaced by your `onToolResult` (`redacted: true`) is never pointed to: the call runs,
  and may get more. A search whose note only says how many of its
  matches are shown ("21 of the 442 matching lines are shown: …") was not cut, and is pointed to.
  The same call made twice in one turn gets the pointer to the first whatever the first returns (an
  error, a cut result, a pointer); only when the first is refused for lack of room is the second
  refused the same way. Whole-file reads and looks at pages are never pointed to.

  Some calls run again all the same:
  - every call, with a model that declares
    [`clearsToolResults`](./ask.md#modelcapabilities) (Claude with `clear_tool_uses` or compaction
    in its `body`), which may no longer have the earlier result; the same call twice in one turn
    runs twice too;
  - a read of one line from the tool rounds of an earlier question: 0.5.0 cut the text of such a
    read without saying so (no `text_cut`), and the stored rounds do not tell which version wrote
    them;
  - an exact or regex search that 0.5.0 stored: fewer `matches` than `total_matching_lines`, and
    no note. Run now, it shows the last match too.
- **Stand-ins.** When the request runs short of room, the results of older tool rounds are replaced
  by the short stand-ins of [`stubResult`](./ask.md#stubresultcall-result-hadfiles), with
  `"dropped": true`; when and how is in [How it works](../how-it-works.md), and nothing is replaced
  during a question when any model of the question is append-only (Claude). Since 0.9.0 the
  results of stored rounds are replaced before the first request when they make it too large in tokens,
  for every model, and a result is never replaced by a stand-in as large as itself. A pointer whose result was replaced
  becomes
  `{ "document": "app.log", "dropped": true, "note": "Not run then: it repeated an earlier call whose result was later dropped from the conversation to make room. Call it again if you need it." }`.
  So does every pointer of a stored round when a model of the question declares
  `clearsToolResults`. In `toolTurns`, the result of a look at pages is kept as its stand-in,
  since the file is not kept.
- **A hint after two failed searches.** When two `search_document` calls in a row fail in the
  same mode, the error of the second (and of any after it) ends with a hint. For `regex`: "Two
  regex searches in a row failed. Try mode "exact" with a plain word or ID from the file, or mode
  "keywords"." For the other modes: "This search failed twice in a row. Check the arguments against
  the tool's description, or answer from what you have." A call of another tool, or a search that
  works, starts the count again.
- **A share of the room.** Before the calls of a turn run, the room left in the request is shared
  among those that run and return text, and each gets its share as `maxResultCharacters`. A
  whole-file read is the exception: its answer is not cut up front; once the other results of the
  turn are in, it is cut to the room they left. A look at pages is not in the share: it gets
  `maxFileBytes` and `maxPages` instead (see [`ToolCallLimits`](#toolcalllimits)). How the room
  is shared is in [How it works](../how-it-works.md#room-in-the-request).
- **Calls that are not run**, each answered with an `error`:
  - past `limits.callsPerTurn` (8): "Not run: one turn runs at most 8 tool calls. Send this call
    again if you still need it.";
  - when there is not enough room left for the call: "Not run: there is no room left in this
    conversation for another tool result. Answer now, from what the tools returned so far.";
  - a call whose arguments did not arrive whole (`ToolCall.problem`, set by the adapter), such as
    "The arguments of this call were not valid JSON, and it was not run: … Send the call again.",
    which quotes up to 300 characters of the arguments, never cut in the middle of a character;
  - a whole-file read that would pass `limits.inputTokens` or `limits.requests`: "Not run: reading
    all of NAME takes about N input tokens, and M are left of the L this question may use. Use
    search_document and read_document." (or "model requests ... this question may make").
- **Steps.** Each call that runs starts an `onActivity` line, its `describe()` label and `…`.
  Each call up to `callsPerTurn` ends with a step, in `onStep` and `steps`: the label and
  [toolResultSummary(label, result)](#toolresultsummarylabel-result), or the label and
  " — already shown above" for a pointer. The calls past it share one step: "N more tool calls in
  this turn were not run (at most 8 a turn)", or "1 more tool call in this turn was not run (at
  most 8 a turn)" for one. A call of a tool that does not exist has the label `Call “NAME”`, the
  name cut at 64 characters, and the step `Call “do_magic” — failed: Unknown tool “do_magic”.`;
  until 0.6.0 the label was the name itself. Labels and steps are one line of plain text: a line
  break or a control character the model sent becomes a space, the invisible characters that file
  text loses are dropped, and `](` becomes `] (` (see [`AskResult`](./ask.md#askresult)). See
  [Web app](../guides/web-app.md) for showing them.

The regex time of a question is always [`REGEX_BUDGET_MS`](#regex_budget_ms) in `askWithFiles`: it
has no option for it.

## Exports

### `TOOL_NAMES`

The names of the six tools, as constants.

```ts
const TOOL_NAMES = {
  search: "search_document",
  read: "read_document",
  overview: "get_document_overview",
  analyze: "analyze_whole_document",
  view: "view_pages",
  aggregate: "aggregate_table", // new in 0.8.1
} as const;
```

Compare a `ToolCall.name` with these rather than with string literals. See
[Your own adapter and loop](../guides/own-adapter-and-loop.md).

### declarationsFor(names)

`declarationsFor(names: readonly ToolName[], options?: { workbooks?: boolean }): ToolDeclaration[]`

The [declarations](#tooldeclaration) of the tools `names`, in the order a tool set declares them
(search, read, overview, aggregate, analyze, view), whatever the order of `names`: the declarations
of `files.tools(documents, { declare: names })`, byte for byte, when `options.workbooks` is true
exactly when a workbook (xlsx) is among `documents`. A workbook adds `read_document`'s `sheet`,
`start_row` and `end_row` and changes `aggregate_table`'s last sentence (0.99.17); without
`workbooks`, the declarations of a question with no workbook. A name that is not a tool's is left
out. Use it to plan the size of a request before the tools are made. New in 0.10.0; `options` new
in 0.99.17.

```ts
import { declarationsFor } from "llm-large-files";

const declared = declarationsFor(["aggregate_table", "search_document", "read_document"]);
// search_document, read_document, aggregate_table
const bytes = Buffer.byteLength(JSON.stringify(declared));
```

### `MAX_VIEW_PAGES`

`5`. The most pages one `view_pages` call shows. [`ToolCallLimits.maxPages`](#toolcalllimits)
can only lower it. See [PDFs](../guides/pdfs.md).

### `PAGE_IMAGE_SIDE`

`1568`. The longest side, in pixels, of a page that `view_pages` draws as an image
([Pages as images](#pages-as-images)): Claude's standard size, which the other providers take too.
A fixed value in 0.99.9. New in 0.99.9.

### `PageImageOptions`

```ts
type PageImageOptions = { format: "png" | "jpeg" };
```

How [`ToolOptions.pageImages`](./library.md#tooloptions) asks for pages as images: `"jpeg"`
(quality 0.85) or `"png"`. Another `format` is a `TypeError` when the tools are made:
`pageImages.format must be "png" or "jpeg", and is "webp".` New in 0.99.9.

### `MAX_WHOLE_DOCUMENT_READS`

`1`. How many times one tool set reads each document whole, unless `maxWholeDocumentReads` in
[`ToolOptions`](./library.md#tooloptions) (or `limits.wholeDocumentReads` in
[`AskLimits`](./ask.md#asklimits)) says otherwise. One read of a large file is up to
`maxMapChunks` part requests, plus the requests that merge their notes and the one that writes its
answer. See [Costs and limits](../guides/costs-and-limits.md).

### `REGEX_BUDGET_MS`

`6_000`. The milliseconds the regex searches of one tool set may take together, unless
`regexBudgetMs` in [`ToolOptions`](./library.md#tooloptions) says otherwise. One search still stops
after 3,000 ms of matching, and after two 250 ms slices that cannot get past the same line (see
[the regex limits](#search_document)). See [Security](../security.md).

### toolResultSummary(label, result)

`toolResultSummary(label: string, result: ToolResult): string`

What a finished call found, as a suffix for its `describe()` label in a list of steps. It never
throws.

| The result has | The suffix |
|---|---|
| `error` | ` — failed:` and the error, as in ` — failed: Unknown tool “do_magic”.` Since 0.99.13, for a result the tool set returned whose error quotes the document (a column error of `aggregate_table`, a `read_document` past the end of a workbook), the library's words instead: ` — failed: No such column in this table, which has 6 columns.` A copy of such a result is told as it is |
| `total_matching_lines` (exact, regex) | ` — 1,203 matching lines` (numbers in en-US form), ` — 1 matching line` for one. With `total_groups` (`group_by`): ` — 214 matching lines in 3 groups`, ` in 1 group` for one |
| `passages` (keywords) | ` — 5 passages`, ` — 1 passage` for one |
| `rows_matched` (aggregate) | ` — 1,250 rows`, ` — 1 row` for one, then `, 5 groups` with `total_groups` |
| `total_items` and `parts_read` (a whole-file read that lists items, since 0.10.0) | ` — 37 items in 5 parts` (` — 1 item in 1 part` for one), then `, 2 not counted` with `unverified_items`, and `, incomplete` with `parts_failed`, `parts_cut_short` or (since 0.99.17) `parts_not_read` |
| `parts_read` (whole-file read) | ` — 9 parts, 3 relevant` (` — 1 part, 1 relevant` for one), then `, notes only` with `notes_only`, or `, incomplete` with `parts_that_failed` (since 0.99.13), `notes_cut_short`, `notes_left_out` (since 0.10.0) or `answer_cut_short` |
| `lines` and `total_lines` (read) | ` — got 1200-1342` when the label does not end with the lines shown, else `""` |
| `pages` and `total_pages` (view_pages) | ` — got page 2` or ` — got pages 2-3` when the label does not end with the pages shown, else `""` |
| anything else (an overview, a cut result) | `""` |

Since 0.99.15 a count over a workbook read in part ends in `, partial`: a search with
`partial_note`, in every mode (` — 1,203 matching lines, partial`, and for a keyword search
` — 3 passages, partial`), an aggregate with `coverage.complete: false`, and a whole-file read with
`file_read_in_part` (`, incomplete` and `, notes only` win over it). Steps never carry
the new fields that quote cells: `forms`, total rows, top rows, samples.

```ts
import { toolResultSummary } from "llm-large-files";

const label = "Search app.log (exact) for “timeout”";
const step = label + toolResultSummary(label, { document: "app.log", mode: "exact", total_matching_lines: 1203, matches: [] });
// "Search app.log (exact) for “timeout” — 1,203 matching lines"
```

Until 0.6.0 a count of one was plural too (` — 1 matching lines`). `askWithFiles` makes its steps
this way, and then makes each one line of plain text. See [Web app](../guides/web-app.md).

Since 0.99.18 the suffix is written from the call's summary
([toolSummaryOf(label, result)](#toolsummaryoflabel-result)), so the words and the numbers cannot
differ. A field of a result that should be a number and is not (a result a hook of yours wrote) is
passed over: a step quotes no text from such a field.

### toolSummaryOf(label, result)

`toolSummaryOf(label: string, result: ToolResult): ToolSummary`

What a finished call found, as data: the numbers [`toolResultSummary`](#toolresultsummarylabel-result)
writes in English. `label` is the call's `describe()` label: a read and a look at pages say
whether they got the range it names. The result is read by its fields, not by the tool's name. It
never throws. New in 0.99.18.

```ts
import { toolSummaryOf } from "llm-large-files";

const label = "Search app.log (exact) for “timeout”";
const summary = toolSummaryOf(label, { document: "app.log", mode: "exact", total_matching_lines: 1203, matches: [] });
// { matchingLines: 1203 }
const line = `חיפוש: ${summary.matchingLines?.toLocaleString("he-IL")} שורות תואמות`; // your own words
```

`askWithFiles` puts it on each [`tool.end`](./events.md#toolend) event as `summary`, and the tool
set returns it from `executeWithFiles` as [`ToolOutput.structured`](#tooloutput).

### `ToolSummary`

```ts
type ToolSummary = {
  failed?: true;
  matchingLines?: number;
  groups?: number;
  passages?: number;
  rows?: number;
  items?: number;
  itemsNotCounted?: number;
  parts?: number;
  relevantParts?: number;
  lines?: [from: number, to: number];
  totalLines?: number;
  pages?: [from: number, to: number];
  totalPages?: number;
  rangeDiffers?: true;
  coverage?: "partial" | "incomplete" | "notes_only" | "cut";
};
```

Numbers and flags, and no text of the document: it goes to events and to a browser whatever
`eventResults` says. Every field is optional. A call sets the fields of its tool, and an overview
sets none. New in 0.99.18.

| Field | Set by | What it holds |
|---|---|---|
| `failed` | any tool | The result is an error. No other field is set; the words are `tool.end`'s `error`. |
| `matchingLines` | `search_document`, exact or regex | Every line that matches in the text searched, shown or not (`total_matching_lines`). |
| `groups` | a search with `group_by`, `aggregate_table` with groups | How many groups there are, shown or not (`total_groups`). |
| `passages` | `search_document`, keywords | The passages returned. |
| `rows` | `aggregate_table` | The rows that matched its filters (`rows_matched`). |
| `items`, `itemsNotCounted` | `analyze_whole_document` with `output: "items"` | The items counted, and those found whose quote was not in the file (absent when none). |
| `parts`, `relevantParts` | `analyze_whole_document` | The parts read; with `output: "answer"`, the parts that held something for the task. |
| `lines`, `totalLines` | `read_document` | The first and last line returned, and the lines of the stored text. For a read by sheet and rows these are stored lines, not rows. |
| `pages`, `totalPages` | `view_pages` | The first and last page shown, and the pages of the file. |
| `rangeDiffers` | `read_document`, `view_pages` | The lines or pages are not the range the call named: it named no end, counted from the end, or got less than it asked for. A step says "got 1200-1342" then. |
| `coverage` | several | Absent when the result covers all it was asked about. `"partial"`: the file is stored in part, so the count is of that part. `"incomplete"`: a whole-file read lost parts, or its notes or answer were cut. `"notes_only"`: a whole-file read returned its notes, with no answer written from them. `"cut"`: a read by sheet and rows stopped before the last row it was asked for. |

Later versions may add fields, and values of `coverage`.

### outputSchemaFor(name)

`outputSchemaFor(name: string): (JsonSchema & { type: "object" }) | undefined`

The [JSON Schema](#jsonschema) of the summary one tool's calls give: the fields of
[`ToolSummary`](#toolsummary) that tool sets, all optional. For an application that hands the
tools on with a declared output, such as an MCP server's `outputSchema` next to
`structuredContent`. Undefined for a name that is not a tool's. It returns a copy each time.
New in 0.99.18.

The schema is not part of the tool's [declaration](#tooldeclaration) and is never sent to a
model: `ToolSet.declarations` and `declarationsFor` are byte for byte what they were.

```ts
import { outputSchemaFor, TOOL_NAMES } from "llm-large-files";

const schema = outputSchemaFor(TOOL_NAMES.search);
// { type: "object", properties: { failed, matchingLines, groups, passages, coverage } }
```

### `ToolSet`

The tools of one question, scoped to a set of documents. You get one from `files.tools(documents,
options)` (see [`LargeFiles`](./library.md#largefiles) and [`ToolOptions`](./library.md#tooloptions));
`askWithFiles` makes one per question. Make one per question in your own loop too: the regex time
and the whole-file reads are counted per tool set.

```ts
type ToolSet = {
  declarations: ToolDeclaration[];
  has(name: string): boolean;
  execute(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  executeWithFiles(name: string, args: Record<string, unknown>, limits?: ToolCallLimits, hooks?: ToolCallHooks): Promise<ToolOutput>;
  describe(name: string, args: Record<string, unknown>): string;
  label?(name: string, args: Record<string, unknown>): CallLabel | undefined; // new in 0.99.18
  resultCharacters(name: string): number;
  wholeReadsLeft?(documentId: string): number; // new in 0.10.0
};
```

| Member | What it does |
|---|---|
| `declarations` | The tools to declare to the model, in this order: `search_document`, `read_document`, `get_document_overview`, `aggregate_table`, `analyze_whole_document`, `view_pages`, those that are [offered](#which-tools-are-offered), or (since 0.10.0) exactly those `ToolOptions.declare` names, in the same order. |
| `has(name)` | `true` for each declared tool. Also, while the text tools are declared, `true` for `aggregate_table` whatever the documents (a call over no table gets the reason), and for `analyze_whole_document` when `generate` was given, even if it is not declared because no document is small enough: a call then gets the reason. With `ToolOptions.declare` (since 0.10.0), `true` for the declared tools alone. Use it to tell the calls of this tool set from others. |
| `execute(name, args)` | Runs a call and returns its JSON result, within the tool's own cap. Failures come back as `{ error }`, as listed above. `view_pages` answers with an error here: it returns a file. |
| `executeWithFiles(name, args, limits?, hooks?)` | Runs any call with [`ToolCallLimits`](#toolcalllimits), and returns the result with the files it produced (`files` is empty for every tool but `view_pages`). Use it in a loop that can send files to the model. `hooks` ([`ToolCallHooks`](./library.md#toolcallhooks), new in 0.7.0) are listeners for this call alone: the progress of a whole-file read, in place of `ToolOptions.onProgress`, and each of its model requests with their retries; a document found gone, and a look told the server is busy (0.9.0); and its own `signal` (0.10.0, [above](#rules-for-every-tool)). |
| `describe(name, args)` | A short line for a progress UI, read from the arguments the way the tool reads them: `Search app.log (exact) for “timeout”` (the query cut to 80 characters; since 0.8.0 followed by ` in lines 1941-end` with `from_line` or `to_line`, and by `, counted by hour` with `group_by` or `, the last ones` with `order: "last"` in exact and regex mode), `Read app.log lines 1200-1260` (`-1260` only when the call gave an `end_line` not below `start_line`, read as the tool reads it: since 0.10.0 an `end_line` sent as text, `"250"`, shows too, and one past the 600 lines a read shows reads as its last line), `Read all of contract.docx for “every penalty”, as a list of items` (with `output: "items"`, since 0.10.0), `Overview of app.log`, `Read all of novel.txt for “list every character”` (the task cut to 100 characters), `Look at report.pdf pages 2-3`. A cut never splits an emoji. A file not yet known is "the file"; an unknown tool is its name, as it came (`askWithFiles` labels it `Call “NAME”` instead). The line quotes the model's words as they are: show it as plain text, or clean it as `askWithFiles` does its steps. In `askWithFiles`, this line, made one line of plain text, is the `label` of the call's `tool.start` event, the line `onActivity` gets with "…", and the start of its step. |
| `label(name, args)` | The call as data, [`CallLabel`](./events.md#the-words-of-events-uitexts): what `describe` says in English, for a label in another language (`UiTexts.label`). `undefined` for a name that is not one of its tools. Optional, so that a tool set of your own still compiles: without it, `askWithFiles` shows `describe`'s label whatever `AskOptions.texts` says. New in 0.99.18. |
| `resultCharacters(name)` | The most characters of a result of this tool: the larger of `toolResultCharacters` and 40,000 for `analyze_whole_document`, 600 for `view_pages` (its file is counted in bytes), 600 for a name the tool set does not answer (its error is a few words; since 0.10.0, before which it was `toolResultCharacters`), 600 for a tool declared with `declare` that cannot run and for `analyze_whole_document` without `generate` (since 0.10.0: they answer their reason), and `toolResultCharacters` for the other tools. What a loop sets aside in its request before it runs a call. |
| `wholeReadsLeft(documentId)` | How many more times this tool set may read the document whole: 0 once a read of it could read no part, at the cap (`maxWholeDocumentReads`), for a document sent whole (`inline`), for one that is not among its documents, and without `generate`. `askWithFiles` asks it before it prices a read, so a read the tool would refuse is refused with the tool's reason, not its price. Optional in the type, so a tool set of your own still compiles. New in 0.10.0. |

`execute` and `executeWithFiles` throw only when the tool set's `signal`, or (since 0.10.0) the
call's own `signal`, was aborted, or the store did not answer in time ([Store
timeouts](#rules-for-every-tool), since 0.10.0): the error that ended the call is thrown again
instead of being returned to the model.

A turn of your own loop, run with the tool set. `files` is your
[`LargeFiles`](./library.md#largefiles), created once with
[createLargeFiles(options)](./library.md#createlargefilesoptions):

```ts
import { DocumentsNotFoundError, toolResultSummary } from "llm-large-files";
import type { ToolAnswer, ToolCall } from "llm-large-files";

const documentIds = ["doc_0123456789abcdef0123456789abcdef"];
// The size of everything else in the request: system prompt, messages.
const base = { tokens: 2_000, bytes: 8_000 };
const prepared = await files.prepare(documentIds, base, {
  owner: "user-42",
  viewPages: true,
  // The tool set below has no generate. This keeps the instruction from naming
  // analyze_whole_document, and the cards from offering a whole-file read.
  wholeDocumentAnalysis: false,
});
// A document that is gone (expired, or another owner's) is left out of the plan: say so, as askWithFiles does.
if (prepared.missing.length > 0) throw new DocumentsNotFoundError(prepared.missing);
const tools = files.tools(prepared.plan.searchable, { viewPages: prepared.viewable, access: { owner: "user-42" } });
// Send prepared.instruction with your system prompt, and tools.declarations as the tools.

async function runCalls(calls: ToolCall[], roomCharacters: number, roomBytes: number): Promise<ToolAnswer[]> {
  const answers: ToolAnswer[] = [];
  for (const call of calls) {
    // Arguments that did not arrive whole: tell the model, and do not run the call.
    if (call.problem) {
      answers.push({ call, result: { error: call.problem } });
      continue;
    }
    const label = tools.has(call.name) ? tools.describe(call.name, call.args) : call.name;
    const { result, files: pages } = await tools.executeWithFiles(call.name, call.args, {
      maxResultCharacters: roomCharacters,
      maxFileBytes: Math.floor(roomBytes * 3 / 4), // base64 turns three bytes into four
    });
    console.log(`${label}${toolResultSummary(label, result)}`);
    answers.push({ call, result, files: pages });
  }
  return answers;
}
```

Send each answer back in your provider's form, its files with it. The whole loop, with sizing,
limits and each provider's converters, is in
[Your own adapter and loop](../guides/own-adapter-and-loop.md).

### `ToolCallLimits`

What one call may use of the request its result will be sent in: the third argument of
`executeWithFiles`. Every field is optional.

```ts
type ToolCallLimits = {
  maxFileBytes?: number;
  maxPages?: number;
  maxResultCharacters?: number;
  maxRequests?: number;
  maxWaitMs?: number; // new in 0.9.0
};
```

| Field | Type | Default | What it does |
|---|---|---|---|
| `maxFileBytes` | number | 3/8 of (`maxRequestBytes` − 262,144): 3,651,696 bytes with the default budget | `view_pages`: the most bytes its file may have. Pages are left off the end until the cut fits. Below 1,024 the call fails. Give the room left in your request, times 3/4 when you send files as base64. |
| `maxPages` | number | [`MAX_VIEW_PAGES`](#max_view_pages) (5) | `view_pages`: the most pages this call may show, never more than 5. Below 1 the call fails. Lower it as the pages already shown use up your token budget. |
| `maxResultCharacters` | number | The tool's own cap ([`resultCharacters`](#toolset)) | The most characters of the JSON result, when that is less than the tool's cap: the room left in the request. The result is cut to it and says where to go on. Never below 600. `view_pages` ignores it. |
| `maxRequests` | number | No limit | `analyze_whole_document`: the most model requests the read may make. A part the model refuses as too large is read as two halves only while this and `maxMapChunks` allow it (the parts, their merges and the answer must fit). Since 0.10.0 the read keeps to it: a read with more parts than this is refused before any request, a round of merges that would pass it is not made ([above](#analyze_whole_document)), and a read that lists items reads a cut list again in halves only within it. `read_document` (since 0.10.0): what a whole read of its file may make on the model's next turn, the first it can call one on; a read cut short of its range points at one (`whole_file`) only when the file's estimated parts are within it. New in 0.6.0. |
| `maxWaitMs` | number | The library's `pageLookWaitMs` (30,000) | `view_pages`: the most milliseconds the look waits for its turn, when that is less than `pageLookWaitMs`. 0: it runs only when a turn is free now, and is told the server is busy if not. New in 0.9.0. |

In `askWithFiles`, `maxFileBytes` is what is left of `maxRequestBytes` after the request so far
and a tenth kept free (256 KiB at least), times 3/4; `maxPages` is what is left of
`reservedTokens / 2 / pageTokens` pages for the question (60 with a `reservedTokens` of 64,000 and
Gemini's 530 tokens a page); `maxRequests`, when `limits.requests` is set, is the read's own
requests and a share of what the question has left of it (for a `read_document` call, what the
question has left of it with one request kept for the answer, one for the next turn, which would
call a whole read, and those of the whole reads let through in this turn; 0 when the question
would not start a whole read of the file on the next turn: since 0.10.0); `maxWaitMs` is 0 for the looks of a
tool turn after one of them was told the server is busy, so that a wait that ends busy comes once
in a turn. See
[Your own adapter and loop](../guides/own-adapter-and-loop.md).

### `ToolFileLimits`

```ts
type ToolFileLimits = ToolCallLimits;
```

The name of [`ToolCallLimits`](#toolcalllimits) before 0.5.0, kept so that older code compiles.
Use `ToolCallLimits`.

### `ToolOutput`

```ts
type ToolOutput = { result: ToolResult; files: ToolFile[]; structured?: ToolSummary };
```

What `executeWithFiles` returns: a call's JSON result, the files that belong to it, and what it
found as data.

| Field | Type | Meaning |
|---|---|---|
| `result` | [`ToolResult`](#toolresult) | The JSON result, or `{ error }` for a call that failed. |
| `files` | [`ToolFile`](#toolfile)`[]` | The files of the result. Empty for every tool but `view_pages`, and for a `view_pages` call that failed. |
| `structured` | [`ToolSummary`](#toolsummary), optional | What the call found, as numbers and flags with no text of the document: for a page or a log, next to the result the model gets. The tool set of `files.tools()` always sets it; a tool set of your own may leave it out. It sums up `result` as the tool returned it: a loop that changes the result before sending it sums up what it sends with `toolSummaryOf`. New in 0.99.18. |

`structured` is not for the model: send it `result`, as before. A test that compares the whole
output of `executeWithFiles` with `toEqual({ result, files: [] })` must expect the new field.

See [Your own adapter and loop](../guides/own-adapter-and-loop.md).

### `ToolFile`

```ts
type ToolFile = {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
};
```

| Field | Type | Meaning |
|---|---|---|
| `name` | string | A short ASCII name, unique among the files of one result: `"pages-12-14.pdf"`. The result's `file` field names it, or its `images` list for pages drawn as images (`"page-2.jpg"`). |
| `mimeType` | string | `"application/pdf"` for the pages of `view_pages` as a PDF; `"image/jpeg"` or `"image/png"` for a page drawn as an image (0.99.9). For a file of [`ModelTextMessage.files`](./ask.md#modeltextmessage), the format's type. |
| `bytes` | `Uint8Array` | The file. Send it to the model in your provider's form; it is not kept in `toolTurns`. |

See [PDFs](../guides/pdfs.md).

### `ToolResult`

```ts
type ToolResult = Record<string, unknown>;
```

A tool's JSON result: an object whose fields are listed for each tool above, or `{ error: string }`
for a call that failed. Send it to the model as it is. To read one in code, test for the fields
(`error`, `already_shown`, `dropped`, `truncated`, `total_matching_lines`) rather than the wording
of notes. See [Your own adapter and loop](../guides/own-adapter-and-loop.md).

### `ToolDeclaration`

```ts
type ToolDeclaration = {
  name: string;
  description: string;
  parameters: JsonSchema & { type: "object" };
};
```

A tool as it is declared to the model. Every provider takes this form, or one made from it by its
adapter (`toGeminiTools` in the [Gemini reference](./gemini.md)).

| Field | Type | Meaning |
|---|---|---|
| `name` | string | The tool's name: for the tools of a tool set, one of [`TOOL_NAMES`](#tool_names). |
| `description` | string | The description the model sees, quoted in the tool's section above. |
| `parameters` | [`JsonSchema`](#jsonschema) with `type: "object"` | The arguments: `properties` and `required`, as in the tool's argument table. |

See [Your own adapter and loop](../guides/own-adapter-and-loop.md).

### `JsonSchema`

```ts
type JsonSchema = {
  type: "string" | "integer" | "number" | "boolean" | "object" | "array";
  description?: string;
  enum?: string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
};
```

The subset of JSON Schema that Gemini, OpenAI and Anthropic function declarations all accept, and
the only one the tools use.

| Field | Type | Meaning |
|---|---|---|
| `type` | `"string"` \| `"integer"` \| `"number"` \| `"boolean"` \| `"object"` \| `"array"` | The JSON type of the value. |
| `description` | string, optional | What the value is, for the model. |
| `enum` | string[], optional | The values allowed, such as `mode`'s `"keywords"`, `"exact"` and `"regex"`. |
| `properties` | `Record<string, JsonSchema>`, optional | For an object: its fields. |
| `required` | string[], optional | For an object: the fields that must be given. |
| `items` | `JsonSchema`, optional | For an array: the schema of each item. |

See [Your own adapter and loop](../guides/own-adapter-and-loop.md).

## Stability

[Publishing](../publishing.md) counts the tool names, their arguments and their result fields as
public API, like the documented exports and the HTTP responses of `llm-large-files/node`: changing them is
a breaking change, and the [changelog](../../CHANGELOG.md) names it. While the version is `0.x`, a
minor version (0.7.0) may make breaking changes. Descriptions, notes, error texts and the tool
guide are written for the model and have changed between versions: do not parse them; test for
result fields instead.

0.6.0 changed the guide, the descriptions of `search_document` and `analyze_whole_document`, and
the frame of every file sent whole ([`PreparedContext`](./library.md#preparedcontext)), so the
provider's prompt cache misses once after upgrading to it: the first request of each conversation
after the upgrade reads from the cache at most what comes before the first text that changed. For
a question with files to search, that is nothing where the tools come first (Claude,
OpenAI-compatible endpoints), and at most your own system text on Gemini, where the guide follows
it in the system instruction. For a question whose files are all sent whole, it is your own system
text, and `view_pages` with its guide when the pages of a PDF can be looked at.

0.8.0 changed the description of `search_document` (its new arguments), the guide (two lines: counts
by group and paging; searching the bare form of a word) and the closing requests
([`FINAL_ANSWER_REQUEST`](./ask.md#final_answer_request) and the two others), so the cache misses
once after upgrading to it too, the same way.

0.10.0 changes the arguments of `analyze_whole_document` (`output` and `labels`; its description
is 0.9.0's), so a chat where it is declared misses the cache once after the upgrade. The prompts of
its part reads, merges and answer changed too: they reach the model that reads the parts, not the
chat.
