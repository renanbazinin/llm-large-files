# Contributing

How to work on `llm-large-files`: set up, run the checks, the rules the code keeps, tests with fake
models, the changelog and the docs. Releasing a version to npm is in
[docs/publishing.md](docs/publishing.md).

## Set up and run the checks

You need Node 22.12 or later.

```bash
npm install
npm run check        # typecheck, doc samples, tests, build: run it before every pull request
npm run test:watch   # the tests again on every save
```

`npm run check` runs four scripts, and stops at the first that fails. Each also runs alone:

| Script | What it does |
| --- | --- |
| `npm run typecheck` | `tsc --noEmit` over `src/`, `test/`, `examples/`, `evals/` and `scripts/`, in strict mode with `noUncheckedIndexedAccess` and no unused locals or parameters. The examples must compile too. |
| `npm run typecheck:docs` | `scripts/check-doc-samples.mjs`: every TypeScript sample of README.md and `docs/`, compiled against `src/` ([The docs](#the-docs)). It takes about five seconds. |
| `npm test` | `vitest run`: every test in `test/`, in two Vitest projects: `unit`, files in parallel, then `timing`, the files of `test/timing/` one at a time ([Tests](#tests)). No test calls a real model or needs a key. |
| `npm run build` | Deletes `dist/` and compiles `src/` into it, with declarations and source maps (tsconfig.build.json). |

`npm run coverage` runs the `unit` project with V8 coverage of `src/`, without the tests of
`test/timing/`, and prints the share of lines, statements, functions and branches the tests run
(`coverage/coverage-summary.json` holds them). It fails when a test fails, or when a total is
under its threshold (`coverage.thresholds` in `vitest.config.ts`). The thresholds are 1 point under
the totals of the 0.10.0 suite, rounded down: raise them as the totals rise, and lower one only on
purpose, saying why in the pull request. Counting makes the tests several times slower, so it
gives each test 60 s. A test that sets a timeout of its own keeps it under coverage, and fails
past it: raise each such timeout to fit the test's time there ([Tests](#tests)).
`@vitest/coverage-v8` asks for the exact version of `vitest`: raise both together.
`node scripts/check-tarball.mjs` builds and packs the package, and checks the tarball as npm
installs it ([publishing](docs/publishing.md#what-the-release-workflow-does)); it needs the network.
`npm run eval:fingerprint` is a tool for a refactor: it compares what the build sends and shows on
the recorded eval cases with a fingerprint you wrote before your change ([The evals](#the-evals)).

`npm run perf` builds the package, then runs the performance budgets (`scripts/perf.ts`): 100
uploads ingested at once, and a log of 100 MB ingested and searched, each against a bar of time or
memory ([Performance budgets](docs/measurements.md#performance-budgets-0999)). It takes one to three
minutes and about 0.7 GB of the temporary folder. It needs Node 22.18 or later (Node runs the
script's TypeScript), and checks memory only on Linux. It is not part of `npm test` or
`npm run check`: other work on the machine slows it. Change a bar only with a new record in
docs/measurements.md.

The examples and most tests import the package by its names (`llm-large-files`,
`llm-large-files/gemini` and the others), which tsconfig.json and vitest.config.ts map to `src/`.
Tests of internals import from `src/` directly. So the typecheck and the tests need no build. When
you run the examples, they load `dist/`: run `npm run build` first. They need Node
22.18 or a later 22.x, or Node 23.6 or later (Node runs their TypeScript directly), and a key, because they call a real model.

The dev dependencies include the optional peers `jszip`, `unpdf` and `@cantoo/pdf-lib`, so the
DOCX, PPTX and PDF tests run. The fourth peer, `@napi-rs/canvas` (pages drawn as images, with
unpdf 2 on Node 24), is not a dev dependency: a native binary of about 35 MB on every install, of no
use with unpdf 1.4.0. The tests that draw real pages (`test/page-images-render.test.ts`,
`test/timing/page-images.timing.test.ts`) are skipped without it. To run them, on Node 24:
`npm install --save-dev --save-exact unpdf@2.1.0 @napi-rs/canvas@1.1.0`, then put package.json and
package-lock.json back (`git checkout package.json package-lock.json && npm ci`): `npm install
--no-save` does not install a package the root lists only as an optional peer.

CI (`.github/workflows/ci.yml`) runs on every pull request and every push to `main`: Node 22, 24
and 26, on Ubuntu and on Windows, where a rename can fail for a moment while another process has
the file open, and `FileDocumentStore` retries it (`EPERM`, `EACCES`, `EBUSY`); and on Ubuntu, Node
22.12.0 (the floor of `engines`) and 22.13.0. Each job runs `npm ci`, the typecheck, the tests, the
build and `npm pack --dry-run`. Six more jobs run on Ubuntu: `docs` (Node 24) runs
`npm run typecheck:docs`, `unpdf-versions` runs the tests with
other versions of the optional peer `unpdf` (its rows of unpdf 2 with `@napi-rs/canvas` 1.1.0, so
that real pages are drawn), `package` (Node 22.12.0, the newest 22, and 26) runs
`scripts/check-tarball.mjs` on the packed tarball, `coverage` (Node 24) runs `npm run coverage`,
which fails the job when a test fails or a total is under its threshold, `evals-replay` (Node 24)
runs `npm run eval:replay`, and `perf` (Node 22) runs `npm run perf`
alone on its runner: a bar that no run of three met fails it. Files use LF line endings
(`.gitattributes`).

## Rules the code keeps

- **The core is provider-neutral.** `src/*.ts` works with any model through the `ModelAdapter`
  contract. Code for one provider goes in its folder: `src/gemini/`, `src/openai/`,
  `src/anthropic/`. The Node HTTP handlers are in `src/node/`.
- **No runtime dependencies.** `test/boundary.test.ts` fails when a file in `src/` imports anything
  other than:
  - a file inside `src/`;
  - a Node built-in, with the `node:` prefix: `node:fs/promises`, not `fs/promises`;
  - the optional peers `jszip`, `unpdf`, `@cantoo/pdf-lib` and `@napi-rs/canvas`.

  Load a peer with `await import(...)` where it is needed, and its types with `import type`, so
  that the package works without it. When it is missing, throw an error that names it, as
  `Reading PDF files needs the optional dependency "unpdf".` does. Discuss before adding a peer.
- **The types are Node's, without the DOM.** `tsconfig.json` has `"lib": ["ES2023"]` and no
  `"DOM"`, as a server app compiles: `fetch`, `Response`, `TextDecoder` and `AbortSignal` come from
  `@types/node`. A type that only the DOM library declares (`TextDecoderOptions`, `HeadersInit`)
  does not compile: name it through the value, as `ConstructorParameters<typeof TextDecoder>[1]`
  does. `@types/node` follows the floor in `engines`: its range starts at the oldest Node supported
  (`^22.12.0` for `>=22.12`), so the code cannot use the API of a later major. Raise both in one
  pull request.
- **Tool names, arguments and result fields are public API; the rest of the text the model sees
  changes answers.** Models are prompted with the tool names, arguments and
  result fields, and the loop parses the calls they make. The tool descriptions (`src/tools.ts`),
  the tool guide (`src/plan.ts`) and the instructions in `src/ask.ts` change what models do, and
  any change to them makes the provider's prompt cache miss once. Change them on purpose, and say
  so in the changelog. What else is public is listed under "Versioning" in
  [docs/publishing.md](docs/publishing.md).

## Before a change grows the code

0.99.16 and 0.99.17 were built with 12 internal switches, three review rounds each, and rules for
citation shapes that no model had written. Before the release the switches were deleted, and so
were the rules no recorded answer reached. These rules are what that cost taught.

- **Agree on the design first.** Before a release is built, its architecture choices (3 to 6 of
  them) and its non-goals are written down and agreed with the maintainer: a new parser, a stored
  field, a tool field or argument, a public option, prompt text. The build decides only what is
  inside them.
- **A parser rule needs a recorded shape.** The code that reads what a model writes (citation
  marks, notes, remarks) gets a new rule only for a shape that a recorded answer holds.
  `test/citation-marks.test.ts` names the shapes the answers of the live pilot of 2026-12-01 held:
  those read as a mark, and those left as written; and the one shape a live count added on
  2026-12-06, the mark with one square bracket on each side; and the three a live probe of the
  same day added (a range written as two marks, a mark alone in an inline code span, the document
  ID alone in double brackets). `test/citation-marks-recorded.test.ts` reads
  every recorded answer, and lists the shapes of the double brackets that are no mark: a bracket of
  a new shape fails it, and a rule for one of them starts there. A shape that nobody recorded fails
  open: the text stays as the model wrote it, and the docs list it once as a limit.
- **Two kinds of finding.** Wrong data (a number tied to the wrong file, text of a removed file
  kept), a leak, a crash or unbounded work is always fixed. A miss of text-guessing code is fixed
  only under the rule above.
- **Stop when fixes undo fixes.** When most findings of a review round in one module are
  regressions of the round before, the rounds stop there and the module's design is discussed. A
  reviewer may also answer "the decision is wrong" or "this module needs a redesign".
- **Compare releases, not switches.** The control of a live comparison is a checkout of the
  previous tag that runs its own evals. No switch in `src/` rebuilds the requests of an older
  version.
- **Delete first.** A new module or abstraction is proposed after the dead code around it is
  deleted, not before: what is left is often small enough to need none.
- **A refactor proves itself.** Write the fingerprint before it (`npm run eval:fingerprint --
  --write`) and compare after it (`npm run eval:fingerprint`): it stays unchanged, or the commit
  names the cassettes that moved and why. A test is deleted only with the feature it tests.
- **Tests say what the code does.** A new test file is named for a behavior. The finding that
  asked for a case is a short tag on the case, not the file's name.
- **A test over the recordings checks a rule, not a tally.** What must hold whatever is recorded is
  asserted as it is: no leak, no request without a recorded turn, a chip for every answer that
  cites. A count that only mirrors the recordings (how many there are, how many answers have
  chips) is read from the cassette folder, or is a loose floor that still fails when the thing is
  gone. A recording made again then edits no test by hand, except the `failsOn` list of a case
  (`evals/cases.ts`, and its mirror in `test/evals-rows-fact.test.ts`).

## Tests

Add a test for every change in behavior. No test calls a real model:

- **Tests of the tool loop** use `fakeModel` from `test/fake-model.ts`: a `ModelAdapter` that
  answers each request from a script and keeps every request it was sent in `.requests`. A script
  entry is a reply (`says(text)`, `calls([...])`), an `Error` to throw, or a function of the
  request. The last entry repeats. `httpError(status)` makes an error as an adapter throws it, and
  `serviceLog(lines)` makes a service log of about 90 characters a line, with an `ERROR` line every
  97 lines.
- **The fakes are part of the package.** They live in `src/testing/` and ship as
  `llm-large-files/testing`, for the tests of apps ([Testing](docs/guides/testing.md)), with
  `fakeFetch` for adapters. `test/fake-model.ts` re-exports them. A change to them is a change to
  the public API, and they import nothing but files of `src/`: no test framework.
- **Tests of an adapter** give it a fake `fetch` (its `fetch` option) that returns a provider's
  reply made by hand, and check the requests it sent.
- **Tests of the Node handlers** serve `createDocumentHandlers` on a local HTTP server on
  127.0.0.1.
- **PDFs** for the tests are written by hand in `test/pdf-fixtures.ts`, or kept in
  `test/fixtures/pdf/`. A test file that reads PDFs imports `./load-pdf-libraries.js` first. Each
  test file runs in a process of its own, and the library loads pdf.js and pdf-lib on first use:
  this import loads them while the file is collected, where no timeout applies, and not inside the
  first test's 5 s. Leave it out of a file that mocks them as not installed
  (`test/view-pages-library.test.ts`).
- **Stored shapes** (`DocumentMeta`, `ToolTurn`, H7). `test/stored-shapes.test.ts` reads what
  earlier versions stored (`test/fixtures/stored/<version>/`, recorded with
  `scripts/record-stored-shapes.mjs`, never edited by hand; `.idx` files are binary in
  `.gitattributes`). A change that removes, renames or retypes a field, gives one a new meaning, or
  adds one an older version must not ignore raises `DOCUMENT_META_VERSION` or `TOOL_TURN_VERSION`.
  The new version still reads the shape before it (N-1), and the same change records a fixture of
  the last version that wrote that shape. An optional field older versions can ignore (as
  `appData` in 0.10.2) raises nothing: name it, with its version, in `ADDED_AFTER_0_10_2` of the
  test "stores the metadata fields 0.10.2 stored". A new shape keeps `expiresAt`, `createdAt` and
  the `<id>.txt` name meaningful to the version before, whose `sweep` acts on them.
- **A slow test** gets a `timeout` of its own, with a comment that says how long it takes in a
  usual run and on a busy machine. That timeout holds under `npm run coverage` too, where the test
  is several times slower: when it takes more than half of it there, raise it, and say that time
  too. When a test could reach the library's own time limits on a busy machine (the regex limits
  read `performance.now()`), stop that clock with `vi.useFakeTimers({ toFake: ["performance"] })`,
  as `test/volume.test.ts` does.
- **A test that holds work to the clock** goes in a file of `test/timing/`, the `timing` project:
  `test/timing/<topic>.timing.test.ts`, a file of its subject or a new one. The other tests of
  its subject stay in their own file, and helpers both use go in a module of `test/` that both
  import (`test/pdf-fixtures.ts`, `test/word-fixtures.ts`); what the clock is read with is in
  `test/timing/clock.ts`. Such a test checks an elapsed time or an event-loop gap of work under a
  bound, counts the pauses that work leaves for a timer, or counts events in a time. With a bound
  less than about 10 times what the work takes on an idle machine, these failed when other files
  ran beside them on a busy machine, and coverage slows the work several times more. The files of
  `test/timing/` run one at a time, after the others, with one retry and 20 s for each test, and
  `npm run coverage` leaves them out. A wait on a timer alone (a 50 ms limit checked under 2 s)
  stays in the `unit` project. So do timers counted against a timer (heartbeats of 20 ms, at least
  4 in 260 ms), and a check that work does not hang, under a bound far above its time on a busy
  machine (a child process started within 8 s). `npx vitest run --project unit` runs the rest
  alone. Bars on whole workloads (a log of 100 MB, 100 uploads at once) are not tests: they are
  budgets in `scripts/perf.ts`, which CI runs in a job of its own (`npm run perf`).

A test that is not about owners makes its library with `requireOwner: false`; a test of ownership
uses the default, and passes an owner on every call, as a server does.

A test of the loop, from start to answer:

```ts
// test/search-then-answer.test.ts
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore } from "llm-large-files";
import { calls, fakeModel, says, serviceLog, utf8 } from "./fake-model.js";

describe("the tool loop", () => {
  it("searches a log too large to send, then answers", async () => {
    // The log (about 440 KB, about 326,000 estimated tokens) is over the default inlineTokens of
    // 200,000, so the model gets a card and reads it through tools. A small inlineTokens keeps it
    // a card if the default changes.
    // One user: no owner checks (requireOwner is on by default).
    const files = createLargeFiles({ store: new MemoryDocumentStore(), budget: { inlineTokens: 1_000 }, requireOwner: false });
    const meta = await files.ingest({ name: "app.log", bytes: utf8(serviceLog(5_000)) });
    const search = { id: "c1", name: "search_document", args: { document_id: meta.id, query: "ERROR", mode: "exact" } };
    const model = fakeModel([calls([search]), says("51 errors, the first at line 97.")]);

    const result = await askWithFiles({
      files,
      model,
      documentIds: [meta.id],
      messages: [{ role: "user", text: "How many errors?" }],
    });

    expect(model.requests).toHaveLength(2);
    expect(result).toMatchObject({ answered: true, turns: 2, text: "51 errors, the first at line 97." });
    expect(result.steps).toEqual(["Search app.log (exact) for “ERROR” — 51 matching lines"]);
  });
});
```

The same ways of testing, seen from an app that uses the library (a scripted model, the real
adapters with a fake `fetch`, recorded replies, timers, live tests that cost little), are in
[docs/guides/testing.md](docs/guides/testing.md).

## The evals

`evals/` holds the eval suite: Hebrew and English questions over synthetic files that
`evals/fixtures.ts` builds, each with the facts its answer must hold (`evals/cases.ts`), run through
`askWithFiles` with Gemini as the company chatbot asks them. `evals/cassettes` keeps a recording of
each case on each model, and `evals/baseline/0.99.15.json` the runs of 0.99.15, which a recording
or a live run is compared with by default. It is not published, and the tests do not run it: it
has its own Vitest config, `vitest.evals.config.ts`. The recorder under it is published: it is
`src/testing/record.ts` (in `evals/lib/` until 0.99.18), and `llm-large-files/testing` exports
`recordingFetch`, `replayFetch`, `recordingModel`, `replayModel`, `readCassette` and
`CassetteMissError` from it. What a cassette file holds is therefore public: a change to it needs
a line in the changelog, and every cassette recorded again. The file's other exports
(`lenientFetch`, `runRecorder`, the outline helpers) are for `evals/` and the tests only.
[Testing](docs/guides/testing.md#the-librarys-own-evals) lists every option of `evals/cli.mjs`.

```bash
npm run eval:replay                          # the strict replay of evals/cassettes: no network, no key
npm run eval:fingerprint                     # for a refactor: this build against a fingerprint written before it
npm run eval:recheck                         # the facts checked again on the recorded answers
npm run eval:compare -- --control a.json --treatment b.json   # two results files, one checker: no key
GEMINI_API_KEY=… npm run eval:record         # each case once on each model, recorded again
GEMINI_API_KEY=… npm run eval:live -- --k 3  # each case three times
```

**A tool for a refactor: `npm run eval:fingerprint`.** It is run by hand, and CI does not run it.
It replays every cassette leniently (its recorded model turns answered in order, whatever the
request) and compares the hash and size of each request the build sends, and a digest of each
question's events and result, with `evals/results/fingerprint.json`, a file of your checkout that
git does not keep. Before a refactor, write it on the commit you start from
(`npm run eval:fingerprint -- --write`); after it, `npm run eval:fingerprint` names every cassette
that moved. The strict replay sees a request that changed; the fingerprint also sees an event or a
field of the result that did. `EVAL_FINGERPRINT_DUMP=<folder>` writes what each digest read, one
file per cassette, to compare two builds. It says nothing of quality: the recorded turns answer
other requests than those they were recorded for.

**The strict replay: `npm run eval:replay`.** It fails a request that differs from its recording
with "prompt changed: re-record", naming the case, the request and the first field that differs,
and checks that a fact an answer held when it was recorded holds again. The whole-file prompts are
covered by the cases of kind "whole-read" (`contract-summary`, `diary-timeline`): a replay fails
when such a case's recording holds no whole read. CI runs it on every pull request
(`evals-replay`). The cassettes are recordings of this build: they were
recorded again for 0.99.17, 59 cases on each model, after 0.99.16 and 0.99.17 changed the requests
of the recordings of 0.99.15, the last time once the model was asked to cite with marks. A change that moves a request on purpose records them again:

- Record with `npm run eval:record`, with a Gemini API key in `GEMINI_API_KEY`: every case, on
  Gemini 3.5 Flash-Lite and 3.8 Flash, which costs about 7.1 million input tokens (the recording
  made with citation marks; 45% of them were cached), and a little more for the cases whose one
  run misses a fact and is recorded again (4 of 118 then). `--cases id,id` records only those. Load the key into the
  environment without printing it, and never write it to a file: a cassette redacts the key header
  and the `key` parameter, and a test fails when a file under `evals/` holds a Google API key.
- Review the diff: each request file keeps the outline of the request's fields, so the diff shows
  which ones changed, and `case.json` whether each fact held. A fact that held before and fails now
  is a finding of the change: say so in the pull request.
- Run `npm run eval:live -- --k 3` before a release, and on a change that may make models use tools
  differently: a recording is one run, and a live run varies. A recording fails a case when a
  question ends with an error, when a case with no `failsOn` entry for that model fails a fact, or
  when a fact that held in every run of the baseline fails now: it is one run, and is recorded
  again. A live run has its own gate, described below. The report figures the release gates and
  lists the facts lost.
- A change to a fact, with no request changed, needs no recording: `npm run eval:recheck` checks
  the facts again on the recorded answers and writes them to each `case.json`. Until it is run, a
  replay fails with "facts changed". Review the diff the same way. It rewrites every `case.json`
  it replays: keep only those of the cases you changed (`--cases id,id`), and revert the rest.

**The live gate (since 0.99.17).** A live run is a few runs of a model that answers a little
differently each time, so one miss in three fails nothing. A live run fails a case when:

- a question ends with an error, or was not asked;
- no run passes, and the case has no `failsOn` entry for that model;
- it is a regression against the baseline, by the rule of the compare below;
- a baseline fact is lost in every run.

It asks for a rerun only when one can help: the gate does not fail the case, the case has no
`failsOn` entry for that model, it has fewer than 12 runs, and its pass rate is lower than the
baseline's (or it failed some runs and the baseline has no run of it). The run prints such a case
(`TO RERUN …`), and the report lists it under "To rerun before judging" with the `eval:live`
command that brings it to 12 runs. A case that has its 12 runs is still printed and listed when
its pass rate is lower by 50 points or more than a baseline of fewer than 12 runs (6 of 12
against the 3 of 3 of `evals/baseline/0.99.15.json`): the rule of the compare needs 12 runs on
both sides, so the listing says how many runs the baseline's build lacks. With `--results` on a file that already holds runs, the gate
judges those runs of the model and case with the new ones, as the report does. "Facts lost
against the baseline" lists every lost fact with its "in N of M runs", and marks as confirmed
those lost in every run or in a case that is a regression. On 0.99.17's A/B (118 cases, 3 runs of
each) this gate fails no case and asks to rerun 7.

**Comparing two builds: `npm run eval:compare`.** It takes two results files as `eval:live` writes
them, a control and a treatment (one arm in each), checks every run of both again with this
build's facts, and writes a plain diff. It needs no key, makes no run and reads no cassette. With
`--results out.json` it writes the comparison there and its Markdown beside it; without, the
Markdown goes to the output.

```bash
npm run eval:compare -- --control runs/0.99.15.json --treatment runs/this-build.json --results evals/results/compare.json
```

It says how many runs changed verdict when checked again, and for each model the cases compared
and the passes of all their runs in each arm. Then it lists the cases whose pass rates differ, one
row each, with the passes of each arm, the difference in percentage points, and a label (`labelOf`
in `evals/lib/gate.ts`, the rule the live gate uses too):

- **regression**: both arms have at least 3 runs, the control passed every run and the treatment
  none; or both have at least 12 runs and the treatment's pass rate is lower by 50 points or more
  (2 of 12 against 12 of 12).
- **improvement**: the mirror of each.
- **differs**: any other difference. Nothing is judged. When an arm has fewer than 12 runs, the
  row says how many more each arm needs, and the report ends with the `eval:live` command of each
  arm for those cases. Copy the control's file first when it is the committed baseline.

Cases with equal pass rates are only counted, and cases only one file holds are listed apart.

On the rerun of four Flash cases of 0.99.17's A/B, 6 runs in each arm, `ledger-credits-lrm` read 6
of 6 against 3 of 6 as the two files were written, each checked by its own build. Compared, it is
6 of 6 against 6 of 6: three runs of the treatment that failed now pass. `cleaning-sanctions` (5
of 6 against 4 of 6) and `diary-planted-nothing` (3 of 6 against 5 of 6) differ, with 6 more runs
for each arm.

The rules of practice, for anyone who reads a live run:

- Check both arms with one checker. A fact changes between releases, and two results files each
  hold the verdicts of the build that wrote them. The compare mode checks both again.
- 3 runs can only raise a question. `log-tight-window` read 4 of 6 against 1 of 6, then 6 of 12
  against 6 of 12 once 6 more runs were made in each arm.
- Rerun a doubtful case to 12 runs in each arm before calling it worse.
- A case with no control cannot be called a regression: a case the baseline has no run of is
  listed apart, and is not compared.

**The report per question (since 0.99.17).** A chat of several questions passes only when every
question passes, so one hard question hid the others. The row of such a case gives each question's
passes after the case's own, `0 of 3 (by question: 3/3, 3/3, 0/3, 3/3, 3/3)`, and so do the compare
mode's rows. A case of one question is shown as before. For a failed fact the report prints the
answer of the failing question in the run its detail is from, and names that run: the answer whole
up to 400 characters, else its first 200 and its last 200, since a total given after its rows
stands at the end.

**Known failures by model: `failsOn`.** A case of `evals/cases.ts` can list the models whose
recorded answer is known to fail one of its facts, each with why:
`failsOn: { "gemini-3.8-flash": "…" }` (`Record<model, why>`, new in 0.99.13). It is a finding of
the eval, kept until a fix makes the answer pass, and the report lists it under "Known to fail on a
model". A recording does not fail such a case on that model for a failed fact, and a live run does
not fail it for passing no run; a fact lost against the baseline still fails a recording, and a
live run when it is lost in every run. Replay and recheck fail the other way: when a listed model's
recorded answer passes every fact, the entry is stale ("known to fail, and passes"), and is taken
out. `failsOn090` says why a case fails on 0.9.0, for every model: the report lists it, and no
gate reads it, since the baseline is 0.99.15's. On the recordings of 0.99.17 three cases have
`failsOn` entries: `cleaning-sanctions` (Flash-Lite), and `chat-five-questions` and
`chat-five-questions-history` (both models). Each failed three recordings and most runs of the
live A/B of 2026-11-29.

**The `rows` fact.** `{ rows: { document, valid } }` checks that every sheet row an answer names
("Row 32", "שורה 55, 108, 161", "שורות 5, 7 ו-9", a range by its two ends) is one of `valid`, the
Excel rows of the answer in that workbook, so a right number told with a wrong row fails. Line
citations (L55) are not rows, and an answer that names no row passes. When a wrong row is the text
line of a right one, the detail says so ("row 55 is text line 55, Excel row 53"): the model counted
lines, not Excel rows. Six cases have it (`sales-east`, `sales-east-searched`, `sales-hebrew`,
`budget-units`, `budget-which-row`, and 0.99.17's `budget-chat-rows`), and it fails no answer of
the recordings of 0.99.17, in the text shown or in what the model wrote (on those of 0.99.15 it
failed what Flash-Lite wrote on `budget-units` and `budget-which-row`, both then in `failsOn`).
`test/evals-rows-fact.test.ts` checks that the recorded failures and the `failsOn` entries of
these cases are the same list. `npm run eval:recheck` needs no key.

**What the facts read (since 0.99.16).** Facts are checked on the text the user sees
(`citationMarkers: "remove"`): `case.json`'s `answer` is that text, and `modelText` the model's own
text when it differs. `rows` and `mustNotClaim` facts are also checked on `modelText` and reported
apart (`modelFacts`, `modelPassed`): a `failsOn` entry stays while `modelText` still fails, even when
the text shown passes. `mustCite` reads `result.sources`. Numbers of citations ("L12", "line 12",
"[6]", "⟦6⟧") and of rows ("Row 6", "שורה 6") are no answer, unless the fact is of `kind: "row"`.
Each question also keeps its tool calls with their arguments and errors, its chips, its sources (no
quotes), its `lineTalk` and its citation score.

**The number fact (since 0.99.17).** `{ number, tolerance }` passes when the number is anywhere in
the answer, within its tolerance (0.005 when it names none), read as above. From 0.99.16 the number
had to be in the answer's first 3 non-empty lines, and an answer that listed its rows and gave the
right total after them failed, on both arms of the A/B, about half the time. Whether the answer
leads with its number (it is in those first 3 lines) is now reported and gates nothing: `leads` on
the result of a number fact that passed, and one line of the report's gates, "Answers that lead
with their number", as "X of Y" over the number facts that passed. On the recordings of 0.99.17,
73 of 75 lead on Flash-Lite and 69 of 77 on Flash. A fact tied to a label (`near`) reads the number
after the label on its line, and, when the label ends its line (only spaces, a colon, emphasis or
a list marker follow it), on the next non-empty line: "Total:" then "- 500". A numeric
`mustNotClaim` compares within 0.005, as a number fact does. The `anywhere` flag is gone: it asked
for what every number fact now does.

**Size and the forced closing (0.99.16).** A results file that holds several arms (runs with
another `--close-after`, or the arms a results file of the live A/B of 0.99.16 or 0.99.17 names)
is reported per arm: totals, gates and lost facts never pool them, and the phase-2 table pairs
each arm with the control of the same model and closing.

```bash
npm run eval:size                          # offline size replay: this build's requests against the recorded ones
npm run eval:live -- --close-after 1 --k 3 --cases <ids>   # the forced-closing variant (live)
```

`npm run eval:size` replays each cassette's recorded model turns leniently (its recorded turns
answered in order, whatever the request) and compares the bytes of the requests this build makes
with those the cassette recorded. It fails when a model's total is over +3% (`--size-limit`) or
when a case errors; cases over +3% are listed to explain, and recorded calls that now return an
error are listed. Output in `evals/results/size.json` and `size.md` (not committed). The baseline
of record and live is `evals/baseline/0.99.15.json`, merged from 0.99.15's A/B and recording by
`evals/merge-results.mjs` (its 6 tables cases have 1 run each). A case marked `awaitsRecording`
is skipped by replay, recheck, size and fingerprint until it is recorded. None is marked now:
`orders-row-searched`, and 0.99.17's `log-tight-window`, `chat-five-questions`,
`chat-five-questions-history` and `budget-chat-rows`, were first recorded with the cassettes of
0.99.17, and the baseline has no run of them.

**History the guide's way (0.99.17).** A case with `history` asks every question with that policy
(`chat-five-questions-history` against `chat-five-questions`: decision 2's A/B). A case with
`guideHistory: true` builds its history as the chatbot guide does: remove mode, `pruneToolTurns`,
`assistantTurnOf`, `history: { fullQuestions: 2, wholeReads: 2 }`, and the files new with a
question (never the first) as its `attachments`. `--guide-history on` (or `EVAL_GUIDE_HISTORY`)
does that for every case, to name the cassettes it changes; the runs then say `guideHistory:
true`, and so does the case.json of a recording made with it, whose replay then builds the history
the guide's way without the flag.

The cassettes stay small (the folder is under 5 MB, which a test checks; the recordings of 0.99.17
take 4.2 MB of it): they keep hashes and
outlines of the requests, not their text. The files of the evals are synthetic, built by code: add
no real document. A new case goes in `evals/cases.ts`, with facts worked out in
`evals/fixtures.ts` from the numbers the file is built with, and is recorded with `--cases`.

## The changelog

Every change a user of the package can see gets an entry in [CHANGELOG.md](CHANGELOG.md), in the
same pull request: a change to the API, to behavior, to the text the model is sent, or a fix.
Changes only to tests or to internal code need none.

Entries go under the top version heading, marked "not released yet". If the top version already
has a date, start a new heading above it. Put each entry in one of the four parts:

- **Upgrading: what you need to change.** Whether code written for the previous version still
  compiles, then each difference in behavior an app may need to act on, with what to do. Always
  present: a version with nothing to change says "Nothing."
- **New: what you can add.** New exports, options, tools and fields, with a link to the page that
  explains them.
- **Changed: what works differently.** Behavior that changes with no change to the app's code.
- **Fixed.** Bugs, by what an app developer saw.

[docs/publishing.md](docs/publishing.md) says what each part holds in full, how to check the public
types against the last release, and how the heading gets its date and the version its number at
release. A template of an entry is in a comment at the top of CHANGELOG.md.

## The docs

A change a user can see updates the docs in the same pull request. Each topic has one page that
owns it; [docs/README.md](docs/README.md) lists every page and what it covers.

- Change the page that owns the topic, and link to it from other pages instead of repeating it.
- A new export or option goes on the reference page of its module in `docs/reference/`, with its
  default. The guide for the task shows it where it matters.
- Code samples in the docs and README.md are TypeScript that must compile against the current
  types. `npm run typecheck:docs` compiles every block fenced as `ts`, each as a module of its own,
  and names the page and the line of what does not compile. A sample may be a part of a program: a
  name it does not declare (`files`, `session`) and what it imports from a module that is not this
  package (`express`, `./large-files.js`) are `any`, so say in a comment where such a name comes
  from. Everything else is checked: what it imports from the package, the options it passes, the
  fields it reads. A block that shows a shape is written as a declaration (`declare function`,
  `type`), or fenced as `text`. The check does not run a sample: run a new one once, in a file
  that imports the package.
- `docs/`, README.md and CHANGELOG.md are published to npm with the package. CONTRIBUTING.md and
  `examples/` are not.
