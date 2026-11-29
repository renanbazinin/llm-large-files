// A 429 that names no wait (E22, RETRY-1, 0.99.17): 4 retries from a 2 s base, half jitter, so
// 15-30 s in all, Google's own default for its own quota. Today's schedule (3 retries from 500 ms)
// gave up after 1.75-3.5 s. Only when the app gave no `retries`: `retries: 0` still sends nothing
// again. A named wait keeps `retries` (3); 5xx keeps 3 x 500 ms; `maxDelayMs` is the only cap.
import { describe, expect, it } from "vitest";
import { withRetry, type RetryOptions } from "llm-large-files";
import { httpError } from "./fake-model.js";
import { isTimeUp } from "../src/deadline.js";

/** Runs a request that fails with `errors` in order, then answers; the waits and the attempts made. */
async function schedule(errors: unknown[], retry: RetryOptions = {}, more: Parameters<typeof withRetry>[1] = {}, onWait?: (ms: number) => void) {
  const waits: number[] = [];
  let attempts = 0;
  let outcome: unknown;
  try {
    outcome = await withRetry(async () => {
      const error = errors[attempts++];
      if (error) throw error;
      return "done";
    }, { retry: { sleep: async (ms) => { waits.push(ms); onWait?.(ms); }, ...retry }, ...more });
  } catch (error) {
    outcome = error;
  }
  return { waits, attempts, outcome, total: waits.reduce((sum, ms) => sum + ms, 0) };
}

const busy = (count: number, status = 429) => Array.from({ length: count }, () => httpError(status, "Resource has been exhausted."));

describe("a 429 that names no wait", () => {
  it("is sent again 4 times, 15 to 30 s in all at the two ends of the jitter", async () => {
    const least = await schedule(busy(10), { random: () => 0 });
    expect(least.attempts).toBe(5);
    expect(least.waits).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(least.total).toBe(15_000);
    expect(least.outcome).toMatchObject({ status: 429 });
    const most = await schedule(busy(10), { random: () => 1 });
    expect(most.waits).toEqual([2_000, 4_000, 8_000, 16_000]);
    expect(most.total).toBe(30_000);
    // One that answers in time is answered.
    expect((await schedule(busy(4), { random: () => 0 })).outcome).toBe("done");
  });

  it("sends nothing again with retries: 0, and follows retries when the app gave them", async () => {
    const off = await schedule(busy(3), { retries: 0 });
    expect(off.attempts).toBe(1);
    expect(off.waits).toEqual([]);
    // The app's retries and base, as before 0.99.17.
    const own = await schedule(busy(5), { retries: 2, random: () => 0 });
    expect(own.attempts).toBe(3);
    expect(own.waits).toEqual([250, 500]);
    // Unless it names the 429 schedule itself.
    const both = await schedule(busy(9), { retries: 2, rateLimitRetries: 5, random: () => 0 });
    expect(both.attempts).toBe(6);
    expect(both.waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
    const base = await schedule(busy(9), { retries: 1, rateLimitBaseDelayMs: 100, random: () => 0 });
    expect(base.waits).toEqual([50]);
    // With retries given alone, one count for every error, as before: a 503 and a 429 take both.
    const shared = await schedule([httpError(503), ...busy(9)], { retries: 2, random: () => 0 });
    expect(shared.attempts).toBe(3);
    expect(shared.waits).toEqual([250, 500]);
    expect((await schedule(busy(9), { rateLimitRetries: 1, rateLimitBaseDelayMs: 300, random: () => 1 })).waits).toEqual([300]);
  });

  it("takes rateLimitRetries and rateLimitBaseDelayMs that are not finite numbers as not set", async () => {
    const odd = await schedule(busy(9), { rateLimitRetries: Number.NaN, rateLimitBaseDelayMs: Number.POSITIVE_INFINITY, random: () => 0 });
    expect(odd.waits).toEqual([1_000, 2_000, 4_000, 8_000]);
  });

  it("waits no longer than maxDelayMs", async () => {
    const capped = await schedule(busy(9), { maxDelayMs: 3_000, random: () => 0 });
    expect(capped.waits).toEqual([1_000, 2_000, 3_000, 3_000]);
  });

  it("keeps 3 retries for a 429 that names its wait, and 3 x 500 ms for a 503", async () => {
    const named = await schedule(Array.from({ length: 9 }, () => httpError(429, "slow down", 1_500)));
    expect(named.attempts).toBe(4);
    expect(named.waits).toEqual([1_500, 1_500, 1_500]);
    const least = await schedule(busy(9, 503), { random: () => 0 });
    expect(least.waits).toEqual([250, 500, 1_000]);
    expect(least.total).toBe(1_750);
    const most = await schedule(busy(9, 503), { random: () => 1 });
    expect(most.total).toBe(3_500);
    expect(most.attempts).toBe(4);
  });

  it("counts the 429s apart from the other failures", async () => {
    // One 503, then 429s: 1 retry of the one kind and 4 of the other.
    const mixed = await schedule([httpError(503), ...busy(9)], { random: () => 0 });
    expect(mixed.attempts).toBe(6);
    expect(mixed.waits).toEqual([250, 1_000, 2_000, 4_000, 8_000]);
  });

  it("never sends again a quota that ran out", async () => {
    const quota = await schedule([Object.assign(httpError(429, "Too many."), { code: "insufficient_quota" })]);
    expect(quota.attempts).toBe(1);
  });

  it("does not make a wait that would pass the cut-off of a deadline", async () => {
    let now = 0;
    const cut = await schedule(busy(9), { random: () => 0 }, { cutoff: { at: 2_500, now: () => now } }, (ms) => { now += ms; });
    // The first wait (1 s) ends before the cut-off; the second (2 s more) would not.
    expect(cut.waits).toEqual([1_000]);
    expect(cut.attempts).toBe(2);
    expect(isTimeUp(cut.outcome)).toBe(true);
    expect((cut.outcome as Error).cause).toMatchObject({ status: 429 });
    now = 0;
    // A 503 alike.
    const server = await schedule(busy(9, 503), { random: () => 0 }, { cutoff: { at: 100, now: () => now } }, (ms) => { now += ms; });
    expect(server.waits).toEqual([]);
    expect(isTimeUp(server.outcome)).toBe(true);
  });
});
