import { describe, expect, it } from "vitest";
import { approvedPlanBody, checkAutoRetry, checkMerge, checkResume, decide, runFinishedEvent, type DecideConfig, type DecideEvent } from "./decide.js";
import { commentEventId } from "./events.js";
import type { AutoApproveFacts, Claim, CommentState, History, PrState, ReviewState, RunRecord, TicketState } from "./state.js";

/** The auto-approval label (#177). */

const REPO = "acme/widgets";
const ISSUE = 12;
const PR = 40;
const HUMAN = 1001;
const STRANGER = 999;
const BOT = 2002;
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const PLAN = "p12-202611290648";
const BODY = "0123456789ab";
const PLANNED_AT = "2026-11-29T06:00:00Z";
const LABELLED_AT = "2026-11-29T05:00:00Z";
const NOW = Date.parse("2026-12-10T12:00:00Z");

const config: DecideConfig = {
  auth: "app",
  commandUserIds: [HUMAN],
  reviewerBotUserId: BOT,
  triggerLabel: "agent:build",
  limits: { maxPlanRounds: 3, maxPrRounds: 3, runMinutes: 60 },
  autoApprove: { label: "agent:auto", holdPaths: ["db/**", "src/auth/**"] },
};
const off: DecideConfig = { ...config, autoApprove: undefined };

const comment = (id: number, body: string, authorId = HUMAN): CommentState => ({ id, authorId, body });
const fit = "<!-- krispy:auto=fit -->";
const planText = (line = fit): string => `## Plan\n\n${line}\n<!-- krispy:plan id=${PLAN} -->`;
const plan = (line?: string): CommentState => comment(500, planText(line), BOT);

const run = (command: RunRecord["command"], over: Partial<RunRecord> = {}): RunRecord => ({
  repo: REPO,
  issue: ISSUE,
  command,
  outcome: "done",
  commentIds: [],
  ...over,
});
const pickup = run("pickup", { commentIds: [500], planId: PLAN, bodyHash: BODY, startedAt: PLANNED_AT });
const planned: History = [pickup];
const labelBuilt: History = [pickup, run("build", { planId: PLAN, approvedBy: "label" })];
const reviewRun = (id = 1, sha = SHA_A): RunRecord => run("review", { commentIds: [id], headSha: sha });
const reviewed: History = [...labelBuilt, reviewRun()];

const facts = (over: Partial<AutoApproveFacts> = {}): AutoApproveFacts => ({
  labelledBy: { actorId: HUMAN, at: LABELLED_AT },
  bodyEditedAt: null,
  ...over,
});

const ticket = (over: Partial<TicketState> = {}): TicketState => ({
  issue: ISSUE,
  open: true,
  bodyHash: BODY,
  labels: ["agent:build", "Agent:Auto"],
  comments: [plan()],
  autoApprove: facts(),
  ...over,
});

const review = (id = 1, sha = SHA_A): ReviewState => ({
  id,
  authorId: BOT,
  commitId: sha,
  body: `<!-- krispy:verdict=approve sha=${sha} -->`,
});
const pr = (over: Partial<PrState> = {}): PrState => ({
  number: PR,
  open: true,
  headSha: SHA_A,
  headRef: "krispy/12-widgets",
  checks: "green",
  conflict: "none",
  reviews: [review()],
  unresolvedThreads: 0,
  openThreads: [],
  ...over,
});
/** A ticket with an approved, green PR that changes `files`. */
const withPr = (files: string[] | undefined = ["src/app.ts"], over: Partial<PrState> = {}, ticketOver: Partial<TicketState> = {}): TicketState => {
  const found = pr(over);
  return ticket({ pr: found, autoApprove: facts({ changes: { sha: found.headSha, ...(files === undefined ? {} : { files }) } }), ...ticketOver });
};
/** `withPr(undefined)` takes the default, so an incomplete list is built here. */
const incomplete = (): TicketState => ticket({ pr: pr(), autoApprove: facts({ changes: { sha: SHA_A } }) });

const finishedPlan: DecideEvent = { type: "run-finished", repo: REPO, id: "run:1", issue: ISSUE, command: "pickup", outcome: "done" };
const sweep: DecideEvent = { type: "sweep", repo: REPO, id: "sweep:1", issue: ISSUE, now: NOW };
const onPr = (commentId: number): DecideEvent => ({
  type: "comment",
  repo: REPO,
  id: commentEventId(commentId, PLANNED_AT),
  issue: PR,
  commentId,
  authorId: HUMAN,
  body: "",
  updatedAt: PLANNED_AT,
});

