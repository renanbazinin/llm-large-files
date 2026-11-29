// CARD-HOOK's byte gate (D23, offline plan item 14): a card hook that changes nothing sends what no
// hook sends. Every recorded case is replayed with a hook on its cards that returns undefined, and
// with one that gives the same result back (the card is then written again from it): each request
// must match its recording, byte for byte. The evals pass no hook of their own.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { CardHook, LargeFiles, PrepareOptions } from "llm-large-files";
import { evalCases } from "../evals/cases.js";
import { evalLibrary } from "../evals/fixtures.js";
import { runCase } from "../evals/lib/runner.js";

const CASSETTES = fileURLToPath(new URL("../evals/cassettes", import.meta.url));
const MODELS = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];

/** The library with `hook` on the cards of every question's prepare, and how many cards it saw. */
function withCardHook(files: LargeFiles, hook: CardHook): { files: LargeFiles; seen: { cards: number } } {
  const seen = { cards: 0 };
  const counted: CardHook = (context) => {
    seen.cards++;
    return hook(context);
  };
  return { files: { ...files, prepare: (ids, base, options) => files.prepare(ids, base, { ...options, onCard: counted } as PrepareOptions) }, seen };
}

describe("a card hook that changes nothing", () => {
  for (const [name, hook] of [["returns undefined", () => undefined], ["gives the same result back", (context) => ({ result: context.result })]] as Array<[string, CardHook]>) {
    it(`${name}: every recorded request is sent as recorded`, async () => {
      const library = await evalLibrary();
      const hooked = withCardHook(library.files, hook);
      const problems: string[] = [];
      let replayed = 0;
      for (const model of MODELS) {
        for (const evalCase of evalCases(library.facts)) {
          if (!existsSync(path.join(CASSETTES, model, evalCase.id, "case.json"))) continue;
          const run = await runCase({ mode: "replay", evalCase, model, library: { ...library, files: hooked.files }, cassettes: CASSETTES });
          replayed++;
          if (run.replayProblems?.length) problems.push(`${model}/${evalCase.id}: ${run.replayProblems.join("; ")}`);
        }
      }
      expect(replayed).toBe(108);
      expect(problems).toEqual([]);
      // The hook ran: 44 of the recordings have a card.
      expect(hooked.seen.cards).toBeGreaterThan(44);
    }, 600_000);
  }
});
