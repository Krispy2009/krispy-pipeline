import { describe, expect, it } from "vitest";
import { createQueue, type Job } from "./queue.js";

function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe("queue", () => {
  it("runs jobs first in, first out, one at a time", async () => {
    const queue = createQueue();
    const trace: string[] = [];
    let running = 0;
    let peak = 0;
    const job = (key: string, wait?: Promise<void>): Job => ({
      key,
      run: async () => {
        running++;
        peak = Math.max(peak, running);
        trace.push(`start ${key}`);
        await wait;
        trace.push(`end ${key}`);
        running--;
      },
    });
    const first = gate();
    queue.add(job("a", first.promise));
    queue.add(job("b"));
    queue.add(job("c"));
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
    const job = (): Job => ({ key: "same", run: () => wait.promise });
    expect(queue.add(job())).toBe(true);
    expect(queue.add(job())).toBe(false);
    wait.open();
    await queue.idle();
    expect(queue.add({ key: "same", run: async () => undefined })).toBe(true);
    await queue.idle();
  });

  it("keeps going after a job throws, and reports it", async () => {
    const errors: unknown[] = [];
    const queue = createQueue((err) => void errors.push(err));
    const ran: string[] = [];
    queue.add({ key: "bad", run: async () => Promise.reject(new Error("boom")) });
    queue.add({ key: "good", run: async () => void ran.push("good") });
    await queue.idle();
    expect(ran).toEqual(["good"]);
    expect(errors).toHaveLength(1);
  });

  it("close drops queued jobs, lets the running one finish and refuses new ones", async () => {
    const queue = createQueue();
    const wait = gate();
    const ran: string[] = [];
    queue.add({ key: "a", run: async () => (await wait.promise, void ran.push("a")) });
    queue.add({ key: "b", run: async () => void ran.push("b") });
    queue.close();
    expect(queue.add({ key: "c", run: async () => void ran.push("c") })).toBe(false);
    wait.open();
    await queue.idle();
    expect(ran).toEqual(["a"]);
  });

  it("idle resolves at once when nothing is queued", async () => {
    await createQueue().idle();
  });

  describe("pause (#109)", () => {
    it("starts no pausable job until resume, then runs them in order", async () => {
      const queue = createQueue();
      const ran: string[] = [];
      queue.pause();
      expect(queue.paused).toBe(true);
      queue.add({ key: "a", pausable: true, run: async () => void ran.push("a") });
      queue.add({ key: "b", pausable: true, run: async () => void ran.push("b") });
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
      queue.add({ key: "a", pausable: true, run: async () => void ran.push("a") });
      queue.add({ key: "preview", run: async () => void ran.push("preview") });
      await Promise.resolve();
      await Promise.resolve();
      expect(ran).toEqual(["preview"]);
      queue.resume();
      await queue.idle();
      expect(ran).toEqual(["preview", "a"]);
    });

    it("doesn't interrupt the running job, and the next pausable job waits", async () => {
      const queue = createQueue();
      const wait = gate();
      const ran: string[] = [];
      queue.add({ key: "a", pausable: true, run: async () => (await wait.promise, void ran.push("a")) });
      queue.add({ key: "b", pausable: true, run: async () => void ran.push("b") });
      await Promise.resolve();
      queue.pause();
      wait.open();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(ran).toEqual(["a"]);
      queue.resume();
      await queue.idle();
      expect(ran).toEqual(["a", "b"]);
    });

    it("puts a job first with `front`", async () => {
      const queue = createQueue();
      const ran: string[] = [];
      queue.pause();
      queue.add({ key: "a", pausable: true, run: async () => void ran.push("a") });
      queue.add({ key: "b", pausable: true, run: async () => void ran.push("b") }, { front: true });
      queue.resume();
      await queue.idle();
      expect(ran).toEqual(["b", "a"]);
    });

    it("close drops paused jobs and lets idle resolve", async () => {
      const queue = createQueue();
      const ran: string[] = [];
      queue.pause();
      queue.add({ key: "a", pausable: true, run: async () => void ran.push("a") });
      queue.close();
      await queue.idle();
      expect(ran).toEqual([]);
      expect(queue.size).toBe(0);
    });
  });

  it("reports its size", async () => {
    const queue = createQueue();
    const wait = gate();
    queue.add({ key: "a", run: () => wait.promise });
    queue.add({ key: "b", run: async () => undefined });
    expect(queue.size).toBe(2);
    wait.open();
    await queue.idle();
    expect(queue.size).toBe(0);
  });
});
