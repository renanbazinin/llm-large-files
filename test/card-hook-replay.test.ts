// CARD-HOOK's byte gate (D23, offline plan item 14): a card hook that changes nothing sends what no
// hook sends. Every recorded case is replayed with a hook on its cards that returns undefined, and
// with one that gives the same result back (the card is then written again from it): each request
// must be the one the same replay sends with no hook, byte for byte (by its hash). The replays are
// lenient: a request need not be the recorded one, since the two replays are compared with each
// other and not with the recording. The evals pass no hook of their own.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { LargeFiles, PrepareOptions } from "llm-large-files";
import { evalCases } from "../evals/cases.js";
import { evalLibrary } from "../evals/fixtures.js";
import { runCase } from "../evals/lib/runner.js";
import { recorded } from "./sources-replay-lib.js";

const CASSETTES = fileURLToPath(new URL("../evals/cassettes", import.meta.url));
const MODELS = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];
/** A hook on cards, as `files.prepare` takes it. */
type OnCard = NonNullable<PrepareOptions["onCard"]>;

/** The library with `hook` on the cards of every question's prepare, and how many cards it saw. */
function withHookOnCards(files: LargeFiles, hook: OnCard): { files: LargeFiles; seen: { cards: number } } {
  const seen = { cards: 0 };
  const counted: OnCard = (context) => {
    seen.cards++;
    return hook(context);
  };
  return { files: { ...files, prepare: (ids, base, options) => files.prepare(ids, base, { ...options, onCard: counted } as PrepareOptions) }, seen };
}

describe("a card hook that changes nothing", () => {
  for (const [name, hook] of [["returns undefined", () => undefined], ["gives the same result back", (context) => ({ result: context.result })]] as Array<[string, OnCard]>) {
    it(`${name}: every request is the one sent with no hook`, async () => {
      const library = await evalLibrary();
      const hooked = withHookOnCards(library.files, hook);
      const problems: string[] = [];
      let replayed = 0;
      for (const model of MODELS) {
        for (const evalCase of evalCases(library.facts)) {
          if (!existsSync(path.join(CASSETTES, model, evalCase.id, "case.json"))) continue;
          const sent = async (files: LargeFiles) => {
            const hashes: string[] = [];
            const run = await runCase({ mode: "replay", lenient: true, evalCase, model, library: { ...library, files }, cassettes: CASSETTES, onRequest: ({ hash }) => hashes.push(hash) });
            return { hashes, errors: [...(run.replayProblems ?? []), ...run.questions.flatMap((question) => (question.error ? [question.error] : []))] };
          };
          const plain = await sent(library.files);
          const withHook = await sent(hooked.files);
          replayed++;
          if (withHook.errors.length) problems.push(`${model}/${evalCase.id}: ${withHook.errors.join("; ")}`);
          else if (withHook.hashes.join() !== plain.hashes.join()) problems.push(`${model}/${evalCase.id}: the requests with the hook are not those without it`);
        }
      }
      expect(replayed).toBeGreaterThan(0);
      expect(replayed).toBe(recorded().recordings);
      expect(problems).toEqual([]);
      // The hook ran: the recordings whose files are searched have cards (54 of 118 when this was written).
      expect(hooked.seen.cards).toBeGreaterThan(0);
    }, 600_000);
  }
});
