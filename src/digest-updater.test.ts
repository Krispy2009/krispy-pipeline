import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDigestUpdater, DIGEST_INTERVAL_MS, type DigestUpdater } from "./digest-updater.js";
import { RateLimitedError } from "./github/errors.js";
import { createLogger } from "./log.js";
import type { RunRecord } from "./state.js";
import { FakeTracker, MemoryActiveStore, MemoryLedger } from "./testing/launcher-fakes.js";

const REPO = "acme/widgets";
const SHA = "c".repeat(40);

const merge = (issue: number, over: Partial<RunRecord> = {}): RunRecord => ({
  repo: REPO,
  issue,
  command: "merge",
  outcome: "done",
  commentIds: [],
  mergeCommitSha: SHA,
  finishedAt: new Date().toISOString(),
  ...over,
});

interface Rig {
  tracker: FakeTracker;
  ledger: MemoryLedger;
  logs: string[];
  updater: () => DigestUpdater;
}

function rig(): Rig {
  const tracker = new FakeTracker([]);
  const ledger = new MemoryLedger([]);
  const active = new MemoryActiveStore();
  const logs: string[] = [];
  const log = createLogger({ write: (line) => void logs.push(line) });
  return { tracker, ledger, logs, updater: () => createDigestUpdater({ tracker, ledger, active, log, now: Date.now }) };
}

/** Lets an update that was started finish, without moving the clock on. */
const flush = async (): Promise<void> => void (await vi.advanceTimersByTimeAsync(0));
const wait = async (ms: number): Promise<void> => void (await vi.advanceTimersByTimeAsync(ms));
const writes = (tracker: FakeTracker): string[] => tracker.digestCalls.filter((call) => call === "openIssue" || call === "editIssueBody");

