import { describe, expect, it } from "vitest";
import { awaitingApproval } from "./awaiting.js";
import type { RunRecord } from "./state.js";

const REPO = "acme/widgets";

const run = (command: RunRecord["command"], over: Partial<RunRecord> = {}): RunRecord => ({
  repo: REPO,
  issue: 7,
  command,
  outcome: "done",
  commentIds: [],
  ...over,
});
const pickup = (commentIds: number[], planId: string, over: Partial<RunRecord> = {}): RunRecord =>
  run("pickup", { commentIds, planId, ...over });

describe("awaitingApproval", () => {
  it("names a plan comment no build has followed", () => {
    expect(awaitingApproval([pickup([5001], "p7-1")], REPO)).toEqual([{ issue: 7, commentId: 5001 }]);
  });

  it("is empty for an empty ledger", () => {
    expect(awaitingApproval([], REPO)).toEqual([]);
  });

  it("stops naming a plan once a build of it finished", () => {
    expect(awaitingApproval([pickup([5001], "p7-1"), run("build", { planId: "p7-1", triggerReactionId: 4001 })], REPO)).toEqual([]);
  });

  it("keeps naming a plan whose build failed, was cancelled or timed out, so a 👍 can start it again", () => {
    for (const outcome of ["failed", "cancelled", "timeout", "question"] as const) {
      expect(awaitingApproval([pickup([5001], "p7-1"), run("build", { planId: "p7-1", outcome })], REPO)).toEqual([
        { issue: 7, commentId: 5001 },
      ]);
    }
  });

  it("names only the latest plan of a ticket, and the comment its run posted last", () => {
    const history = [pickup([5001], "p7-1"), pickup([5002, 5003], "p7-2")];
    expect(awaitingApproval(history, REPO)).toEqual([{ issue: 7, commentId: 5003 }]);
  });

  it("names a newer plan even when an older plan of the ticket was built", () => {
    const history = [pickup([5001], "p7-1"), run("build", { planId: "p7-1" }), pickup([5002], "p7-2")];
    expect(awaitingApproval(history, REPO)).toEqual([{ issue: 7, commentId: 5002 }]);
  });

  it("names nothing when the latest plan left no comment, rather than an older plan's", () => {
    expect(awaitingApproval([pickup([5001], "p7-1"), pickup([], "p7-2")], REPO)).toEqual([]);
  });

  it("ignores a pickup that didn't finish or carries no plan", () => {
    const history = [pickup([5001], "p7-1", { outcome: "failed" }), run("pickup", { commentIds: [5002] })];
    expect(awaitingApproval(history, REPO)).toEqual([]);
  });

  it("keeps tickets and repos apart", () => {
    const history = [
      pickup([5001], "p7-1"),
      pickup([5002], "p8-1", { issue: 8 }),
      run("build", { issue: 8, planId: "p8-1" }),
      pickup([5003], "p9-1", { issue: 9, repo: "acme/gadgets" }),
      // A build of the same plan ID in another repo doesn't cover this one.
      run("build", { repo: "acme/gadgets", planId: "p7-1" }),
    ];
    expect(awaitingApproval(history, REPO)).toEqual([{ issue: 7, commentId: 5001 }]);
    expect(awaitingApproval(history, "acme/gadgets")).toEqual([{ issue: 9, commentId: 5003 }]);
  });
});
