import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gate } from "../testing/launcher-fakes.js";
import { withCloneLock } from "./clone-lock.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "krispy-lock-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("withCloneLock (#174)", () => {
  /** Holds the lock on `path` until `open`, noting when the work starts. */
  const hold = (path: string, name: string, trace: string[]): { done: Promise<void>; open: () => void } => {
    const wait = gate();
    const done = withCloneLock(path, async () => {
      trace.push(`start ${name}`);
      await wait.promise;
      trace.push(`end ${name}`);
    });
    return { done, open: wait.open };
  };

  it("runs the work on one clone one at a time, in order", async () => {
    const trace: string[] = [];
    const first = hold(dir, "a", trace);
    const second = hold(dir, "b", trace);
    await settle();
    expect(trace).toEqual(["start a"]);
    second.open();
    first.open();
    await Promise.all([first.done, second.done]);
    expect(trace).toEqual(["start a", "end a", "start b", "end b"]);
  });

  it("lets two clones work together", async () => {
    const trace: string[] = [];
    const first = hold(dir, "a", trace);
    const second = hold(join(dir, "other"), "b", trace);
    await settle();
    expect(trace).toEqual(["start a", "start b"]);
    first.open();
    second.open();
    await Promise.all([first.done, second.done]);
  });

  it("releases the lock when the work fails", async () => {
    await expect(withCloneLock(dir, async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await expect(withCloneLock(dir, async () => "next")).resolves.toBe("next");
  });

  it("takes two spellings of one path for one clone", async () => {
    const link = `${dir}-link`;
    await symlink(dir, link);
    try {
      const trace: string[] = [];
      const first = hold(dir, "a", trace);
      const second = hold(`${link}/`, "b", trace);
      await settle();
      expect(trace).toEqual(["start a"]);
      first.open();
      second.open();
      await Promise.all([first.done, second.done]);
    } finally {
      await rm(link, { force: true });
    }
  });
});
