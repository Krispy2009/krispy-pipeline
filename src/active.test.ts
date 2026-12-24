import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activePath, ActiveStoreError, checkClaim, createActiveStore, requeue } from "./active.js";
import type { Claim } from "./state.js";

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "krispy-active-"));
  file = join(dir, "nested", "active.json");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const SHA = "a".repeat(40);
const claim = (over: Partial<Claim> = {}): Claim => ({
  runId: "run-1",
  key: "acme/widgets:7:pickup::",
  repo: "acme/widgets",
  issue: 7,
  command: "pickup",
  state: "queued",
  attempt: 1,
  machine: "box",
  queuedAt: "2026-12-13T10:00:00.000Z",
  ...over,
});
describe("approvedBy (#177)", () => {
  it("keeps a label approval through a requeue, and refuses any other value", () => {
    const built = checkClaim(claim({ command: "build", approvedBy: "label" }));
    expect(requeue(built, { runId: "run-2" }).approvedBy).toBe("label");
    expect(requeue(built, { runId: "run-2", approvedBy: undefined })).not.toHaveProperty("approvedBy");
    expect(() => checkClaim(claim({ approvedBy: "person" as unknown as "label" }))).toThrow(ActiveStoreError);
  });
});

/** A claim with every field a claim can hold. */
const full = (): Claim =>
  claim({
    runId: "6f1c2d9e-5a77-4b0e-9d1b-0a1f2c3d4e5f",
    command: "build",
    state: "running",
    attempt: 2,
    resumed: true,
    startedAt: "2026-12-13T10:01:00.000Z",
    triggerCommentId: 5002,
    triggerReactionId: 4001,
    retryCommentId: 6100,
    answerCommentIds: [6050, 6100],
    seenCommentId: 5001,
    planId: "p7-202612041906",
    pr: 30,
    headSha: SHA,
    process: { pgid: 4242, identity: "linux:boot:12345" },
  });

