// The statistics of the evals' comparisons (evals/lib/stats.ts, 0.99.17), against known values: the
// two-sided Fisher exact p of two arms' passes and failures, the estimate of pass^k that compares 3
// runs with 12 on one horizon, the seeded interval of a mean difference, and the verdict in words
// that the compare mode and the live gate share.
import { describe, expect, it } from "vitest";
import { fisherTwoSided, pairedBootstrap, passHatK, verdictOf, type Verdict } from "../evals/lib/stats.js";

describe("fisherTwoSided: the two-sided Fisher exact p of a 2×2 table", () => {
  it("gives the known values of small tables", () => {
    expect(fisherTwoSided(3, 0, 1, 2)).toBeCloseTo(0.4, 12);
    expect(fisherTwoSided(3, 0, 0, 3)).toBeCloseTo(0.1, 12);
    expect(fisherTwoSided(3, 0, 2, 1)).toBeCloseTo(1, 12);
    expect(fisherTwoSided(6, 0, 3, 3)).toBeCloseTo(2 / 11, 12);
    expect(fisherTwoSided(6, 6, 6, 6)).toBeCloseTo(1, 12);
    // 4 of 6 against 1 of 6, the false alarm of the tight-window case: 192 of 792 tables.
    expect(fisherTwoSided(4, 2, 1, 5)).toBeCloseTo(192 / 792, 12);
    // 12 of 12 against 6 of 12: the least likely tables on both sides, 2 × 924 of 134,596.
    expect(fisherTwoSided(12, 0, 6, 6)).toBeCloseTo((2 * 924) / 134596, 12);
  });

  it("does not depend on which arm or which outcome comes first, and is 1 for an empty table or an arm with no run", () => {
    for (const [a, b, c, d] of [[3, 0, 1, 2], [5, 1, 2, 4], [7, 5, 12, 0], [0, 3, 2, 1]] as const) {
      const p = fisherTwoSided(a, b, c, d);
      expect(fisherTwoSided(c, d, a, b)).toBeCloseTo(p, 12);
      expect(fisherTwoSided(b, a, d, c)).toBeCloseTo(p, 12);
      expect(fisherTwoSided(a, c, b, d)).toBeCloseTo(p, 12);
      expect(p).toBeGreaterThan(0);
      expect(p).toBeLessThanOrEqual(1);
    }
    expect(fisherTwoSided(0, 0, 0, 0)).toBe(1);
    expect(fisherTwoSided(2, 1, 0, 0)).toBe(1);
  });

  it("can never be under 0.05 with 3 runs in each arm, and is with 12 of 12 against 6 of 12", () => {
    let least = 1;
    for (let control = 0; control <= 3; control++) for (let treatment = 0; treatment <= 3; treatment++) least = Math.min(least, fisherTwoSided(control, 3 - control, treatment, 3 - treatment));
    expect(least).toBeCloseTo(0.1, 12);
    expect(fisherTwoSided(12, 0, 6, 6)).toBeLessThan(0.05);
  });

  it("refuses what is not a count", () => {
    expect(() => fisherTwoSided(1.5, 0, 1, 2)).toThrow(RangeError);
    expect(() => fisherTwoSided(1, -1, 1, 2)).toThrow(/whole numbers from 0/);
  });
});

describe("passHatK: the unbiased estimate of passing k runs in a row", () => {
  it("is C(passes, k) / C(runs, k)", () => {
    expect(passHatK(3, 3, 3)).toBe(1);
    expect(passHatK(2, 3, 3)).toBe(0);
    expect(passHatK(0, 3, 3)).toBe(0);
    expect(passHatK(6, 12, 3)).toBeCloseTo(20 / 220, 12);
    expect(passHatK(11, 12, 3)).toBeCloseTo(165 / 220, 12);
    expect(passHatK(12, 12, 3)).toBe(1);
    expect(passHatK(2, 3, 2)).toBeCloseTo(1 / 3, 12);
    expect(passHatK(4, 6, 1)).toBeCloseTo(4 / 6, 12);
  });

  it("is undefined with fewer than k runs", () => {
    expect(passHatK(1, 1, 3)).toBeUndefined();
    expect(passHatK(2, 2, 3)).toBeUndefined();
    expect(passHatK(2, 2, 2)).toBe(1);
  });

  it("puts 3 runs and 12 runs on one horizon: a case that passes half its runs", () => {
    // The mean over the four outcomes of 3 runs at one half, weighted 1, 3, 3, 1 of 8, is one eighth.
    const three = (1 * passHatK(0, 3, 3)! + 3 * passHatK(1, 3, 3)! + 3 * passHatK(2, 3, 3)! + 1 * passHatK(3, 3, 3)!) / 8;
    expect(three).toBeCloseTo(0.125, 12);
    // 6 of 12 reads 0.09, near one eighth, where "every run passed" reads 0.
    expect(passHatK(6, 12, 3)).toBeCloseTo(0.0909, 3);
  });
});

