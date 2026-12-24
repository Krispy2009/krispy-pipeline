import { describe, expect, it } from "vitest";
import { readTicket } from "./read-ticket.js";
import type { TicketState } from "./state.js";
import { FakeTracker } from "./testing/launcher-fakes.js";

const SHA = "a".repeat(40);
const AT = "2026-01-02T03:04:05Z";
const autoApprove = { label: "agent:auto", holdPaths: ["db/**"] };

function setup(over: Partial<TicketState> = {}) {
  const trace: string[] = [];
  const tracker = new FakeTracker(trace);
  tracker.states.set(7, { issue: 7, open: true, labels: ["Agent:Auto"], bodyHash: "h", comments: [], ...over });
  tracker.labelledBys.set(7, { name: "agent:auto", actorId: 1001, at: AT });
  const read = (project: { autoApprove?: typeof autoApprove } = { autoApprove }) => readTicket(tracker, "acme/widgets", 7, project);
  return { tracker, trace, read };
}

const pr = { number: 12, open: true, headSha: SHA, headRef: "krispy/7-x", checks: "green", conflict: "none", reviews: [], unresolvedThreads: 0 } as const;

describe("readTicket (#177)", () => {
  it("reads nothing more without the setting", async () => {
    const { read, trace } = setup({ pr: { ...pr, reviews: [] } });
    expect(await read({})).not.toHaveProperty("autoApprove");
    expect(trace).toEqual(["read"]);
  });

  it("reads nothing more without the label on the issue", async () => {
    const { read, trace } = setup({ labels: ["agent:build"] });
    expect(await read()).not.toHaveProperty("autoApprove");
    expect(trace).toEqual(["read"]);
  });

  it("adds the label's actor and the edit time, and no files without a PR", async () => {
    const { read, trace } = setup();
    expect((await read()).autoApprove).toEqual({ labelledBy: { actorId: 1001, at: AT }, bodyEditedAt: null });
    expect(trace).toEqual(["read", "labelledBy", "bodyEditedAt"]);
  });

  it("adds the open PR's files at its head, and says when the list is incomplete", async () => {
    const { read, tracker } = setup({ pr: { ...pr, reviews: [] } });
    tracker.files.set(12, ["db/1.sql"]);
    expect((await read()).autoApprove?.changes).toEqual({ sha: SHA, files: ["db/1.sql"] });
    tracker.files.set(12, undefined);
    expect((await read()).autoApprove?.changes).toEqual({ sha: SHA });
  });

  it("leaves an actor nobody knows out, which is not a failed read", async () => {
    const { read, tracker } = setup();
    tracker.labelledBys.delete(7);
    expect((await read()).autoApprove).toEqual({ bodyEditedAt: null });
  });

  it.each(["labelledBys", "editedAts", "files"] as const)("says a failed read of %s is unreadable", async (which) => {
    const { read, tracker } = setup({ pr: { ...pr, reviews: [] } });
    tracker[which].set(which === "files" ? 12 : 7, new Error("GitHub is down"));
    expect((await read()).autoApprove).toEqual({ unreadable: true });
  });

  it("throws a rate limit", async () => {
    const { read, tracker } = setup();
    tracker.editedAts.set(7, Object.assign(new Error("slow down"), { name: "RateLimitedError", resetAt: new Date(AT) }));
    await expect(read()).rejects.toThrow("slow down");
  });
});