describe("the active store", () => {
  it("is empty when there is no file yet", async () => {
    await expect(createActiveStore(file).list()).resolves.toEqual([]);
  });

  it("round-trips a claim with every field, creating the directory", async () => {
    await createActiveStore(file).claim(full());
    expect(await createActiveStore(file).list()).toEqual([full()]);
  });

  it("round-trips a sync claim with the base branch's tip it was decided for (#66)", async () => {
    const sync = claim({ key: `acme/widgets:7:sync:${SHA}::${"c".repeat(40)}`, command: "sync", pr: 30, headSha: SHA, baseSha: "c".repeat(40) });
    await createActiveStore(file).claim(sync);
    expect(await createActiveStore(file).list()).toEqual([sync]);
  });

  it("round-trips a pickup the sweep started for closed blockers (#107), and refuses any other value", async () => {
    const unblocked = claim({ unblocked: true });
    await createActiveStore(file).claim(unblocked);
    expect(await createActiveStore(file).list()).toEqual([unblocked]);
    await expect(createActiveStore(file).claim(claim({ runId: "run-2", key: "k2", unblocked: false as unknown as true }))).rejects.toBeInstanceOf(
      ActiveStoreError,
    );
  });

  it("round-trips a fix for failing checks (#112), and refuses any other value", async () => {
    const checks = claim({ command: "fix", pr: 30, headSha: SHA, key: `acme/widgets:7:fix:${SHA}::checks`, reason: "checks" });
    await createActiveStore(file).claim(checks);
    expect(await createActiveStore(file).list()).toEqual([checks]);
    await expect(
      createActiveStore(file).claim(claim({ runId: "run-2", key: "k2", command: "fix", reason: "threads" as unknown as "checks" })),
    ).rejects.toBeInstanceOf(ActiveStoreError);
  });

  it("round-trips the mark of a second try (#110), and refuses any other value", async () => {
    const second = claim({ autoRetry: true });
    await createActiveStore(file).claim(second);
    expect(await createActiveStore(file).list()).toEqual([second]);
    await expect(createActiveStore(file).claim(claim({ runId: "run-2", key: "k2", autoRetry: false as unknown as true }))).rejects.toBeInstanceOf(
      ActiveStoreError,
    );
  });

  it("keeps claims in the order they were made, even when the calls overlap", async () => {
    const store = createActiveStore(file);
    const results = await Promise.all([1, 2, 3, 4, 5].map((n) => store.claim(claim({ runId: `run-${n}`, key: `key-${n}`, issue: n }))));
    expect(results).toEqual([true, true, true, true, true]);
    expect((await store.list()).map((held) => held.issue)).toEqual([1, 2, 3, 4, 5]);
  });

  it("says no, and writes nothing, for a step that is already claimed", async () => {
    const store = createActiveStore(file);
    expect(await store.claim(claim())).toBe(true);
    const before = await readFile(file, "utf8");
    expect(await store.claim(claim({ runId: "run-2" }))).toBe(false);
    expect(await store.claim(claim({ key: "another" }))).toBe(false);
    expect(await readFile(file, "utf8")).toBe(before);
    expect(await store.list()).toHaveLength(1);
  });

  it("replaces a claim in the same place in the order, under a new run ID if it has one", async () => {
    const store = createActiveStore(file);
    await store.claim(claim({ runId: "run-1", key: "k1", issue: 1 }));
    await store.claim(claim({ runId: "run-2", key: "k2", issue: 2 }));
    await store.claim(claim({ runId: "run-3", key: "k3", issue: 3 }));
    await store.replace("run-2", claim({ runId: "run-9", key: "k2", issue: 2, state: "running", startedAt: "2026-12-13T10:05:00.000Z" }));
    expect((await store.list()).map((held) => [held.runId, held.state])).toEqual([
      ["run-1", "queued"],
      ["run-9", "running"],
      ["run-3", "queued"],
    ]);
  });

  it("refuses to replace a claim that isn't there", async () => {
    await expect(createActiveStore(file).replace("nope", claim())).rejects.toBeInstanceOf(ActiveStoreError);
  });

  it("finishes a claim, and finishing one that is gone is not an error", async () => {
    const store = createActiveStore(file);
    await store.claim(claim({ runId: "run-1", key: "k1" }));
    await store.claim(claim({ runId: "run-2", key: "k2" }));
    await store.finish("run-1");
    await store.finish("run-1");
    await store.finish("never-there");
    expect((await store.list()).map((held) => held.runId)).toEqual(["run-2"]);
  });

  it("a step that was finished can be claimed again", async () => {
    const store = createActiveStore(file);
    await store.claim(claim());
    await store.finish("run-1");
    expect(await store.claim(claim({ runId: "run-2" }))).toBe(true);
  });

  it("writes through a temp file that is gone afterwards, readable only by the owner, in a private directory", async () => {
    await createActiveStore(file).claim(claim());
    expect(await readdir(join(dir, "nested"))).toEqual(["active.json"]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, "nested"))).mode & 0o777).toBe(0o700);
  });

  it("puts active.json in the state dir", () => {
    expect(activePath({ XDG_STATE_HOME: "/state" })).toBe("/state/krispy-pipeline/active.json");
  });

  describe("a file that can't be used is an error, never an empty store", () => {
    it("not JSON", async () => {
      await createActiveStore(file).claim(claim());
      await writeFile(file, "{ not json");
      const store = createActiveStore(file);
      await expect(store.list()).rejects.toThrow(/not valid JSON; fix or move the file/);
      await expect(store.claim(claim({ runId: "run-2", key: "k2" }))).rejects.toBeInstanceOf(ActiveStoreError);
      await expect(store.finish("run-1")).rejects.toBeInstanceOf(ActiveStoreError);
      expect(await readFile(file, "utf8")).toBe("{ not json");
    });

    it("the wrong shape", async () => {
      await createActiveStore(file).claim(claim());
      await writeFile(file, JSON.stringify({ version: 1, claims: [{ repo: "acme/widgets" }] }));
      await expect(createActiveStore(file).list()).rejects.toThrow(/don't match the expected shape/);
    });

    it("a claim with a bad value in a field it knows, even when its command is one it doesn't know", async () => {
      await createActiveStore(file).claim(claim());
      await writeFile(file, JSON.stringify({ version: 1, claims: [{ ...claim(), command: "audit", repo: "Acme/Widgets" }] }));
      await expect(createActiveStore(file).list()).rejects.toBeInstanceOf(ActiveStoreError);
      await expect(createActiveStore(file).listAll()).rejects.toBeInstanceOf(ActiveStoreError);
    });

    it("an entry that isn't a claim", async () => {
      await createActiveStore(file).claim(claim());
      await writeFile(file, JSON.stringify({ version: 1, claims: ["nope"] }));
      await expect(createActiveStore(file).list()).rejects.toBeInstanceOf(ActiveStoreError);
    });

    it("another version", async () => {
      await createActiveStore(file).claim(claim());
      await writeFile(file, JSON.stringify({ version: 2, claims: [] }));
      await expect(createActiveStore(file).list()).rejects.toBeInstanceOf(ActiveStoreError);
    });

    it("a path that can't be read as a file", async () => {
      await createActiveStore(file).claim(claim());
      await expect(createActiveStore(join(dir, "nested")).list()).rejects.toThrow(/could not read the active claims/);
    });

    it("the message names the file and never what was in it", async () => {
      await createActiveStore(file).claim(claim());
      await writeFile(file, '{"version":1,"claims":[{"repo":"SECRET-REPO"}]}');
      const error = await createActiveStore(file).list().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ActiveStoreError);
      expect((error as Error).message).toContain(file);
      expect((error as Error).message).not.toContain("SECRET");
    });
  });

  describe("refuses to write a claim that doesn't match the shape, and a later write still works", () => {
    it.each([
      ["a repo that isn't lowercase", { repo: "Acme/Widgets" }],
      ["an issue that isn't positive", { issue: 0 }],
      ["a command the runner can't carry out", { command: "merge" as unknown as Claim["command"] }],
      ["a state that isn't one", { state: "done" as unknown as Claim["state"] }],
      ["a head that isn't a SHA", { headSha: "main" }],
      ["a time that isn't a time", { queuedAt: "yesterday" }],
      ["an answer that isn't an ID", { answerCommentIds: [0] }],
      ["a process with no identity", { process: { pgid: 5, identity: "" } }],
      ["a process group of 0", { process: { pgid: 0, identity: "x" } }],
      ["an empty run ID", { runId: "" }],
    ])("%s", async (_name, over) => {
      const store = createActiveStore(file);
      await expect(store.claim(claim(over))).rejects.toBeInstanceOf(ActiveStoreError);
      expect(await store.claim(claim())).toBe(true);
      await expect(store.replace("run-1", claim(over))).rejects.toBeInstanceOf(ActiveStoreError);
      expect(await store.list()).toEqual([claim()]);
    });
  });

  describe("a store a newer launcher wrote (#116)", () => {
    const strange = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
      ...claim({ runId: "run-new", key: "acme/widgets:9:audit::", issue: 9 }),
      command: "audit",
      extra: { deep: [1] },
      ...over,
    });
    const put = async (claims: unknown[], top: Record<string, unknown> = {}): Promise<void> => {
      await createActiveStore(file).claim(claim());
      await writeFile(file, JSON.stringify({ version: 1, ...top, claims }));
    };
    const onDisk = async (): Promise<{ claims: unknown[] } & Record<string, unknown>> =>
      JSON.parse(await readFile(file, "utf8")) as { claims: unknown[] } & Record<string, unknown>;

    it("loads a claim with a key it doesn't know, without the key, and keeps the key through claim, replace and finish", async () => {
      const kept = { ...claim({ runId: "run-1" }), process: { pgid: 5, identity: "x", cgroup: "y" }, hint: "later" };
      await put([kept]);
      const store = createActiveStore(file);
      const [loaded] = await store.list();
      expect(loaded).not.toHaveProperty("hint");
      expect(loaded?.process).toEqual({ pgid: 5, identity: "x" });
      await store.claim(claim({ runId: "run-2", key: "k2" }));
      expect((await onDisk()).claims[0]).toEqual(kept);
      await store.finish("run-2");
      expect((await onDisk()).claims).toEqual([kept]);
      await store.replace("run-1", claim({ runId: "run-1", state: "running" }));
      expect((await onDisk()).claims[0]).toEqual(claim({ runId: "run-1", state: "running" }));
    });

    it("keeps a key it doesn't know at the top of the file", async () => {
      await put([claim()], { writtenBy: "next" });
      await createActiveStore(file).claim(claim({ runId: "run-2", key: "k2" }));
      expect(await onDisk()).toEqual(expect.objectContaining({ version: 1, writtenBy: "next" }));
    });

    it.each([
      ["command", { command: "audit" }],
      ["state", { state: "parked" }],
    ])("keeps a claim with a %s it doesn't know: out of list(), in listAll(), and untouched on disk", async (_name, over) => {
      const odd = strange(over);
      await put([claim(), odd]);
      const store = createActiveStore(file);
      expect((await store.list()).map((held) => held.runId)).toEqual(["run-1"]);
      const all = await store.listAll();
      expect(all.claims.map((held) => held.runId)).toEqual(["run-1"]);
      expect(all.unknown).toEqual([expect.objectContaining({ runId: "run-new", issue: 9, ...over })]);
      await store.claim(claim({ runId: "run-3", key: "k3" }));
      await store.replace("run-1", claim({ state: "running" }));
      await store.finish("run-3");
      const after = (await onDisk()).claims;
      expect(after).toHaveLength(2);
      expect(after[1]).toEqual(odd);
    });

    it("never removes or replaces a claim it doesn't know, even by its run ID", async () => {
      const odd = strange();
      await put([odd]);
      const store = createActiveStore(file);
      await store.finish("run-new");
      expect((await onDisk()).claims).toEqual([odd]);
      await expect(store.replace("run-new", claim({ runId: "run-new" }))).rejects.toBeInstanceOf(ActiveStoreError);
      expect((await onDisk()).claims).toEqual([odd]);
    });

    it("refuses a new claim for the step, or the run, an unknown claim holds", async () => {
      await put([strange()]);
      const store = createActiveStore(file);
      expect(await store.claim(claim({ runId: "other", key: "acme/widgets:9:audit::" }))).toBe(false);
      expect(await store.claim(claim({ runId: "run-new", key: "other" }))).toBe(false);
      expect((await onDisk()).claims).toHaveLength(1);
    });
  });
});

