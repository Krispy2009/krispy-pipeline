import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLedger, LedgerError, ledgerPath } from "./ledger.js";
import type { RunRecord } from "./state.js";

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "krispy-ledger-"));
  file = join(dir, "nested", "runs.json");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const record = (over: Partial<RunRecord> = {}): RunRecord => ({
  repo: "acme/widgets",
  issue: 7,
  command: "pickup",
  outcome: "done",
  commentIds: [5001],
  sessionId: "sess-1",
  planId: "p7-202612041906",
  triggerCommentId: 4001,
  startedAt: "2026-12-04T10:00:00.000Z",
  finishedAt: "2026-12-04T10:01:00.000Z",
  ...over,
});

describe("a review's blocking counts (#190)", () => {
  const review = record({ command: "review", headSha: "a".repeat(40), blocking: { bug: 2, "missing-test": 0 } });
  const onDisk = async (entry: object): Promise<void> => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ version: 1, runs: [entry] }));
  };

  it("round-trips them", async () => {
    await createLedger(file).append(review);
    expect(await createLedger(file).load()).toEqual([review]);
  });

  it("still loads a record written without them", async () => {
    const before = record({ command: "review" });
    await onDisk(before);
    const loaded = await createLedger(file).load();
    expect(loaded).toEqual([before]);
    expect(loaded[0]).not.toHaveProperty("blocking");
  });

  it("leaves a kind it doesn't know in the file, and out of what it returns", async () => {
    await onDisk({ ...review, blocking: { bug: 1, style: 4 } });
    const ledger = createLedger(file);
    expect((await ledger.load())[0]?.blocking).toEqual({ bug: 1 });
    await ledger.append(record());
    expect(await readFile(file, "utf8")).toContain('"style":4');
  });

  it.each([-1, 1.5, "2"])("refuses a count of %j, on disk and when writing", async (bad) => {
    const entry = { ...review, blocking: { bug: bad } };
    await expect(createLedger(file).append(entry as unknown as RunRecord)).rejects.toThrow(LedgerError);
    await onDisk(entry);
    await expect(createLedger(file).load()).rejects.toThrow(LedgerError);
  });
});

describe("approvedBy (#177)", () => {
  it("keeps a label approval, and refuses any other value", async () => {
    const ledger = createLedger(file);
    await ledger.append(record({ command: "build", approvedBy: "label" }));
    expect((await ledger.load())[0]?.approvedBy).toBe("label");
    await expect(ledger.append(record({ approvedBy: "person" as unknown as "label" }))).rejects.toThrow(LedgerError);
  });
});

