/**
 * The launcher's job queue (#14, #174): one line of waiting jobs, started in lanes. A `read` job takes one of the shared
 * read slots; a `write` job takes its repo's one write slot. Two jobs of one ticket never run at once. A job marked `alone`
 * runs with no write job of any repo beside it. A job whose key is already queued or running isn't added again, so a
 * repeated doorbell can't start the same step twice.
 */

/** Where a job runs: a shared read slot, or the one write slot of a repo. */
export type Lane = "read" | { write: string };

export interface Job {
  /** Names the step: the same ticket, command and head give the same key. */
  key: string;
  /** `repo:issue`. Two jobs of one ticket never run at once, whatever their lanes. */
  ticket: string;
  lane: Lane;
  /** A write job that no write job of any repo may run beside (#174: a preview that can publish to a phone). */
  alone?: boolean;
  /** While the queue is paused (#109), a pausable job waits and any other job still runs. */
  pausable?: boolean;
  run(): Promise<void>;
}

export interface Queue {
  /** False when a job with this key is already queued or running, or the queue is closed. `front` puts it first in line. */
  add(job: Job, options?: { front?: boolean }): boolean;
  /** No pausable job starts until `resume()`. A running job is left to finish. Pausing twice is the same as once. */
  pause(): void;
  /** Lets pausable jobs start again. */
  resume(): void;
  readonly paused: boolean;
  /** Drops queued jobs that haven't started and refuses new ones. Running jobs are left to finish. */
  close(): void;
  /** Resolves when no job with this key is queued or running, so `add` no longer refuses it as a repeat. */
  left(key: string): Promise<void>;
  /** Resolves when nothing is queued or running. */
  idle(): Promise<void>;
  /** Jobs queued or running. */
  readonly size: number;
}

/** How many read jobs run at once unless the launcher's config says otherwise. */
export const DEFAULT_READ_SLOTS = 2;

export function createQueue(
  onError: (error: unknown, job: Job) => void = () => undefined,
  readSlots: number = DEFAULT_READ_SLOTS,
): Queue {
  const waiting: Job[] = [];
  const running = new Set<Job>();
  const keys = new Set<string>();
  let closed = false;
  let paused = false;
  let waiters: (() => void)[] = [];
  const leaving = new Map<string, (() => void)[]>();

  const drop = (key: string): void => {
    keys.delete(key);
    for (const resolve of leaving.get(key) ?? []) resolve();
    leaving.delete(key);
  };

  /**
   * The first waiting job that may start. The line is read in order: a job held back by anything but the pause keeps the
   * later jobs of its ticket behind it, and an `alone` job held only by busy write lanes keeps every later write job behind
   * it, so it can't be starved.
   */
  const takeNext = (): Job | undefined => {
    const busy = [...running];
    const reading = busy.filter((job) => job.lane === "read").length;
    const writing = new Set(busy.flatMap((job) => (job.lane === "read" ? [] : [job.lane.write])));
    const aloneRunning = busy.some((job) => job.alone === true);
    const tickets = new Set(busy.map((job) => job.ticket));
    let aloneWaiting = false;
    for (const [at, job] of waiting.entries()) {
      const held = job.pausable === true && paused;
      let free: boolean;
      if (tickets.has(job.ticket)) free = false;
      else if (job.lane === "read") free = reading < readSlots;
      else if (aloneWaiting || aloneRunning) free = false;
      else if (job.alone === true) {
        free = writing.size === 0;
        if (!free && !held) aloneWaiting = true;
      } else free = !writing.has(job.lane.write);
      if (free && !held) {
        waiting.splice(at, 1);
        return job;
      }
      if (!free || !held) tickets.add(job.ticket);
    }
    return undefined;
  };

  const settle = (): void => {
    if (running.size > 0 || waiting.length > 0) return;
    const done = waiters;
    waiters = [];
    for (const resolve of done) resolve();
  };

  const start = async (job: Job): Promise<void> => {
    running.add(job);
    try {
      await job.run();
    } catch (err) {
      try {
        onError(err, job);
      } catch {
        // The error handler must not stop the queue.
      }
    } finally {
      running.delete(job);
      drop(job.key);
      pump();
      settle();
    }
  };

  const pump = (): void => {
    for (let job = takeNext(); job !== undefined; job = takeNext()) void start(job);
  };

  return {
    add(job, options) {
      if (closed || keys.has(job.key)) return false;
      keys.add(job.key);
      if (options?.front === true) waiting.unshift(job);
      else waiting.push(job);
      pump();
      return true;
    },
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
      pump();
    },
    get paused() {
      return paused;
    },
    close() {
      closed = true;
      for (const job of waiting.splice(0)) drop(job.key);
      settle();
    },
    left(key) {
      if (!keys.has(key)) return Promise.resolve();
      return new Promise<void>((resolve) => leaving.set(key, [...(leaving.get(key) ?? []), resolve]));
    },
    idle: () => new Promise<void>((resolve) => {
      waiters.push(resolve);
      settle();
    }),
    get size() {
      return waiting.length + running.size;
    },
  };
}