const build = { action: "build", planId: PLAN, approvedBy: "label", issue: ISSUE };

describe.each([
  ["a plan run ends", finishedPlan],
  ["the sweep", sweep],
])("auto-approval when %s", (_name, event) => {
  const decided = (state: TicketState, history: History = planned, cfg: DecideConfig = config) => decide(event, state, history, cfg);

  it("builds a fit plan", () => {
    expect(decided(ticket())).toMatchObject(build);
  });

  it.each([
    ["without the setting", ticket(), off],
    ["without the label", ticket({ labels: ["agent:build"], autoApprove: undefined }), config],
    ["without the trigger label", ticket({ labels: ["agent:auto"] }), config],
    ["on a closed issue", ticket({ open: false }), config],
  ])("is off %s", (_case, state, cfg) => {
    expect(decided(state, planned, cfg).action).toBe("ignore");
  });

  it.each([
    ["another ID", facts({ labelledBy: { actorId: STRANGER, at: LABELLED_AT } })],
    ["nobody it knows", { bodyEditedAt: null }],
    ["a failed read", { unreadable: true as const }],
    ["no edit time", { labelledBy: { actorId: HUMAN, at: LABELLED_AT } }],
    ["an edit after the label", facts({ bodyEditedAt: "2026-11-29T05:30:00Z" })],
    ["an edit at the time of the label", facts({ bodyEditedAt: LABELLED_AT })],
    ["an edit after the plan step started", facts({ labelledBy: { actorId: HUMAN, at: "2026-11-29T08:00:00Z" }, bodyEditedAt: "2026-11-29T07:00:00Z" })],
  ])("approves nothing with %s", (_case, autoApprove) => {
    expect(decided(ticket({ autoApprove })).action).toBe("ignore");
  });

  it("builds when the issue was last edited before the label and the plan step", () => {
    expect(decided(ticket({ autoApprove: facts({ bodyEditedAt: "2026-11-29T04:00:00Z" }) }))).toMatchObject(build);
  });

  it.each([
    ["an unfit plan", plan("<!-- krispy:auto=unfit -->")],
    ["a plan with no fit line", plan("")],
    ["a malformed fit line", plan("<!-- krispy:auto=yes -->")],
  ])("waits on %s", (_case, posted) => {
    expect(decided(ticket({ comments: [posted] })).action).toBe("ignore");
  });

  it("waits when the body changed since the plan", () => {
    expect(decided(ticket({ bodyHash: "ffffffffffff" })).action).toBe("ignore");
  });

  it.each(["/stop", "/changes please"])("is stopped by %s posted since the plan step was decided", (body) => {
    expect(decided(ticket({ comments: [plan(), comment(501, body)] })).action).not.toBe("build");
    // Posted while the plan was being written: before the plan comment, after what the run had seen.
    const during = ticket({ comments: [comment(498, "context"), comment(499, body), plan()] });
    expect(decided(during, [{ ...pickup, seenCommentId: 498 }]).action).not.toBe("build");
  });

  it("isn't stopped by a /stop the plan step had already seen", () => {
    const state = ticket({ comments: [comment(499, "/stop"), plan()] });
    expect(decided(state, [{ ...pickup, seenCommentId: 499 }])).toMatchObject(build);
  });

  it("waits when someone outside the allowlist commented", () => {
    expect(decided(ticket({ comments: [comment(499, "do it differently", STRANGER), plan()] })).action).toBe("ignore");
  });

  it("never builds the same plan twice", () => {
    expect(decided(ticket(), [...planned, run("build", { planId: PLAN, approvedBy: "label", outcome: "failed" })]).action).not.toBe("build");
  });
});

describe("auto-approval and the latest plan step", () => {
  it.each(["failed", "question"] as const)("waits when a later plan step ended %s", (outcome) => {
    const history = [...planned, run("pickup", { outcome })];
    expect(decide(finishedPlan, ticket(), history, config).action).toBe("ignore");
    expect(decide(sweep, ticket(), history, config).action).not.toBe("build");
  });
});

