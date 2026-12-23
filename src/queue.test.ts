import { describe, expect, it } from "vitest";
import { createQueue, type Job, type Lane } from "./queue.js";

function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** A job of its own ticket in one write lane, unless `over` says otherwise. */
const job = (key: string, run: () => Promise<unknown> = async () => undefined, over: Partial<Job> = {}): Job => ({
  key,
  ticket: key,
  lane: { write: "acme/widgets" },
  run: async () => void (await run()),
  ...over,
});

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A queue whose jobs stay running until the test ends them, with the order they started in. */
function harness(readSlots?: number) {
  const queue = createQueue(undefined, readSlots);
  const started: string[] = [];
  const gates = new Map<string, () => void>();
  const add = (key: string, lane: Lane, over: Partial<Job> = {}, front = false): boolean => {
    const wait = gate();
    gates.set(key, wait.open);
    return queue.add(job(key, () => (started.push(key), wait.promise), { lane, ...over }), { front });
  };
  const end = async (key: string): Promise<void> => {
    gates.get(key)?.();
    await settle();
  };
  return { queue, started, add, end };
}

const READ: Lane = "read";
const A: Lane = { write: "acme/widgets" };
const B: Lane = { write: "acme/gadgets" };
const C: Lane = { write: "acme/gizmos" };

