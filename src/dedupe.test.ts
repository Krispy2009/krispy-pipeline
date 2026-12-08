import { describe, expect, it } from "vitest";
import { createDeduper, objectKey } from "./dedupe.js";
import {
  bodyHash,
  checksCompletedEventId,
  commentEventId,
  headEventId,
  issueEditedEventId,
  labelledEventId,
  reactionEventId,
  type LauncherEvent,
} from "./events.js";

const REPO = "acme/widgets";
const T1 = "2026-11-22T05:00:00Z";
const T2 = "2026-11-22T06:00:00Z";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

const head = (sha: string, repo = REPO): LauncherEvent => ({
  type: "pr-head-changed",
  repo,
  id: headEventId(5, sha),
  pr: 5,
  sha,
  authorId: 1001,
});
const edited = (body: string): LauncherEvent => {
  const hash = bodyHash(body);
  return { type: "issue-edited", repo: REPO, id: issueEditedEventId(7, hash), issue: 7, authorId: 1001, bodyHash: hash };
};
const labelled = (at: string, label = "agent:build"): LauncherEvent => ({
  type: "labelled",
  repo: REPO,
  id: labelledEventId(7, label, at),
  issue: 7,
  label,
  actorId: 1001,
  labelledAt: at,
});
const comment = (updatedAt: string): LauncherEvent => ({
  type: "comment",
  repo: REPO,
  id: commentEventId(900, updatedAt),
  issue: 7,
  commentId: 900,
  authorId: 1001,
  body: "/approve",
  updatedAt,
});
const checks = (updatedAt: string): LauncherEvent => ({
  type: "checks-completed",
  repo: REPO,
  id: checksCompletedEventId(SHA_A, 31, updatedAt),
  sha: SHA_A,
  checkSuiteId: 31,
  appId: 15368,
  conclusion: "success",
  updatedAt,
});

const reaction = (reactionId: number, commentId = 500, repo = REPO): LauncherEvent => ({
  type: "reaction",
  repo,
  id: reactionEventId(commentId, reactionId),
  issue: 7,
  commentId,
  reactionId,
  userId: 1001,
  content: "+1",
  createdAt: T1,
});

/** Feeds events the way the main loop will: check, handle, then record. Returns what was handled. */
function run(events: LauncherEvent[]): string[] {
  const dedupe = createDeduper();
  const handled: string[] = [];
  for (const event of events) {
    if (dedupe.isDuplicate(event)) continue;
    handled.push(event.id);
    dedupe.record(event);
  }
  return handled;
}

describe("createDeduper", () => {
  it("drops the same event arriving twice, as from two sources", () => {
    expect(run([head(SHA_A), head(SHA_A)])).toEqual([headEventId(5, SHA_A)]);
  });

  it("keeps a head that goes back to an earlier one (A, B, A)", () => {
    expect(run([head(SHA_A), head(SHA_B), head(SHA_A)])).toEqual([
      headEventId(5, SHA_A),
      headEventId(5, SHA_B),
      headEventId(5, SHA_A),
    ]);
  });

  it("keeps an issue body that is reverted (A, B, A)", () => {
    const handled = run([edited("one"), edited("two"), edited("one")]);
    expect(handled).toHaveLength(3);
    expect(handled[2]).toBe(handled[0]);
  });

  it("still drops a repeat of the latest body", () => {
    expect(run([edited("one"), edited("two"), edited("two")])).toHaveLength(2);
  });

  it("keeps a label that was removed and added again", () => {
    expect(run([labelled(T1), labelled(T1), labelled(T2)])).toHaveLength(2);
  });

  it("treats label names case-insensitively, as GitHub does", () => {
    expect(objectKey(labelled(T1, "Agent:Build"))).toBe(objectKey(labelled(T1)));
  });

  it("keeps each edit of a comment and drops a repeat of one", () => {
    expect(run([comment(T1), comment(T1), comment(T2)])).toHaveLength(2);
  });

  it("keeps a re-run of the same check suite and drops a repeat of it", () => {
    expect(run([checks(T1), checks(T1), checks(T2)])).toHaveLength(2);
  });

  it("drops a repeat of a reaction and keeps a 👍 that was removed and added again (a new reaction ID)", () => {
    expect(run([reaction(4001), reaction(4001), reaction(4002)])).toEqual([reactionEventId(500, 4001), reactionEventId(500, 4002)]);
  });

  it("keeps a reaction apart from a comment, and the same reaction ID in two repos", () => {
    expect(objectKey(reaction(4001))).toBe(`reaction:${REPO}:4001`);
    expect(run([reaction(4001), reaction(4001, 500, "acme/gadgets"), comment(T1)])).toHaveLength(3);
  });

  it("keeps different objects apart, including the same PR number in two repos", () => {
    expect(run([head(SHA_A), head(SHA_A, "acme/gadgets")])).toHaveLength(2);
    expect(run([edited("one"), head(SHA_A)])).toHaveLength(2);
  });

  it("doesn't drop a redelivery of an event that was never recorded", () => {
    const dedupe = createDeduper();
    const event = head(SHA_A);
    expect(dedupe.isDuplicate(event)).toBe(false);
    // The handler rejected, so the caller never recorded it: the source's redelivery must get through.
    expect(dedupe.isDuplicate(event)).toBe(false);
    dedupe.record(event);
    expect(dedupe.isDuplicate(event)).toBe(true);
  });
});
