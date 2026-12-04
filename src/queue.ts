/**
 * A first-in, first-out queue with one slot (#14): at most one job runs at a time. A job whose key is already queued or
 * running isn't added again, so a repeated doorbell can't start the same step twice.
 */

export interface Job {
  /** Names the step: the same ticket, command and head give the same key. */
  key: string;
  run(): Promise<void>;
}

export interface Queue {
  /** False when a job with this key is already queued or running, or the queue is closed. */
  add(job: Job): boolean;
  /** Drops queued jobs that haven't started and refuses new ones. The running job is left to finish. */
  close(): void;
  /** Resolves when nothing is queued or running. */
  idle(): Promise<void>;
  readonly size: number;
}

export function createQueue(onError: (error: unknown, job: Job) => void = () => undefined): Queue {
  const waiting: Job[] = [];
  const keys = new Set<string>();
  let running = false;
  let closed = false;
  let waiters: (() => void)[] = [];

  const settle = (): void => {
    if (running || waiting.length > 0) return;
    const done = waiters;
    waiters = [];
    for (const resolve of done) resolve();
  };

  const pump = async (): Promise<void> => {
    if (running) return;
    running = true;
    for (let job = waiting.shift(); job !== undefined; job = waiting.shift()) {
      try {
        await job.run();
      } catch (err) {
        try {
          onError(err, job);
        } catch {
          // The error handler must not stop the queue.
        }
      } finally {
        keys.delete(job.key);
      }
    }
    running = false;
    settle();
  };

  return {
    add(job) {
      if (closed || keys.has(job.key)) return false;
      keys.add(job.key);
      waiting.push(job);
      void pump();
      return true;
    },
    close() {
      closed = true;
      for (const job of waiting.splice(0)) keys.delete(job.key);
      settle();
    },
    idle: () => new Promise<void>((resolve) => {
      waiters.push(resolve);
      settle();
    }),
    get size() {
      return waiting.length + (running ? 1 : 0);
    },
  };
}
