// The limiter of model requests (E18-E20, 0.99.17): one per library, free turns handed to the
// questions in turn (round-robin, as Kubernetes API Priority and Fairness serves its flows), a
// waiter that is stopped leaves the queue, and the counters `stats().modelRequests` reads.
import { describe, expect, it } from "vitest";
import { FairLimiter } from "../src/limiter.js";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("FairLimiter", () => {
  it("gives a turn at once while one is free, without a promise", () => {
    const limiter = new FairLimiter(2);
    const first = limiter.tryAcquire();
    const second = limiter.tryAcquire();
    expect(typeof first).toBe("function");
    expect(typeof second).toBe("function");
    expect(limiter.tryAcquire()).toBeUndefined();
    expect(limiter.load).toEqual({ active: 2, waiting: 0, waitedMs: 0 });
    first!();
    // Given back twice counts once.
    first!();
    expect(limiter.load.active).toBe(1);
  });

  it("serves the questions in turn, not in the order their requests came", async () => {
    const limiter = new FairLimiter(1);
    const held = limiter.tryAcquire()!;
    const order: string[] = [];
    const heavy = {};
    const light = {};
    const waits: Array<Promise<void>> = [];
    // The heavy question queues four requests, then the light one queues one.
    for (let index = 1; index <= 4; index++) waits.push(limiter.acquire(heavy).then((release) => { order.push(`heavy ${index}`); release(); }));
    waits.push(limiter.acquire(light).then((release) => { order.push("light"); release(); }));
    expect(limiter.load).toMatchObject({ active: 1, waiting: 5 });
    held();
    await Promise.all(waits);
    // FIFO would serve the light question last.
    expect(order).toEqual(["heavy 1", "light", "heavy 2", "heavy 3", "heavy 4"]);
    expect(limiter.load).toMatchObject({ active: 0, waiting: 0 });
  });

  it("takes three questions in rounds", async () => {
    const limiter = new FairLimiter(1);
    const held = limiter.tryAcquire()!;
    const order: string[] = [];
    const owners = { a: {}, b: {}, c: {} };
    const waits: Array<Promise<void>> = [];
    for (const [name, owner] of Object.entries(owners)) {
      for (let index = 1; index <= 2; index++) waits.push(limiter.acquire(owner).then((release) => { order.push(`${name}${index}`); release(); }));
    }
    held();
    await Promise.all(waits);
    expect(order).toEqual(["a1", "b1", "c1", "a2", "b2", "c2"]);
  });

  it("lets a waiter that is stopped leave the queue, and hands its turn to the next", async () => {
    const limiter = new FairLimiter(1);
    const held = limiter.tryAcquire()!;
    const stop = new AbortController();
    const stopped = limiter.acquire({}, stop.signal);
    const other = limiter.acquire({});
    expect(limiter.load.waiting).toBe(2);
    stop.abort(new Error("stopped"));
    await expect(stopped).rejects.toThrow("stopped");
    expect(limiter.load.waiting).toBe(1);
    held();
    const release = await other;
    expect(limiter.load).toMatchObject({ active: 1, waiting: 0 });
    release();
    expect(limiter.load).toMatchObject({ active: 0, waiting: 0 });
    // A signal stopped before the call waits for nothing.
    await expect(limiter.acquire({}, AbortSignal.abort(new Error("before")))).rejects.toThrow("before");
  });

  it("counts the time requests waited, by its clock", async () => {
    let now = 1_000;
    const limiter = new FairLimiter(1, () => now);
    const held = limiter.tryAcquire()!;
    const waiting = limiter.acquire({});
    now = 1_250;
    held();
    (await waiting)();
    expect(limiter.load.waitedMs).toBe(250);
  });

  it("has no limit when given none, and one turn for a number that is not one", async () => {
    const open = new FairLimiter(Number.POSITIVE_INFINITY);
    const releases = Array.from({ length: 100 }, () => open.tryAcquire());
    expect(releases.every((release) => typeof release === "function")).toBe(true);
    expect(open.load.active).toBe(100);
    for (const max of [Number.NaN, 0, -3]) {
      const one = new FairLimiter(max);
      expect(one.tryAcquire()).toBeTypeOf("function");
      expect(one.tryAcquire(), String(max)).toBeUndefined();
    }
    await tick();
  });
});
