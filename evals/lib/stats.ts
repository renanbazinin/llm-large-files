// The statistics the evals judge two arms with: pure functions, with no dependency. A live case is
// run a few times and a model answers a little differently each time, so the pass counts of two
// builds differ by chance: with 3 or 6 runs a case can read 4 of 6 against 1 of 6 when nothing
// changed (it read 6 of 12 against 6 of 12 once 6 more runs were made). These say how far two
// counts are from chance, compare arms of unequal runs on one horizon, and give the verdict in
// words that the compare mode (compare.ts) and the live gate (gate.ts) share.

/** ln(n!), kept as it is summed: the counts of an eval are small. */
const logFactorials: number[] = [0];
function logFactorial(n: number): number {
  for (let next = logFactorials.length; next <= n; next++) logFactorials[next] = logFactorials[next - 1]! + Math.log(next);
  return logFactorials[n]!;
}

/**
 * The two-sided Fisher exact p of the 2×2 table [[a, b], [c, d]]: with the sums of its rows and
 * columns kept, the sum of the probabilities of every table no more likely than the one seen. For
 * two arms: a and b are the passes and the failures of one, c and d those of the other.
 * (3, 0, 1, 2) gives 0.4, (3, 0, 0, 3) gives 0.1, and (6, 0, 3, 3) gives 0.18: 3 runs of each arm
 * can never reach 0.05, and 6 of 6 against 3 of 6 does not reach it either.
 */
export function fisherTwoSided(a: number, b: number, c: number, d: number): number {
  for (const count of [a, b, c, d]) if (!Number.isInteger(count) || count < 0) throw new RangeError(`fisherTwoSided takes four counts, whole numbers from 0, and got ${[a, b, c, d].join(", ")}.`);
  const first = a + b;
  const second = c + d;
  const left = a + c;
  const all = first + second;
  // The probability of the table whose top-left cell is x, the sums kept (hypergeometric).
  const logOf = (x: number) => logFactorial(first) + logFactorial(second) + logFactorial(left) + logFactorial(all - left) - logFactorial(all) - logFactorial(x) - logFactorial(first - x) - logFactorial(left - x) - logFactorial(second - left + x);
  const seen = logOf(a);
  let p = 0;
  for (let x = Math.max(0, left - second); x <= Math.min(first, left); x++) {
    // "No more likely", with room for the rounding of two tables that are equally likely.
    if (logOf(x) <= seen + 1e-7) p += Math.exp(logOf(x));
  }
  return Math.min(1, p);
}

/**
 * The unbiased estimate of "passes k runs in a row" (pass^k) from `passes` of `runs`: the share of
 * the ways to pick k of the runs that pick only passes, C(passes, k) / C(runs, k). Undefined when
 * there are fewer than k runs. With it, 3 runs and 12 runs are compared on the same horizon: "every
 * run passed" is harder to reach with 12 runs than with 3, and this is not.
 */
export function passHatK(passes: number, runs: number, k: number): number | undefined {
  if (runs < k) return undefined;
  if (passes < k) return 0;
  let share = 1;
  for (let picked = 0; picked < k; picked++) share *= (passes - picked) / (runs - picked);
  return share;
}

/** A small seeded generator (mulberry32): numbers from 0 up to 1, the same for the same seed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The mean of per-case differences (one arm's pass rate less the other's, case by case) and its
 * 95% interval, by resampling the cases with replacement `resamples` times: the 2.5th and the
 * 97.5th percentile of the resampled means. The generator is seeded and the differences are put in
 * order first, so the same differences give the same interval, in whatever order the cases come.
 * No difference gives zeros.
 */
export function pairedBootstrap(given: number[], options: { resamples?: number; seed?: number } = {}): { mean: number; low: number; high: number } {
  const { resamples = 2000, seed = 1 } = options;
  const differences = [...given].sort((left, right) => left - right);
  const count = differences.length;
  if (count === 0) return { mean: 0, low: 0, high: 0 };
  const meanOf = (pick: (index: number) => number) => {
    let total = 0;
    for (let index = 0; index < count; index++) total += pick(index);
    return total / count;
  };
  const random = seeded(seed);
  const means: number[] = [];
  for (let round = 0; round < resamples; round++) means.push(meanOf(() => differences[Math.floor(random() * count)]!));
  means.sort((left, right) => left - right);
  return { mean: meanOf((index) => differences[index]!), low: means[Math.floor(0.025 * resamples)]!, high: means[Math.min(resamples - 1, Math.ceil(0.975 * resamples) - 1)]! };
}

/** The passes of one case in one arm, over its runs. */
export type Counts = { passes: number; runs: number };

/**
 * How a case's passes in the treatment stand against the control's:
 * - "worse": the treatment's rate is lower, and either p is under 0.05, or the treatment passes no
 *   run of at least 3 while the control passes two thirds or more of at least 3;
 * - "better": the mirror;
 * - "rerun": the rates differ, neither rule holds, and an arm has fewer than 12 runs: a question,
 *   not a finding;
 * - "varies": the rates differ, both arms have 12 runs or more, and p is 0.05 or more;
 * - "same": equal rates.
 */
export type Verdict = "worse" | "better" | "rerun" | "varies" | "same";

/** The runs of each arm a doubtful case is rerun to before it is called worse. */
export const RUNS_TO_JUDGE = 12;
/** The p under which a difference of rates is taken as real. */
export const P_BAR = 0.05;

/** The verdict of one case (`Verdict`) and the Fisher p of its counts. Both arms have at least one run. */
export function verdictOf(control: Counts, treatment: Counts): { verdict: Verdict; p: number } {
  const p = fisherTwoSided(control.passes, control.runs - control.passes, treatment.passes, treatment.runs - treatment.passes);
  // The sign of the treatment's rate less the control's, in whole numbers.
  const sign = Math.sign(treatment.passes * control.runs - control.passes * treatment.runs);
  if (sign === 0) return { verdict: "same", p };
  // No run of at least 3 passes, where the other arm passes two thirds or more of at least 3.
  const lost = (from: Counts, to: Counts) => to.runs >= 3 && to.passes === 0 && from.runs >= 3 && from.passes * 3 >= from.runs * 2;
  if (sign < 0 && (p < P_BAR || lost(control, treatment))) return { verdict: "worse", p };
  if (sign > 0 && (p < P_BAR || lost(treatment, control))) return { verdict: "better", p };
  return { verdict: control.runs < RUNS_TO_JUDGE || treatment.runs < RUNS_TO_JUDGE ? "rerun" : "varies", p };
}