describe("queue", () => {
  it("says a job has left only once its key may be added again", async () => {
    const { queue, add, end } = harness();
    await queue.left("a");
    add("a", A);
    let again: boolean | undefined;
    void queue.left("a").then(() => (again = add("a", A)));
    await settle();
    expect(again).toBeUndefined();
    await end("a");
    expect(again).toBe(true);
    await end("a");
  });

  it("runs jobs of one write lane first in, first out, one at a time", async () => {
    const queue = createQueue();
    const trace: string[] = [];
    let running = 0;
    let peak = 0;
    const traced = (key: string, wait?: Promise<void>): Job =>
      job(key, async () => {
        running++;
        peak = Math.max(peak, running);
        trace.push(`start ${key}`);
        await wait;
        trace.push(`end ${key}`);
        running--;
      });
    const first = gate();
    queue.add(traced("a", first.promise));
    queue.add(traced("b"));
    queue.add(traced("c"));
    await Promise.resolve();
    expect(trace).toEqual(["start a"]);
    first.open();
    await queue.idle();
    expect(trace).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
    expect(peak).toBe(1);
  });

  it("doesn't add a job whose key is queued or running, and does once it has finished", async () => {
    const queue = createQueue();
    const wait = gate();
    expect(queue.add(job("same", () => wait.promise))).toBe(true);
    expect(queue.add(job("same", () => wait.promise))).toBe(false);
    wait.open();
    await queue.idle();
    expect(queue.add(job("same"))).toBe(true);
    await queue.idle();
  });

  it("keeps going after a job throws, and reports it", async () => {
    const errors: unknown[] = [];
    const queue = createQueue((err) => void errors.push(err));
    const ran: string[] = [];
    queue.add(job("bad", async () => Promise.reject(new Error("boom"))));
    queue.add(job("good", async () => ran.push("good")));
    await queue.idle();
    expect(ran).toEqual(["good"]);
    expect(errors).toHaveLength(1);
  });

  it("close drops queued jobs, lets the running ones finish and refuses new ones", async () => {
    const { queue, started, add, end } = harness();
    add("a", A);
    add("r", READ);
    add("b", A);
    queue.close();
    expect(add("c", B)).toBe(false);
    let idle = false;
    void queue.idle().then(() => (idle = true));
    await end("a");
    expect(idle).toBe(false);
    await end("r");
    expect(idle).toBe(true);
    expect(started).toEqual(["a", "r"]);
  });

  it("idle resolves at once when nothing is queued", async () => {
    await createQueue().idle();
  });

  describe("lanes (#174)", () => {
    it("runs two read jobs at once by default, beside a write job", async () => {
      const { queue, started, add, end } = harness();
      add("w", A);
      add("r1", READ);
      add("r2", READ);
      add("r3", READ);
      expect(started).toEqual(["w", "r1", "r2"]);
      expect(queue.size).toBe(4);
      await end("r1");
      expect(started).toEqual(["w", "r1", "r2", "r3"]);
    });

    it("runs as many read jobs as it has slots", async () => {
      const { started, add } = harness(1);
      add("r1", READ);
      add("r2", READ);
      add("w", A);
      expect(started).toEqual(["r1", "w"]);
    });

    it("gives each repo one write slot", async () => {
      const { started, add, end } = harness();
      add("a1", A);
      add("a2", A);
      add("b1", B);
      expect(started).toEqual(["a1", "b1"]);
      await end("a1");
      expect(started).toEqual(["a1", "b1", "a2"]);
    });

    it("never runs two jobs of one ticket at once, whatever the lane, and keeps their order", async () => {
      const { started, add, end } = harness();
      add("build", A, { ticket: "t" });
      add("review", READ, { ticket: "t" });
      add("plan", READ, { ticket: "t" });
      add("other", READ);
      expect(started).toEqual(["build", "other"]);
      await end("build");
      expect(started).toEqual(["build", "other", "review"]);
      await end("review");
      expect(started).toEqual(["build", "other", "review", "plan"]);
    });

    it("keeps a later job of a ticket behind an earlier one that waits for its lane", async () => {
      const { started, add, end } = harness();
      add("a", A);
      add("fix", A, { ticket: "t" });
      add("review", READ, { ticket: "t" });
      expect(started).toEqual(["a"]);
      await end("a");
      expect(started).toEqual(["a", "fix"]);
      await end("fix");
      expect(started).toEqual(["a", "fix", "review"]);
    });

    it("pauses pausable jobs in every lane", async () => {
      const { queue, started, add } = harness();
      queue.pause();
      add("r", READ, { pausable: true });
      add("a", A, { pausable: true });
      add("b", B, { pausable: true });
      expect(started).toEqual([]);
      queue.resume();
      expect(started).toEqual(["r", "a", "b"]);
    });

    it("lets a job that isn't pausable pass an earlier job of its ticket that only the pause holds", async () => {
      const { queue, started, add } = harness();
      queue.pause();
      add("fix", A, { ticket: "t", pausable: true });
      add("preview", A, { ticket: "t" });
      expect(started).toEqual(["preview"]);
    });

    it("runs an `alone` job only with every write lane empty, and reads carry on", async () => {
      const { started, add, end } = harness();
      add("b", B);
      add("alone", A, { alone: true });
      add("r", READ);
      expect(started).toEqual(["b", "r"]);
      await end("b");
      expect(started).toEqual(["b", "r", "alone"]);
      add("c", C);
      add("r2", READ);
      await end("r");
      expect(started).toEqual(["b", "r", "alone", "r2"]);
      await end("alone");
      expect(started).toEqual(["b", "r", "alone", "r2", "c"]);
    });

    it("doesn't starve an `alone` job: no later write job starts while it waits for the lanes", async () => {
      const { started, add, end } = harness();
      add("b", B);
      add("alone", A, { alone: true });
      add("c", C);
      expect(started).toEqual(["b"]);
      await end("b");
      expect(started).toEqual(["b", "alone"]);
      await end("alone");
      expect(started).toEqual(["b", "alone", "c"]);
    });

    it("doesn't hold up write jobs for an `alone` job that only its own ticket holds", async () => {
      const { started, add } = harness();
      add("review", READ, { ticket: "t" });
      add("alone", A, { ticket: "t", alone: true });
      add("c", C);
      expect(started).toEqual(["review", "c"]);
    });

    it("puts a `front` write job ahead of a waiting `alone` job", async () => {
      const { started, add, end } = harness();
      add("b", B);
      add("alone", A, { alone: true });
      add("first", C, {}, true);
      expect(started).toEqual(["b", "first"]);
      await end("b");
      await end("first");
      expect(started).toEqual(["b", "first", "alone"]);
    });
  });

  describe("pause (#109)", () => {
    it("starts no pausable job until resume, then runs them in order", async () => {
      const queue = createQueue();
      const ran: string[] = [];
      queue.pause();
      expect(queue.paused).toBe(true);
      queue.add(job("a", async () => ran.push("a"), { pausable: true }));
      queue.add(job("b", async () => ran.push("b"), { pausable: true }));
      await Promise.resolve();
      await Promise.resolve();
      expect(ran).toEqual([]);
      expect(queue.size).toBe(2);
      queue.resume();
      expect(queue.paused).toBe(false);
      await queue.idle();
      expect(ran).toEqual(["a", "b"]);
    });

    it("still runs a job that isn't pausable, behind pausable ones", async () => {
      const queue = createQueue();
      const ran: string[] = [];
      queue.pause();
      queue.add(job("a", async () => ran.push("a"), { pausable: true }));
      queue.add(job("preview", async () => ran.push("preview")));
      await settle();
      expect(ran).toEqual(["preview"]);
      queue.resume();
      await queue.idle();
      expect(ran).toEqual(["preview", "a"]);
    });

    it("doesn't interrupt the running job, and the next pausable job waits", async () => {
      const queue = createQueue();
      const wait = gate();
      const ran: string[] = [];
      queue.add(job("a", async () => (await wait.promise, ran.push("a")), { pausable: true }));
      queue.add(job("b", async () => ran.push("b"), { pausable: true }));
      await Promise.resolve();
      queue.pause();
      wait.open();
      await settle();
      expect(ran).toEqual(["a"]);
      queue.resume();
      await queue.idle();
      expect(ran).toEqual(["a", "b"]);
    });

    it("puts a job first with `front`", async () => {
      const queue = createQueue();
      const ran: string[] = [];
      queue.pause();
      queue.add(job("a", async () => ran.push("a"), { pausable: true }));
      queue.add(job("b", async () => ran.push("b"), { pausable: true }), { front: true });
      queue.resume();
      await queue.idle();
      expect(ran).toEqual(["b", "a"]);
    });

    it("close drops paused jobs and lets idle resolve", async () => {
      const queue = createQueue();
      const ran: string[] = [];
      queue.pause();
      queue.add(job("a", async () => ran.push("a"), { pausable: true }));
      queue.close();
      await queue.idle();
      expect(ran).toEqual([]);
      expect(queue.size).toBe(0);
    });
  });

  it("reports its size", async () => {
    const queue = createQueue();
    const wait = gate();
    queue.add(job("a", () => wait.promise));
    queue.add(job("b"));
    expect(queue.size).toBe(2);
    wait.open();
    await queue.idle();
    expect(queue.size).toBe(0);
  });
});