describe("pairedBootstrap: the mean of per-case differences and its 95% interval", () => {
  const spread = Array.from({ length: 100 }, (_, index) => (index % 2 === 0 ? 1 : 0));

  it("gives the same interval for the same differences, and the mean of the differences", () => {
    const first = pairedBootstrap(spread, { seed: 7 });
    expect(pairedBootstrap(spread, { seed: 7 })).toEqual(first);
    expect(pairedBootstrap(spread)).toEqual(pairedBootstrap(spread, { resamples: 2000, seed: 1 }));
    expect(first.mean).toBe(0.5);
    // The cases in another order are the same cases.
    expect(pairedBootstrap([...spread].reverse(), { seed: 7 })).toEqual(first);
    expect(pairedBootstrap([0.9, -0.3, 0.1, 0, 0.4])).toEqual(pairedBootstrap([0, 0.4, 0.9, 0.1, -0.3]));
    expect(pairedBootstrap([0.5, -1, 0, 0.25]).mean).toBeCloseTo(-0.0625, 12);
  });

  it("is near the known interval of a mean: half of 100 cases differ by 1, so about 0.5 ± 0.1", () => {
    const { low, high } = pairedBootstrap(spread);
    expect(low).toBeGreaterThan(0.38);
    expect(low).toBeLessThan(0.43);
    expect(high).toBeGreaterThan(0.57);
    expect(high).toBeLessThan(0.62);
    // The values of this seed, pinned: a change to the generator or to the percentiles moves them.
    expect({ low, high }).toEqual({ low: 0.4, high: 0.6 });
  });

  it("has no width when every case differs the same, covers both values of two cases, and gives zeros for none", () => {
    expect(pairedBootstrap([0.25, 0.25, 0.25])).toEqual({ mean: 0.25, low: 0.25, high: 0.25 });
    expect(pairedBootstrap([0, 0, 0, 0])).toEqual({ mean: 0, low: 0, high: 0 });
    expect(pairedBootstrap([0, 1])).toEqual({ mean: 0.5, low: 0, high: 1 });
    expect(pairedBootstrap([])).toEqual({ mean: 0, low: 0, high: 0 });
  });

  it("takes the number of resamples, and another seed gives another draw", () => {
    const uneven = [0.9, -0.3, 0.1, 0, 0.4, -0.7, 0.2, 0.33];
    expect(pairedBootstrap(uneven, { resamples: 50, seed: 3 })).toEqual(pairedBootstrap(uneven, { resamples: 50, seed: 3 }));
    expect(pairedBootstrap(uneven, { resamples: 50, seed: 3 })).not.toEqual(pairedBootstrap(uneven, { resamples: 50, seed: 4 }));
    const { mean, low, high } = pairedBootstrap(uneven);
    expect(low).toBeLessThan(mean);
    expect(high).toBeGreaterThan(mean);
  });
});

describe("verdictOf: a case's passes in the treatment against the control's", () => {
  const verdict = (control: [number, number], treatment: [number, number]): Verdict => verdictOf({ passes: control[0], runs: control[1] }, { passes: treatment[0], runs: treatment[1] }).verdict;

  it("is same for equal rates, whatever the runs", () => {
    expect(verdict([3, 3], [3, 3])).toBe("same");
    expect(verdict([6, 12], [6, 12])).toBe("same");
    expect(verdict([1, 3], [4, 12])).toBe("same");
    expect(verdict([0, 3], [0, 6])).toBe("same");
  });

  it("is worse when the treatment's rate is lower and p is under 0.05", () => {
    expect(verdict([12, 12], [6, 12])).toBe("worse");
    expect(verdict([6, 6], [1, 6])).toBe("worse");
    expect(verdictOf({ passes: 12, runs: 12 }, { passes: 6, runs: 12 }).p).toBeCloseTo(0.01373, 4);
  });

  it("is worse when the treatment passes no run of at least 3 and the control passes two thirds or more of at least 3", () => {
    // p is 0.1 and 0.4: the second rule alone.
    expect(verdictOf({ passes: 3, runs: 3 }, { passes: 0, runs: 3 })).toEqual({ verdict: "worse", p: expect.closeTo(0.1, 12) });
    expect(verdict([2, 3], [0, 3])).toBe("worse");
    expect(verdict([4, 6], [0, 3])).toBe("worse");
    // The control passes under two thirds, the treatment has under 3 runs, or the control has under 3: a question.
    expect(verdict([1, 3], [0, 3])).toBe("rerun");
    expect(verdict([3, 6], [0, 3])).toBe("rerun");
    expect(verdict([3, 3], [0, 2])).toBe("rerun");
    expect(verdict([1, 1], [0, 3])).toBe("rerun");
    // The treatment passes one run: no longer "no run".
    expect(verdict([3, 3], [1, 3])).toBe("rerun");
  });

  it("is better by the mirror of both rules", () => {
    expect(verdict([6, 12], [12, 12])).toBe("better");
    expect(verdict([0, 3], [3, 3])).toBe("better");
    expect(verdict([0, 3], [2, 3])).toBe("better");
    expect(verdict([0, 3], [1, 3])).toBe("rerun");
    expect(verdict([0, 2], [3, 3])).toBe("rerun");
  });

  it("is rerun when the rates differ, neither rule holds, and an arm has fewer than 12 runs", () => {
    expect(verdict([3, 3], [2, 3])).toBe("rerun");
    // The false alarms of the live A/B: 6 of 6 against 3 of 6, and 4 of 6 against 1 of 6.
    expect(verdictOf({ passes: 6, runs: 6 }, { passes: 3, runs: 6 })).toEqual({ verdict: "rerun", p: expect.closeTo(2 / 11, 12) });
    expect(verdict([4, 6], [1, 6])).toBe("rerun");
    expect(verdict([7, 12], [5, 11])).toBe("rerun");
    expect(verdict([2, 3], [7, 12])).toBe("rerun");
  });

  it("is varies when the rates differ with 12 runs or more in both arms and p is 0.05 or more", () => {
    expect(verdict([7, 12], [5, 12])).toBe("varies");
    expect(verdict([12, 12], [9, 12])).toBe("varies");
    expect(verdict([10, 14], [8, 12])).toBe("varies");
    // One more failure of the treatment brings p under 0.05.
    expect(verdictOf({ passes: 12, runs: 12 }, { passes: 8, runs: 12 }).p).toBeGreaterThan(0.05);
    expect(verdict([12, 12], [7, 12])).toBe("worse");
  });
});