describe("the digest updater (#175)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-23T12:00:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("creates one issue, edits it later, and finds it again after a restart", async () => {
    const r = rig();
    const first = r.updater();
    first.touch(REPO);
    await flush();
    expect(writes(r.tracker)).toEqual(["openIssue"]);
    const issue = r.tracker.digest?.issue;

    r.ledger.runs.push(merge(4));
    first.touch(REPO);
    await wait(DIGEST_INTERVAL_MS);
    expect(writes(r.tracker)).toEqual(["openIssue", "editIssueBody"]);
    expect(r.tracker.digest?.issue).toBe(issue);
    await first.stop();

    const restarted = r.updater();
    r.ledger.runs.push(merge(5));
    restarted.touch(REPO);
    await flush();
    expect(writes(r.tracker)).toEqual(["openIssue", "editIssueBody", "editIssueBody"]);
    expect(r.tracker.digest?.issue).toBe(issue);
    expect(r.tracker.digest?.body).toContain("Ticket 5");
  });

  it("makes no second issue when the answer to the create was lost", async () => {
    const r = rig();
    const create = r.tracker.openIssue.bind(r.tracker);
    let lost = true;
    r.tracker.openIssue = async (repo, title, body) => {
      const number = await create(repo, title, body);
      if (lost) {
        lost = false;
        throw new Error("request timed out");
      }
      return number;
    };
    const updater = r.updater();
    updater.touch(REPO);
    await flush();
    r.ledger.runs.push(merge(4));
    updater.touch(REPO);
    await wait(DIGEST_INTERVAL_MS);
    expect(writes(r.tracker)).toEqual(["openIssue", "editIssueBody"]);
  });

  it("writes nothing when the page is the same, after a restart too", async () => {
    const r = rig();
    r.ledger.runs.push(merge(4));
    const updater = r.updater();
    updater.touch(REPO);
    await flush();
    await wait(DIGEST_INTERVAL_MS);
    updater.touch(REPO);
    await flush();
    await updater.stop();
    const restarted = r.updater();
    restarted.touch(REPO);
    await flush();
    expect(writes(r.tracker)).toEqual(["openIssue"]);
  });

  it("writes no more often than the limit, and doesn't lose the last change", async () => {
    const r = rig();
    const updater = r.updater();
    updater.touch(REPO);
    await flush();
    r.ledger.runs.push(merge(4));
    updater.touch(REPO);
    r.ledger.runs.push(merge(5));
    updater.touch(REPO);
    await wait(DIGEST_INTERVAL_MS - 1);
    expect(writes(r.tracker)).toEqual(["openIssue"]);
    await wait(1);
    expect(writes(r.tracker)).toEqual(["openIssue", "editIssueBody"]);
    expect(r.tracker.digest?.body).toContain("Ticket 5");
    await wait(10 * DIGEST_INTERVAL_MS);
    expect(writes(r.tracker)).toHaveLength(2);
  });

  it("logs a failed update once and tries again on the next touch", async () => {
    const r = rig();
    r.tracker.digestFailure = () => Promise.reject(new Error("GitHub is down"));
    const updater = r.updater();
    updater.touch(REPO);
    await flush();
    expect(r.logs.filter((line) => line.includes("couldn't update the digest issue"))).toHaveLength(1);
    delete r.tracker.digestFailure;
    await wait(10 * DIGEST_INTERVAL_MS);
    expect(writes(r.tracker)).toEqual([]);
    updater.touch(REPO);
    await flush();
    expect(writes(r.tracker)).toEqual(["openIssue"]);
  });

  it("waits for a rate limit to end", async () => {
    const r = rig();
    const reset = new Date(Date.now() + 3 * DIGEST_INTERVAL_MS);
    r.tracker.digestFailure = () => Promise.reject(new RateLimitedError({ method: "GET", path: "/user" }, 403, reset));
    const updater = r.updater();
    updater.touch(REPO);
    await flush();
    delete r.tracker.digestFailure;
    updater.touch(REPO);
    await wait(2 * DIGEST_INTERVAL_MS);
    expect(writes(r.tracker)).toEqual([]);
    await wait(DIGEST_INTERVAL_MS);
    expect(writes(r.tracker)).toEqual(["openIssue"]);
  });

  it("looks again when the issue it knew is gone", async () => {
    const r = rig();
    const updater = r.updater();
    updater.touch(REPO);
    await flush();
    r.tracker.digest = undefined;
    r.ledger.runs.push(merge(4));
    updater.touch(REPO);
    await wait(DIGEST_INTERVAL_MS);
    updater.touch(REPO);
    await wait(DIGEST_INTERVAL_MS);
    expect(writes(r.tracker)).toEqual(["openIssue", "editIssueBody", "openIssue"]);
  });

  it("makes no further tracker call once stopped during a slow read, and logs no failure", async () => {
    const r = rig();
    const calls: string[] = [];
    let answer = (): void => {};
    r.tracker.issueSummary = (_repo, issue) => {
      calls.push(`issueSummary ${issue}`);
      return new Promise((resolve) => {
        answer = () => resolve({ title: `Ticket ${issue}`, open: false });
      });
    };
    r.tracker.mergedPull = async () => {
      calls.push("mergedPull");
      return { number: 30, body: "" };
    };
    r.ledger.runs.push(merge(4), merge(5, { mergeCommitSha: "d".repeat(40) }));
    const updater = r.updater();
    updater.touch(REPO);
    await flush();
    const stopping = updater.stop();
    answer();
    await stopping;
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/^issueSummary/);
    expect(r.tracker.digestCalls).toEqual([]);
    expect(r.logs).toEqual([]);
  });

  it("doesn't write when stopped while looking for the issue", async () => {
    const r = rig();
    const find = r.tracker.findDigest.bind(r.tracker);
    let answer = (): void => {};
    r.tracker.findDigest = async () => {
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return find();
    };
    const updater = r.updater();
    updater.touch(REPO);
    await flush();
    const stopping = updater.stop();
    answer();
    await stopping;
    expect(writes(r.tracker)).toEqual([]);
    expect(r.logs).toEqual([]);
  });

  it("shows the title alone when the PR can't be read, and reads it again next time", async () => {
    const r = rig();
    let reads = 0;
    r.tracker.mergedPull = async () => {
      reads++;
      if (reads === 1) throw new Error("HTTP 500");
      return { number: 30, body: "## 👀 Read this first\n**💡 What this does** — Spins." };
    };
    r.ledger.runs.push(merge(4));
    const updater = r.updater();
    updater.touch(REPO);
    await flush();
    expect(r.tracker.digest?.body).toContain("**Ticket 4** ·");
    updater.touch(REPO);
    await wait(DIGEST_INTERVAL_MS);
    expect(r.tracker.digest?.body).toContain("**Ticket 4** — Spins.");
    updater.touch(REPO);
    await wait(DIGEST_INTERVAL_MS);
    expect(reads).toBe(2);
  });
});
