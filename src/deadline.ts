// The soft deadline of a question (`limits.answerWithinMs`, E23, 0.99.17): the time it is counted
// by, its cut-off, and the error a part read meets when no time is left. Internal.

/** What time is read from, and what waits on it: `Date.now` and timers, or a test's own clock. */
export type Clock = {
  now(): number;
  /** Runs `run` after `ms` milliseconds; the function returned cancels it. */
  after(ms: number, run: () => void): () => void;
};

/** The system's clock. Its timers do not keep the process alive. */
export const SYSTEM_CLOCK: Clock = {
  now: () => Date.now(),
  after(ms, run) {
    const timer = setTimeout(run, Math.max(0, ms));
    (timer as { unref?: () => void }).unref?.();
    return () => clearTimeout(timer);
  },
};

/**
 * The key of the clock option on `AskOptions`, for tests (E23: an injected clock). Not exported
 * from an entry point; evals never set it.
 */
export const CLOCK = Symbol.for("llm-large-files.clock");

/** The clock of the options, or the system's. */
export function clockOf(options: object | null | undefined): Clock {
  const clock = options ? (options as { [CLOCK]?: unknown })[CLOCK] : undefined;
  return clock !== null && typeof clock === "object" && typeof (clock as Clock).now === "function" && typeof (clock as Clock).after === "function" ? (clock as Clock) : SYSTEM_CLOCK;
}

/**
 * The time kept for the answer before the deadline: a quarter of it, at least 5 seconds, and never
 * more than half of it (so a short deadline still leaves time for tools: 2 s of 4 s).
 */
export function reserveOf(answerWithinMs: number): number {
  return Math.min(Math.max(5_000, answerWithinMs * 0.25), answerWithinMs * 0.5);
}

/** A question's deadline: past `cutoff`, no new tool turn, whole-file read, part or merge starts. */
export type Deadline = {
  /** When the question must be answered, by `now`. */
  readonly end: number;
  /** `end` less the reserve: the cut-off. */
  readonly cutoff: number;
  readonly now: () => number;
  /** True from the cut-off on. */
  passed(): boolean;
  /** Aborts at the cut-off, for a wait that gives up then (a part waiting for a turn). Made when first read. */
  readonly signal: AbortSignal;
};

/** The longest wait a timer takes: past it, `setTimeout` fires after 1 ms. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/** The deadlines of the questions under way, by question, so that a question planned again keeps its own. */
const started = new WeakMap<object, Deadline>();

/**
 * The deadline of a question, counted from its first call here (`question` is the same object for
 * every try of it). Undefined without `answerWithinMs`, or for `Infinity`.
 */
export function deadlineOf(question: object, answerWithinMs: number | undefined, clock: Clock): Deadline | undefined {
  if (answerWithinMs === undefined || !(answerWithinMs < Number.POSITIVE_INFINITY)) return undefined;
  const known = started.get(question);
  if (known) return known;
  const within = Math.max(0, answerWithinMs);
  const end = clock.now() + within;
  const cutoff = end - reserveOf(within);
  let signal: AbortSignal | undefined;
  const deadline: Deadline = {
    end,
    cutoff,
    now: () => clock.now(),
    passed: () => clock.now() >= cutoff,
    get signal() {
      if (!signal) {
        const controller = new AbortController();
        signal = controller.signal;
        // A timer of more than 2^31-1 ms fires at once (Node, browsers): a far cut-off is waited
        // for in steps of at most that, each looking at the time again.
        const arm = () => {
          const left = cutoff - clock.now();
          if (left <= 0) controller.abort(new TimeUpError());
          else clock.after(Math.min(left, LONGEST_TIMER_MS), arm);
        };
        arm();
      }
      return signal;
    },
  };
  started.set(question, deadline);
  return deadline;
}

/**
 * A part read, or a merge, that was not made because no time was left: it did not start, gave up
 * waiting for a turn, or a retry's wait would have passed the cut-off. Not a failure: the part is
 * "not read: no time left". `cause` is the error of the attempt before such a wait.
 */
export class TimeUpError extends Error {
  constructor(cause?: unknown) {
    super("not read: no time left", cause === undefined ? undefined : { cause });
    this.name = "TimeUpError";
  }
}

export const isTimeUp = (error: unknown): error is TimeUpError => error instanceof TimeUpError;

/** The key of a question's deadline on the options of its tool set (`ToolOptions`). Internal. */
export const DEADLINE = Symbol.for("llm-large-files.deadline");

/** The options that hand a tool set the deadline, when there is one: none without it. */
export function deadlineOption(deadline: Deadline | undefined): object {
  return deadline ? { [DEADLINE]: deadline } : {};
}

/** The deadline a tool set was handed, when it was. */
export function deadlineIn(options: object): Deadline | undefined {
  const deadline = (options as { [DEADLINE]?: unknown })[DEADLINE];
  return deadline !== null && typeof deadline === "object" && typeof (deadline as Deadline).passed === "function" ? (deadline as Deadline) : undefined;
}