describe("checkClaim", () => {
  it("returns a claim the file could hold, and throws for one it couldn't", () => {
    expect(checkClaim(full())).toEqual(full());
    expect(() => checkClaim({ ...claim(), repo: "nope" })).toThrow(ActiveStoreError);
  });
});

describe("requeue", () => {
  it("keeps what the step was decided from, drops what belongs to the attempt that was cut off, and starts it waiting", () => {
    const next = requeue(full(), { runId: "run-new", attempt: 3 });
    expect(next).toEqual({ ...full(), runId: "run-new", attempt: 3, state: "queued", startedAt: undefined, process: undefined });
    expect(next).not.toHaveProperty("startedAt");
    expect(next).not.toHaveProperty("process");
    expect(checkClaim(next)).toEqual(next);
  });

  it("a change of `undefined` removes the field, and one with a value sets it", () => {
    const next = requeue(full(), { runId: "run-new", answerCommentIds: undefined, planId: "p7-202612050000" });
    expect(next).not.toHaveProperty("answerCommentIds");
    expect(next.planId).toBe("p7-202612050000");
    expect(next.triggerCommentId).toBe(5002);
  });

  it("doesn't change the claim it was given", () => {
    const before = full();
    requeue(before, { runId: "run-new" });
    expect(before).toEqual(full());
  });
});