describe("auto-approval restarts", () => {
  const failed = run("build", { planId: PLAN, approvedBy: "label", outcome: "failed", failureCode: "crashed", finishedAt: PLANNED_AT });
  const claim: Claim = {
    runId: "r1",
    key: "k",
    repo: REPO,
    issue: ISSUE,
    command: "build",
    state: "queued",
    attempt: 1,
    machine: "m",
    queuedAt: PLANNED_AT,
    planId: PLAN,
    approvedBy: "label",
  };

  it("carries the label into a resumed claim and a second try", () => {
    expect(checkResume(claim, ticket(), planned, config)).toMatchObject({ action: "run", approvedBy: "label" });
    expect(checkAutoRetry(failed, ticket(), [...planned, failed], config)).toMatchObject({ action: "retry", decision: { approvedBy: "label" } });
  });

  it("drops a resumed claim once the label is gone", () => {
    expect(checkResume(claim, ticket({ labels: ["agent:build"] }), planned, config).action).toBe("drop");
  });

  it.each([
    ["the label's facts", { unreadable: true as const }],
    ["the edit time", { labelledBy: { actorId: HUMAN, at: LABELLED_AT } }],
  ])("keeps a claim and a second try for later when %s couldn't be read", (_case, autoApprove) => {
    const state = ticket({ autoApprove });
    expect(checkResume(claim, state, planned, config).action).toBe("later");
    expect(checkAutoRetry(failed, state, [...planned, failed], config).action).toBe("later");
  });

  it("hands nothing back right after a failure while the label can't be read, so the claim is kept", () => {
    const state = ticket({ autoApprove: { unreadable: true } });
    const event = { ...runFinishedEvent(failed), mayRetry: true as const };
    expect(decide(event, state, [...planned, failed], config)).toMatchObject({ action: "build", issue: ISSUE });
  });

  it("doesn't wait for a read once the ticket is stopped", () => {
    const state = ticket({ autoApprove: { unreadable: true }, comments: [plan(), comment(501, "/stop")] });
    expect(checkResume(claim, state, planned, config).action).toBe("drop");
    expect(checkAutoRetry(failed, state, [...planned, failed], config).action).not.toBe("later");
  });

  it("uses a person's approval over the label", () => {
    const state = ticket({ comments: [plan(), comment(501, "/approve")] });
    const verdict = checkResume(claim, state, planned, config);
    expect(verdict).toMatchObject({ action: "run", triggerCommentId: 501 });
    expect(verdict).not.toHaveProperty("approvedBy");
  });
});

describe("merge gate: label approval", () => {
  const gate = (state: TicketState, history: History = reviewed, cfg: DecideConfig = config) => checkMerge(REPO, state, history, cfg);

  it("merges a label-approved PR that changes nothing held", () => {
    expect(gate(withPr())).toEqual({ ok: true });
  });

  it.each([
    ["the label is removed", withPr(undefined, {}, { labels: ["agent:build"], autoApprove: undefined }), config],
    ["another ID added it again", withPr(undefined, {}, { autoApprove: facts({ labelledBy: { actorId: STRANGER, at: LABELLED_AT } }) }), config],
    ["the setting is gone", withPr(), off],
    ["the body changed", withPr(undefined, {}, { bodyHash: "ffffffffffff" }), config],
  ])("hands back when %s", (_case, state, cfg) => {
    expect(gate(state, reviewed, cfg)).toMatchObject({ ok: false, handback: true });
  });

  it("only waits when the label couldn't be read", () => {
    expect(gate(withPr(undefined, {}, { autoApprove: { unreadable: true } }))).toMatchObject({ ok: false, handback: false });
  });

  it("is stopped by a /stop posted since the plan step", () => {
    expect(gate(withPr(undefined, {}, { comments: [plan(), comment(501, "/stop")] })).ok).toBe(false);
  });

  it("merges again once the label is added back by an allowlisted ID", () => {
    const again = facts({ labelledBy: { actorId: HUMAN, at: "2026-12-01T00:00:00Z" }, changes: { sha: SHA_A, files: [] } });
    expect(gate(withPr(undefined, {}, { autoApprove: again }))).toEqual({ ok: true });
  });

  it("reads the approved plan's screens only while the label stands", () => {
    expect(approvedPlanBody(withPr(), labelBuilt, config, REPO)).toBe(planText());
    expect(approvedPlanBody(withPr(undefined, {}, { labels: ["agent:build"] }), labelBuilt, config, REPO)).toBeUndefined();
  });
});

