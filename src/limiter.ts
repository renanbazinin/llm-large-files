/**
 * Lets at most `max` tasks hold a slot at once; the others wait their turn, in order. Used for
 * scans of whole documents and for ingests: on one thread more of them at once do not finish
 * sooner, they only hold more memory.
 */
export class Limiter {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  private readonly max: number;

  /** `max` is at least 1: with NaN or 0 no slot was ever free, and every task waited forever. */
  constructor(max: number) {
    this.max = Number.isNaN(max) ? 1 : Math.max(1, Math.trunc(max));
  }

  /** Waits for a slot. Call the returned function once to give it back. */
  async acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.active < this.max) {
      this.active++;
      return this.releaser();
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const at = this.waiting.indexOf(start);
        if (at !== -1) this.waiting.splice(at, 1);
        reject(signal!.reason);
      };
      const start = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      this.waiting.push(start);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    // The slot was handed over by the task that gave it back: `active` already counts it.
    return this.releaser();
  }

  /** Tasks holding a slot, and tasks waiting for one. */
  get load(): { active: number; waiting: number } {
    return { active: this.active, waiting: this.waiting.length };
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    };
  }
}

/**
 * Lets at most `max` model requests hold a turn at once over every question of a library
 * (`maxConcurrentModelRequests`, E18). Each owner (a question) has its own queue, and a turn given
 * back goes to the owners in turn (E19, round-robin, as Kubernetes API Priority and Fairness serves
 * its flows): a light question does not wait behind every part of a heavy one. `max` may be
 * `Infinity`; NaN or less than 1 is one turn. New in 0.99.17.
 */
export class FairLimiter {
  private active = 0;
  private waiting = 0;
  private waited = 0;
  /** The waiters of each owner, in order. */
  private readonly queues = new Map<object, Array<() => void>>();
  /** The owners with a waiter, in the order they are served. */
  private readonly turn: object[] = [];

  private readonly max: number;

  constructor(max: number, private readonly now: () => number = Date.now) {
    this.max = Number.isNaN(max) || max < 1 ? 1 : max === Number.POSITIVE_INFINITY ? max : Math.trunc(max);
  }

  /** A turn at once, when one is free and no one waits: no promise, so a free turn adds no wait at all. */
  tryAcquire(): (() => void) | undefined {
    if (this.active >= this.max || this.waiting > 0) return undefined;
    this.active++;
    return this.releaser();
  }

  /** Waits for a turn for `owner`. Call the returned function once to give it back. */
  async acquire(owner: object, signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    const free = this.tryAcquire();
    if (free) return free;
    const since = this.now();
    await new Promise<void>((resolve, reject) => {
      const start = () => {
        signal?.removeEventListener("abort", onAbort);
        this.waited += Math.max(0, this.now() - since);
        resolve();
      };
      const onAbort = () => {
        const queue = this.queues.get(owner);
        const at = queue ? queue.indexOf(start) : -1;
        if (queue && at !== -1) {
          queue.splice(at, 1);
          this.waiting--;
          if (queue.length === 0) {
            this.queues.delete(owner);
            const place = this.turn.indexOf(owner);
            if (place !== -1) this.turn.splice(place, 1);
          }
        }
        reject(signal!.reason);
      };
      let queue = this.queues.get(owner);
      if (!queue) {
        queue = [];
        this.queues.set(owner, queue);
        this.turn.push(owner);
      }
      queue.push(start);
      this.waiting++;
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    // The turn was handed over by the request that gave it back: `active` already counts it.
    return this.releaser();
  }

  /** Requests holding a turn, requests waiting for one, and the milliseconds requests waited in all. */
  get load(): { active: number; waiting: number; waitedMs: number } {
    return { active: this.active, waiting: this.waiting, waitedMs: this.waited };
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const owner = this.turn.shift();
      if (owner === undefined) {
        this.active--;
        return;
      }
      const queue = this.queues.get(owner)!;
      const next = queue.shift()!;
      this.waiting--;
      // An owner with more waiting goes to the back of the line.
      if (queue.length > 0) this.turn.push(owner);
      else this.queues.delete(owner);
      next();
    };
  }
}

/**
 * What `askWithFiles` calls on a library that `createLargeFiles` made with `maxConcurrentModelRequests`
 * (since 0.99.17): a turn for one model request of `owner` (a question), at once when one is free.
 * A registered symbol, as `TOUCH_ON_USE` is, so a `LargeFiles` of your own still compiles; it is not
 * part of the public types.
 */
export const MODEL_SLOT = Symbol.for("llm-large-files.modelSlot");
export type ModelSlot = (owner: object, signal?: AbortSignal) => (() => void) | Promise<() => void>;

/** The library's turns for model requests, when it has them. */
export function modelSlotOf(files: object): ModelSlot | undefined {
  const slot = (files as { [MODEL_SLOT]?: unknown })[MODEL_SLOT];
  return typeof slot === "function" ? (slot as ModelSlot) : undefined;
}

/**
 * Runs one attempt of a model request in a turn of `slot` (E20: taken for the attempt, given back
 * when it ends, so a wait between attempts holds none). Without a slot, `run` as it is. `giveUp`
 * ends the wait for a turn (a part read at the question's cut-off), with its reason.
 */
export function inTurn<T>(slot: ModelSlot | undefined, owner: object, signal: AbortSignal | undefined, run: () => Promise<T>, giveUp?: AbortSignal): Promise<T> {
  if (!slot) return run();
  const held = (release: () => void): Promise<T> => {
    let pending: Promise<T>;
    try {
      pending = run();
    } catch (error) {
      release();
      throw error;
    }
    return pending.finally(release);
  };
  const waitSignal = giveUp ? (signal ? AbortSignal.any([signal, giveUp]) : giveUp) : signal;
  const turn = slot(owner, waitSignal);
  return typeof turn === "function" ? held(turn) : turn.then(held);
}

/**
 * Marks the part reader `askWithFiles` hands its whole-file reads when the library limits its model
 * requests: each attempt waits for a turn first. A read then tells of a request (`onRequest`) only
 * once its first attempt has one (`TURN_TAKEN`), so a part that gives up waiting was never a
 * request. Internal: neither symbol reaches a part reader of your own.
 */
export const WAITS_FOR_TURN = Symbol("llm-large-files.waitsForTurn");
/** On the request to such a part reader: called by each attempt once it has its turn, before it is sent. */
export const TURN_TAKEN = Symbol("llm-large-files.turnTaken");
/** Whether a part reader waits for a turn of the library's model requests (`WAITS_FOR_TURN`). */
export const waitsForTurn = (generate: object): boolean => (generate as { [WAITS_FOR_TURN]?: unknown })[WAITS_FOR_TURN] === true;

/** A number of things to do at once, as an option gives it: left out, or a number of 1 or more (`Infinity` too). */
export function checkConcurrency(name: string, value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== "number") throw new TypeError(`${name} must be a number, and is ${typeof value === "string" ? JSON.stringify(value) : typeof value}.`);
  if (!(value >= 1)) throw new RangeError(`${name} must be a number of 1 or more, and is ${value}.`);
}