describe("ledger", () => {
  it("is empty when there is no file yet", async () => {
    await expect(createLedger(file).load()).resolves.toEqual([]);
  });

  it("round-trips a record with every field, creating the directory", async () => {
    const ledger = createLedger(file);
    await ledger.append(record());
    expect(await createLedger(file).load()).toEqual([record()]);
  });

  it("round-trips a sync record with the head and the base branch's tip it was tried for (#66)", async () => {
    const sync = record({ command: "sync", outcome: "cancelled", headSha: "a".repeat(40), baseSha: "c".repeat(40) });
    await createLedger(file).append(sync);
    expect(await createLedger(file).load()).toEqual([sync]);
  });

  it("keeps records in the order they were appended, even when appends overlap", async () => {
    const ledger = createLedger(file);
    await Promise.all([1, 2, 3, 4, 5].map((issue) => ledger.append(record({ issue }))));
    expect((await ledger.load()).map((r) => r.issue)).toEqual([1, 2, 3, 4, 5]);
  });

  it("a load started after an append sees it", async () => {
    const ledger = createLedger(file);
    void ledger.append(record());
    expect(await ledger.load()).toHaveLength(1);
  });

  it("writes through a temp file that is gone afterwards, readable only by the owner", async () => {
    await createLedger(file).append(record());
    expect(await readdir(join(dir, "nested"))).toEqual(["runs.json"]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("a corrupt file is an error, never an empty ledger", async () => {
    await createLedger(file).append(record());
    await writeFile(file, "{ not json");
    const ledger = createLedger(file);
    await expect(ledger.load()).rejects.toBeInstanceOf(LedgerError);
    await expect(ledger.append(record())).rejects.toBeInstanceOf(LedgerError);
    expect(await readFile(file, "utf8")).toBe("{ not json");
  });

  it("a file of the wrong shape is an error", async () => {
    await createLedger(file).append(record());
    await writeFile(file, JSON.stringify({ version: 1, runs: [{ repo: "acme/widgets" }] }));
    await expect(createLedger(file).load()).rejects.toBeInstanceOf(LedgerError);
  });

  it("refuses to write a record that doesn't match the shape, and a later append still works", async () => {
    const ledger = createLedger(file);
    await expect(ledger.append(record({ headSha: "not-a-sha" }))).rejects.toBeInstanceOf(LedgerError);
    await ledger.append(record());
    expect(await ledger.load()).toHaveLength(1);
  });

  it("round-trips a pickup's body hash and a merge with its merge commit", async () => {
    const ledger = createLedger(file);
    const pickup = record({ bodyHash: "0123456789ab" });
    const merge = record({ command: "merge", headSha: "a".repeat(40), mergeCommitSha: "e".repeat(40), commentIds: [] });
    await ledger.append(pickup);
    await ledger.append(merge);
    expect(await createLedger(file).load()).toEqual([pickup, merge]);
  });

  it("round-trips a hand-back about a failed run, and still loads one written without that field (#54)", async () => {
    const ledger = createLedger(file);
    const failure = record({
      command: "handback",
      commentIds: [7001],
      failedRunId: "run-finished:acme/widgets:7:build:2026-12-04T10:01:00.000Z",
    });
    const older = record({ command: "handback", commentIds: [7002] });
    await ledger.append(failure);
    await ledger.append(older);
    const loaded = await createLedger(file).load();
    expect(loaded).toEqual([failure, older]);
    expect(loaded[1]).not.toHaveProperty("failedRunId");
  });

  describe("a hand-back's kind (#122)", () => {
    const SHA = "a".repeat(40);
    const BASE = "c".repeat(40);
    const back = (handback: unknown, over: Partial<RunRecord> = {}): RunRecord =>
      record({ command: "handback", commentIds: [7001], handback, ...over } as Partial<RunRecord>);

    it("round-trips every kind with the PR, head and base it is about", async () => {
      const ledger = createLedger(file);
      const records = [
        back({ kind: "failed-run" }, { failedRunId: "run-1" }),
        back({ kind: "plan-rounds" }),
        back({ kind: "reviews-used", pr: 30, headSha: SHA }, { headSha: SHA, failedRunId: "reviews-used" }),
        back({ kind: "conflict-left", pr: 30, headSha: SHA, baseSha: BASE }, { failedRunId: `conflict-left:30:${SHA}:${BASE}` }),
      ];
      for (const one of records) await ledger.append(one);
      expect(await createLedger(file).load()).toEqual(records);
    });

    it("a record without it still loads, and has none", async () => {
      await createLedger(file).append(record({ command: "handback", commentIds: [7002] }));
      const [loaded] = await createLedger(file).load();
      expect(loaded).not.toHaveProperty("handback");
    });

    it("a kind from a newer launcher makes an unknown run, kept in the file, and not a refused ledger", async () => {
      await createLedger(file).append(back({ kind: "plan-rounds" }));
      const text = JSON.parse(await readFile(file, "utf8")) as { runs: Record<string, unknown>[] };
      text.runs.push({ ...record(), issue: 9, command: "handback", commentIds: [7003], handback: { kind: "from-the-future", pr: 30, extra: true } });
      await writeFile(file, JSON.stringify(text));
      const loaded = await createLedger(file).loadAll();
      expect(loaded.runs).toHaveLength(1);
      expect(loaded.unknown).toEqual([expect.objectContaining({ issue: 9, command: "handback" })]);
      await createLedger(file).append(back({ kind: "followup-new", pr: 30 }));
      const kept = JSON.parse(await readFile(file, "utf8")) as { runs: Record<string, unknown>[] };
      expect(kept.runs[1]?.handback).toEqual({ kind: "from-the-future", pr: 30, extra: true });
    });

    it.each([
      ["a head that isn't a SHA", { kind: "no-verdict", pr: 30, headSha: "nope" }],
      ["a PR that isn't a number", { kind: "no-verdict", pr: "30" }],
      ["a kind that is empty", { kind: "" }],
      ["no kind", { pr: 30 }],
    ])("%s refuses the ledger, as any bad value in a known field does", async (_name, handback) => {
      await createLedger(file).append(record());
      const text = JSON.parse(await readFile(file, "utf8")) as { runs: Record<string, unknown>[] };
      text.runs.push({ ...record(), command: "handback", handback });
      await writeFile(file, JSON.stringify(text));
      await expect(createLedger(file).load()).rejects.toBeInstanceOf(LedgerError);
    });

    it("refuses to write a hand-back of a kind this version doesn't have", async () => {
      await expect(createLedger(file).append(back({ kind: "from-the-future" }))).rejects.toBeInstanceOf(LedgerError);
    });
  });

  it("round-trips a reminder about a plan the launcher didn't post (#57), and it is a command of its own", async () => {
    const ledger = createLedger(file);
    const reminder: RunRecord = {
      repo: "acme/widgets",
      issue: 7,
      command: "remind",
      outcome: "done",
      commentIds: [7001],
      triggerCommentId: 5001,
      startedAt: "2026-12-04T10:00:00.000Z",
      finishedAt: "2026-12-04T10:00:01.000Z",
    };
    await ledger.append(reminder);
    const [loaded] = await createLedger(file).load();
    expect(loaded).toEqual(reminder);
    expect(loaded?.command).toBe("remind");
    expect(loaded).not.toHaveProperty("failedRunId");
  });

  describe("a follow-up record (#85)", () => {
    const followup = (followUp: unknown): RunRecord => record({ command: "followup", commentIds: [], followUp } as Partial<RunRecord>);

    it("round-trips 'about to open' and 'opened'", async () => {
      const ledger = createLedger(file);
      const pending = followup({ pr: 30, threads: ["PRRT_kwDOabc-1", "PRRT_kwDOabc_2"] });
      const opened = followup({ pr: 30, threads: ["PRRT_kwDOabc-1", "PRRT_kwDOabc_2"], issue: 900 });
      await ledger.append(pending);
      await ledger.append(opened);
      expect(await createLedger(file).load()).toEqual([pending, opened]);
    });

    it("loads records from before the rolling list beside ones that have `list` (#176)", async () => {
      const ledger = createLedger(file);
      const old = followup({ pr: 30, threads: ["PRRT_a"], issue: 900 });
      const listed = followup({ pr: 31, threads: ["PRRT_b"], issue: 901, list: true });
      await ledger.append(old);
      await ledger.append(listed);
      expect(await createLedger(file).load()).toEqual([old, listed]);
    });

    it.each([
      ["a `list` that isn't true", { pr: 30, threads: ["PRRT_a"], list: false }],
      ["a thread ID that isn't a node ID", { pr: 30, threads: ["not an id"] }],
      ["no threads", { pr: 30, threads: [] }],
      ["a PR that isn't a number", { pr: "30", threads: ["PRRT_a"] }],
      ["a field it doesn't know", { pr: 30, threads: ["PRRT_a"], note: "x" }],
    ])("refuses %s", async (_name, value) => {
      await expect(createLedger(file).append(followup(value))).rejects.toBeInstanceOf(LedgerError);
    });
  });

  it("round-trips a preview record (#96): the head it was for and the comment it posted", async () => {
    const ledger = createLedger(file);
    const preview = record({ command: "preview", commentIds: [7001], headSha: "a".repeat(40) });
    await ledger.append(preview);
    expect(await createLedger(file).load()).toEqual([preview]);
  });

  it("round-trips whether a preview asked for a phone check (#100), loads one written without it and refuses another value", async () => {
    const ledger = createLedger(file);
    const older = record({ command: "preview", commentIds: [7001], headSha: "a".repeat(40) });
    const asked = { ...older, phoneCheck: true };
    const not = { ...older, phoneCheck: false };
    for (const entry of [older, asked, not]) await ledger.append(entry);
    const loaded = await createLedger(file).load();
    expect(loaded).toEqual([older, asked, not]);
    expect(loaded[0]).not.toHaveProperty("phoneCheck");
    await expect(createLedger(file).append({ ...older, phoneCheck: "yes" as unknown as boolean })).rejects.toBeInstanceOf(LedgerError);
  });

  it("round-trips the fields of a restarted step and of a reply (#63), and loads records written without them", async () => {
    const ledger = createLedger(file);
    const restarted: RunRecord = {
      repo: "acme/widgets",
      issue: 7,
      command: "build",
      outcome: "done",
      commentIds: [],
      planId: "p7-202612040001",
      // The original approval stays here, where the merge gate reads it; the /retry has a field of its own.
      triggerCommentId: 5002,
      retryCommentId: 6100,
      answerCommentIds: [6050, 6100],
    };
    const pickup: RunRecord = { ...restarted, command: "pickup", seenCommentId: 5001 };
    const reply: RunRecord = { repo: "acme/widgets", issue: 7, command: "reply", outcome: "done", commentIds: [7001], retryCommentId: 6101 };
    const older = record();
    for (const entry of [restarted, pickup, reply, older]) await ledger.append(entry);
    const loaded = await createLedger(file).load();
    expect(loaded).toEqual([restarted, pickup, reply, older]);
    expect(loaded[3]).not.toHaveProperty("retryCommentId");
    expect(loaded[3]).not.toHaveProperty("answerCommentIds");
    expect(loaded[3]).not.toHaveProperty("seenCommentId");
  });

  it("round-trips the mark of a plan the sweep started for closed blockers (#107), and refuses any other value", async () => {
    const ledger = createLedger(file);
    const marked = record({ outcome: "question", unblocked: true });
    await ledger.append(marked);
    expect(await createLedger(file).load()).toEqual([marked]);
    await expect(createLedger(file).append(record({ unblocked: false as unknown as true }))).rejects.toBeInstanceOf(LedgerError);
  });

  it("round-trips the mark of a fix for failing checks (#112), and refuses any other value", async () => {
    const ledger = createLedger(file);
    const marked = record({ command: "fix", reason: "checks" });
    await ledger.append(marked);
    expect(await createLedger(file).load()).toEqual([marked]);
    await expect(createLedger(file).append(record({ command: "fix", reason: "threads" as unknown as "checks" }))).rejects.toBeInstanceOf(LedgerError);
  });

  it("round-trips the mark of a second try (#110), and refuses any other value", async () => {
    const ledger = createLedger(file);
    const marked = record({ outcome: "failed", autoRetry: true });
    await ledger.append(marked);
    expect(await createLedger(file).load()).toEqual([marked]);
    await expect(createLedger(file).append(record({ autoRetry: false as unknown as true }))).rejects.toBeInstanceOf(LedgerError);
  });

  it("round-trips the mark of kept edits (#124), and refuses any other value", async () => {
    const ledger = createLedger(file);
    const marked = record({ outcome: "timeout", editsKept: true });
    await ledger.append(marked);
    expect(await createLedger(file).load()).toEqual([marked]);
    await expect(createLedger(file).append(record({ editsKept: false as unknown as true }))).rejects.toBeInstanceOf(LedgerError);
  });

  it("round-trips the run ID a record ends (#64), and loads records written without one", async () => {
    const ledger = createLedger(file);
    const named = record({ runId: "6f1c2d9e-5a77-4b0e-9d1b-0a1f2c3d4e5f" });
    const cut = record({ outcome: "cancelled", runId: "6f1c2d9e-5a77-4b0e-9d1b-0a1f2c3d4e60", commentIds: [] });
    const older = record();
    for (const entry of [named, cut, older]) await ledger.append(entry);
    const loaded = await createLedger(file).load();
    expect(loaded).toEqual([named, cut, older]);
    expect(loaded[2]).not.toHaveProperty("runId");
  });

  it.each([
    ["an empty run ID", { runId: "" }],
    ["a run ID that is a number", { runId: 7 as unknown as string }],
    ["a run ID that is absurdly long", { runId: "x".repeat(101) }],
  ])("refuses %s", async (_name, over) => {
    await expect(createLedger(file).append(record(over))).rejects.toBeInstanceOf(LedgerError);
  });

  it.each([
    ["a retry comment ID that isn't a positive integer", { retryCommentId: 0 }],
    ["an answer that is a string", { answerCommentIds: ["6100"] as unknown as number[] }],
    ["an answer ID that isn't a positive integer", { answerCommentIds: [6100, -1] }],
    ["a seen comment ID that isn't an integer", { seenCommentId: 1.5 }],
  ])("refuses %s", async (_name, over) => {
    await expect(createLedger(file).append(record(over))).rejects.toBeInstanceOf(LedgerError);
  });

  it.each([
    ["a failed run ID that is empty", { failedRunId: "" }],
    ["a body hash that isn't 12 hex characters", { bodyHash: "xyz" }],
    ["a merge commit that isn't a SHA", { command: "merge" as const, mergeCommitSha: "main" }],
  ])("refuses %s", async (_name, over) => {
    await expect(createLedger(file).append(record(over))).rejects.toBeInstanceOf(LedgerError);
  });

  describe("a failure code (#74)", () => {
    it.each(["branch-in-the-way", "workspace", "no-token", "setup", "setup-command", "could-not-start", "usage-limit", "crashed", "no-result", "tool-refused"] as const)(
      "round-trips a failed run's code %s",
      async (failureCode) => {
        const failed = record({ command: "fix", outcome: "failed", failureCode });
        await createLedger(file).append(failed);
        const [loaded] = await createLedger(file).load();
        expect(loaded).toEqual(failed);
        expect(loaded?.failureCode).toBe(failureCode);
      },
    );

    it("still loads a ledger written without it", async () => {
      await createLedger(file).append(record({ outcome: "failed" }));
      const [loaded] = await createLedger(file).load();
      expect(loaded).not.toHaveProperty("failureCode");
    });

    it.each([
      ["a code that isn't on the list", { failureCode: "boom" }],
      ["free text in its place", { failureCode: "the clone has a branch /home/someone/x" }],
      ["an empty code", { failureCode: "" }],
    ])("refuses %s", async (_name, over) => {
      await expect(createLedger(file).append(record(over as unknown as Partial<RunRecord>))).rejects.toBeInstanceOf(LedgerError);
    });

    it("loads a file that holds a code from outside the list, as a record it doesn't know (#116)", async () => {
      await createLedger(file).append(record({ outcome: "failed" }));
      const text = JSON.parse(await readFile(file, "utf8")) as { runs: Record<string, unknown>[] };
      text.runs[0] = { ...text.runs[0], failureCode: "boom" };
      await writeFile(file, JSON.stringify(text));
      const loaded = await createLedger(file).loadAll();
      expect(loaded.runs).toEqual([]);
      expect(loaded.unknown).toEqual([expect.objectContaining({ command: "pickup", outcome: "failed", failureCode: "boom" })]);
    });
  });

  describe("a ledger a newer launcher wrote (#116)", () => {
    const plain = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ ...record(), ...over });
    /** Writes `entries` as the file's runs, with whatever else `top` adds at the top level. */
    const write = (entries: unknown[], top: Record<string, unknown> = {}): Promise<void> =>
      mkdir(dirname(file), { recursive: true }).then(() => writeFile(file, JSON.stringify({ version: 1, ...top, runs: entries })));
    const onDisk = async (): Promise<{ runs: unknown[] } & Record<string, unknown>> =>
      JSON.parse(await readFile(file, "utf8")) as { runs: unknown[] } & Record<string, unknown>;

    it("loads a record with a key it doesn't know, leaves the key out of what it returns, and keeps it through an append", async () => {
      await write([plain({ costCenter: "x-17", tokens: { input: 1, total: 9 } })]);
      const ledger = createLedger(file);
      const [loaded] = await ledger.load();
      expect(loaded).toBeDefined();
      expect(loaded).not.toHaveProperty("costCenter");
      expect(loaded?.tokens).toEqual({ input: 1 });
      await ledger.append(record({ issue: 8 }));
      const after = await onDisk();
      expect(after.runs).toHaveLength(2);
      expect(after.runs[0]).toEqual(expect.objectContaining({ costCenter: "x-17", tokens: { input: 1, total: 9 } }));
    });

    it("keeps a key it doesn't know at the top of the file", async () => {
      await write([plain()], { writtenBy: "next" });
      await createLedger(file).append(record({ issue: 8 }));
      expect(await onDisk()).toEqual(expect.objectContaining({ version: 1, writtenBy: "next" }));
    });

    it.each([
      ["command", { command: "audit" }],
      ["outcome", { outcome: "parked" }],
      ["failure code", { outcome: "failed", failureCode: "disk-full" }],
    ])("keeps a record with a %s it doesn't know, out of load() and byte-for-byte on disk", async (_name, over) => {
      const strange = plain({ issue: 9, ...over, extra: { deep: [1, 2] } });
      await write([plain(), strange]);
      const ledger = createLedger(file);
      expect((await ledger.load()).map((run) => run.issue)).toEqual([7]);
      const all = await ledger.loadAll();
      expect(all.runs).toHaveLength(1);
      expect(all.unknown).toEqual([expect.objectContaining({ repo: "acme/widgets", issue: 9, ...over })]);
      await ledger.append(record({ issue: 10 }));
      const after = await onDisk();
      expect(after.runs).toHaveLength(3);
      expect(after.runs[1]).toEqual(strange);
    });

    it("an unknown record never reaches what decide() is given, and its comment IDs vouch for nothing", async () => {
      await write([plain({ command: "audit", commentIds: [31337], triggerCommentId: 4242 })]);
      const runs = await createLedger(file).load();
      expect(runs).toEqual([]);
    });

    it("still refuses a bad value in a field it knows, on a record it doesn't know too", async () => {
      await write([plain({ command: "audit", headSha: "not-a-sha" })]);
      await expect(createLedger(file).load()).rejects.toBeInstanceOf(LedgerError);
      await expect(createLedger(file).loadAll()).rejects.toBeInstanceOf(LedgerError);
    });

    it.each([
      ["an empty command", { command: "" }],
      ["a command that isn't text", { command: 7 }],
      ["a missing repo", { repo: undefined }],
      ["a repo that isn't a repo", { repo: "../../etc" }],
      ["an issue that isn't a number", { issue: "7" }],
      ["a bad time", { startedAt: "yesterday" }],
    ])("still refuses a record with %s", async (_name, over) => {
      await write([plain(over)]);
      await expect(createLedger(file).load()).rejects.toBeInstanceOf(LedgerError);
    });

    it("still refuses an entry that isn't a record, another version, and a file that isn't JSON", async () => {
      await write(["nope"]);
      await expect(createLedger(file).load()).rejects.toBeInstanceOf(LedgerError);
      await writeFile(file, JSON.stringify({ version: 2, runs: [] }));
      await expect(createLedger(file).load()).rejects.toBeInstanceOf(LedgerError);
      await writeFile(file, "{ not json");
      await expect(createLedger(file).loadAll()).rejects.toBeInstanceOf(LedgerError);
    });

    it("still writes only what it knows: a record with a key or a value from outside is refused", async () => {
      const ledger = createLedger(file);
      await expect(ledger.append({ ...record(), costCenter: "x" } as unknown as RunRecord)).rejects.toBeInstanceOf(LedgerError);
      await expect(ledger.append(record({ command: "audit" as RunRecord["command"] }))).rejects.toBeInstanceOf(LedgerError);
    });
  });

  it("still loads a ledger written before #37, with its ready records", async () => {
    const legacy = { repo: "acme/widgets", issue: 7, command: "ready", outcome: "done", commentIds: [7001], headSha: "a".repeat(40) };
    await createLedger(file).append(record());
    const text = JSON.parse(await readFile(file, "utf8")) as { version: 1; runs: unknown[] };
    text.runs.push(legacy);
    await writeFile(file, JSON.stringify(text));
    expect((await createLedger(file).load()).map((r) => r.command)).toEqual(["pickup", "ready"]);
  });

  it("round-trips a record with cost fields", async () => {
    const ledger = createLedger(file);
    const costed = record({ costUsd: 0.4231, numTurns: 12, tokens: { input: 100, output: 50, cacheRead: 9000, cacheWrite: 7 } });
    const partial = record({ command: "review", costUsd: 0, tokens: { output: 3 } });
    await ledger.append(costed);
    await ledger.append(partial);
    expect(await createLedger(file).load()).toEqual([costed, partial]);
  });

  it("round-trips the model a run ran on (#119), and loads records written without one", async () => {
    const ledger = createLedger(file);
    const withModel = record({ model: "claude-opus-5-5" });
    const bracketed = record({ command: "build", model: "opus[1m]" });
    const without = record({ command: "review" });
    await ledger.append(withModel);
    await ledger.append(bracketed);
    await ledger.append(without);
    const loaded = await createLedger(file).load();
    expect(loaded).toEqual([withModel, bracketed, without]);
    expect(loaded[2]).not.toHaveProperty("model");
  });

  it.each([
    ["a model that looks like a flag", "-p"],
    ["a model with a space", "opus sonnet"],
    ["an empty model", ""],
    ["a model with a semicolon", "opus;x"],
  ])("refuses %s", async (_name, model) => {
    await expect(createLedger(file).append(record({ model }))).rejects.toBeInstanceOf(LedgerError);
  });

  it("loads a ledger written before cost fields existed", async () => {
    // As #37 left it: a pickup with a body hash, a merge with its commit, and a legacy ready, none with a cost.
    const sha = "a".repeat(40);
    const before = {
      version: 1,
      runs: [
        { repo: "acme/widgets", issue: 7, command: "pickup", outcome: "done", commentIds: [5001], planId: "p7-202612041906", bodyHash: "0123456789ab" },
        { repo: "acme/widgets", issue: 7, command: "merge", outcome: "done", commentIds: [], headSha: sha, mergeCommitSha: "e".repeat(40) },
        { repo: "acme/widgets", issue: 7, command: "ready", outcome: "done", commentIds: [7001], headSha: sha },
      ],
    };
    await createLedger(file).append(record());
    await writeFile(file, JSON.stringify(before));
    const runs = await createLedger(file).load();
    expect(runs.map((run) => run.command)).toEqual(["pickup", "merge", "ready"]);
    for (const run of runs) expect(run).not.toHaveProperty("costUsd");
  });

  it.each([
    ["a tokens object with an unknown key", { tokens: { input: 1, total: 2 } }],
    ["a negative cost", { costUsd: -0.01 }],
    ["a fractional turn count", { numTurns: 1.5 }],
    ["a negative token count", { tokens: { input: -1 } }],
    ["a non-finite cost", { costUsd: Number.POSITIVE_INFINITY }],
  ])("refuses %s", async (_name, over) => {
    await expect(createLedger(file).append(record(over as Partial<RunRecord>))).rejects.toBeInstanceOf(LedgerError);
  });

  it("puts runs.json in the state dir", () => {
    expect(ledgerPath({ XDG_STATE_HOME: "/state" })).toBe("/state/krispy-pipeline/runs.json");
  });
});