describe("hold paths", () => {
  const told = run("handback", { commentIds: [900], handback: { kind: "hold-paths", pr: PR, headSha: SHA_A } });
  const held = (files = ["db/migrations/1.sql"], over: Partial<PrState> = {}) => withPr(files, over);
  const decided = (state: TicketState, history: History = reviewed, cfg: DecideConfig = config) => decide(sweep, state, history, cfg);

  it("hands a held PR back once, naming the globs and never a file", () => {
    const decision = decided(held());
    expect(decision).toMatchObject({ action: "handback", pr: PR, handback: { kind: "hold-paths", pr: PR, headSha: SHA_A } });
    expect(decision.comment).toContain("`db/**`");
    expect(decision.comment).not.toContain("src/auth/**");
    expect(decision.comment).not.toContain("1.sql");
    expect(decided(held(), [...reviewed, told]).action).toBe("ignore");
  });

  it("holds an incomplete list", () => {
    const decision = decided(incomplete());
    expect(decision).toMatchObject({ action: "handback", handback: { kind: "hold-paths" } });
    expect(decision.comment).toContain("couldn't be read in full");
  });

  it("holds nothing for a build a person approved", () => {
    const history = [pickup, run("build", { planId: PLAN, triggerCommentId: 501 }), reviewRun()];
    const state = held();
    state.comments = [plan(), comment(501, "/approve")];
    expect(decided(state, history).action).toBe("merge");
  });

  it("says nothing while a person's thread is open, so that is said first", () => {
    const decision = decided(held(["db/x"], { unresolvedThreads: 1, openThreads: [{ id: "T1" }] }));
    expect(decision.handback?.kind).toBe("merge-gate");
  });

  it("works the reviewer's own threads first", () => {
    const thread = { id: "T1", commentId: 7, reviewId: 1, url: "https://github.com/acme/widgets/pull/40#discussion_r7" };
    expect(decided(held(["db/x"], { unresolvedThreads: 1, openThreads: [thread] })).action).toBe("fix");
  });

  it("asks for the phone check only after the release", () => {
    const cfg: DecideConfig = { ...config, preview: { holdForPhoneCheck: true } as DecideConfig["preview"] };
    const history = [...reviewed, run("preview", { commentIds: [850], headSha: SHA_A, phoneCheck: true })];
    expect(decided(held(), history, cfg).handback?.kind).toBe("hold-paths");
    const released = held(["db/x"], { comments: [comment(901, "/approve")] });
    expect(decided(released, [...history, told], cfg).handback?.kind).toBe("phone-check");
  });

  describe("release", () => {
    const history = [...reviewed, told];
    const after = (...comments: CommentState[]) => held(["db/x"], { comments });
    const gate = (state: TicketState, runs: History = history) => checkMerge(REPO, state, runs, config);

    it("merges on a bare /approve on the PR, and asks the gate again for it", () => {
      const state = after(comment(901, "/approve"));
      expect(gate(state)).toEqual({ ok: true });
      expect(decide(onPr(901), state, history, config).action).toBe("merge");
    });

    it.each([
      ["from another ID", comment(901, "/approve", STRANGER)],
      ["naming a plan", comment(901, `/approve ${PLAN}`)],
      ["with a condition under it", comment(901, "/approve\nbut fix the migration first")],
      ["posted before the message", comment(899, "/approve")],
    ])("isn't released by one %s", (_case, posted) => {
      expect(gate(after(posted)).ok).toBe(false);
    });

    it("isn't released by a comment a launcher run posted, or one answered as mistyped", () => {
      const state = after(comment(901, "/approve"));
      expect(gate(state, [...history, run("fix", { commentIds: [901] })]).ok).toBe(false);
      expect(gate(state, [...history, run("reply", { commentIds: [902], retryCommentId: 901 })]).ok).toBe(false);
    });

    it("releases that head only", () => {
      const state = after(comment(901, "/approve"));
      state.pr = { ...pr({ headSha: SHA_B, reviews: [review(2, SHA_B)], comments: state.pr?.comments ?? [] }) };
      state.autoApprove = facts({ changes: { sha: SHA_B, files: ["db/x"] } });
      expect(gate(state, [...history, reviewRun(2, SHA_B)]).ok).toBe(false);
    });

    it.each(["/approve.", `/approve ${PLAN}`, "/approve\nbut fix the migration first"])("answers %s once on a held PR", (body) => {
      const state = after(comment(901, body));
      const decision = decide(onPr(901), state, history, config);
      expect(decision).toMatchObject({ action: "reply", pr: PR, retryCommentId: 901 });
      expect(decision.reason).toContain("To release this PR");
    });

    it("says nothing to a mistyped /approve on a PR that isn't held", () => {
      expect(decide(onPr(901), withPr(["src/app.ts"], { comments: [comment(901, "/approve.")] }), history, config).action).toBe("ignore");
    });
  });
});
