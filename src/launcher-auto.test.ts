import { describe, expect, it } from "vitest";
import { projectSchema, type Project } from "./config.js";
import type { LauncherEvent } from "./events.js";
import { createLauncher, type Launcher, type LauncherDeps } from "./launcher.js";
import { createLogger } from "./log.js";
import type { RunResult } from "./runner.js";
import type { Claim, PrState, RunRecord, TicketState } from "./state.js";
import { FakeNotifier, FakeRunner, FakeSource, FakeTracker, gate, MemoryActiveStore, MemoryLedger } from "./testing/launcher-fakes.js";

/** The auto-approval label (#177), through the launcher. */

const REPO = "acme/widgets";
const HUMAN = 1001;
const PLAN = "p7-202612041906";
const SHA_A = "a".repeat(40);
const AT = "2026-12-04T10:00:00Z";
const BODY = "0123456789ab";

const project: Project = projectSchema.parse({
  id: "widgets",
  repo: REPO,
  auth: "byo-token",
  commandUserIds: [HUMAN],
  workdir: "/tmp/widgets",
  autoApprove: { label: "agent:auto", holdPaths: ["db/**"] },
});

const planComment = (fit = "fit") => ({ id: 5001, authorId: HUMAN, body: `## Plan\n\n<!-- krispy:auto=${fit} -->\n<!-- krispy:plan id=${PLAN} -->` });
const ticket = (over: Partial<TicketState> = {}): TicketState => ({
  issue: 7,
  open: true,
  bodyHash: BODY,
  labels: ["agent:build", "agent:auto"],
  comments: [],
  ...over,
});
const labelled: LauncherEvent = { type: "labelled", repo: REPO, id: "labelled:7", issue: 7, label: "agent:build", actorId: HUMAN, labelledAt: AT };
const comment = (commentId: number, issue: number): LauncherEvent => ({
  type: "comment",
  repo: REPO,
  id: `comment:${commentId}`,
  issue,
  commentId,
  authorId: HUMAN,
  body: "/approve",
  updatedAt: AT,
});

const planRun: RunRecord = { repo: REPO, issue: 7, command: "pickup", outcome: "done", commentIds: [5001], planId: PLAN, bodyHash: BODY, startedAt: AT, finishedAt: AT };

async function rig(
  seed: { state?: TicketState; runs?: RunRecord[]; claims?: Claim[]; deps?: Partial<LauncherDeps>; setup?: (tracker: FakeTracker) => void } = {},
) {
  const trace: string[] = [];
  const logs: string[] = [];
  const tracker = new FakeTracker(trace);
  const runner = new FakeRunner(trace);
  const ledger = new MemoryLedger(trace);
  const active = new MemoryActiveStore();
  const notifier = new FakeNotifier();
  const source = new FakeSource();
  tracker.states.set(7, seed.state ?? ticket());
  tracker.labelledBys.set(7, { name: "agent:auto", actorId: HUMAN, at: AT });
  seed.setup?.(tracker);
  ledger.runs.push(...(seed.runs ?? []));
  active.claims.push(...(seed.claims ?? []));
  const launcher = createLauncher({
    sources: [source],
    tracker,
    runner,
    ledger,
    active,
    notifier,
    projects: [project],
    log: createLogger({ write: (line) => void logs.push(line) }),
    ...seed.deps,
  });
  await launcher.start();
  const commands = () => runner.requests.map((request) => request.command);
  return { tracker, runner, ledger, active, notifier, launcher, logs, commands };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 40; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

const result = (over: Partial<RunResult> = {}): RunResult => ({ outcome: "done", marker: null, sessionId: null, commentIds: [], durationMs: 1, ...over });

/** A `pickup` that posts its plan on the ticket. */
function plans(made: { runner: FakeRunner; tracker: FakeTracker }, fit = "fit"): void {
  made.runner.replies.set("pickup", async () => {
    const state = made.tracker.states.get(7);
    if (state !== undefined) state.comments = [planComment(fit)];
    return result({ marker: { kind: "plan", id: PLAN }, commentIds: [5001] });
  });
}

describe("auto-approval: through the launcher", () => {
  const run = async (launcher: Launcher) => {
    await launcher.handle(labelled);
    await settle();
  };

  it("builds a fit plan, records how it was approved and pings nobody for the plan", async () => {
    const made = await rig();
    plans(made);
    await run(made.launcher);
    expect(made.commands()).toEqual(["pickup", "build"]);
    expect(made.runner.requests[1]).toMatchObject({ approvedBy: "label" });
    expect(made.ledger.runs.find((record) => record.command === "build")).toMatchObject({ approvedBy: "label", planId: PLAN });
    expect(made.notifier.kinds()).not.toContain("plan");
    await made.launcher.stop();
  });

  it("waits on an unfit plan and pings once", async () => {
    const made = await rig();
    plans(made, "unfit");
    await run(made.launcher);
    expect(made.commands()).toEqual(["pickup"]);
    expect(made.notifier.kinds()).toEqual(["plan"]);
    await made.launcher.stop();
  });

  it("stopped before the build: the label taken off while it was queued starts nothing and pings", async () => {
    const made = await rig();
    plans(made);
    const claim = made.active.claim.bind(made.active);
    made.active.claim = async (next) => {
      if (next.command === "build") made.tracker.states.set(7, ticket({ labels: ["agent:build"], comments: [planComment()] }));
      return claim(next);
    };
    await run(made.launcher);
    expect(made.commands()).toEqual(["pickup"]);
    expect(made.active.claims).toEqual([]);
    expect(made.notifier.kinds()).toEqual(["plan"]);
    await made.launcher.stop();
  });

  const restartClaim: Claim = {
    runId: "r1",
    key: `${REPO}:7:build:${PLAN}:`,
    repo: REPO,
    issue: 7,
    command: "build",
    state: "queued",
    attempt: 1,
    machine: "m",
    queuedAt: AT,
    planId: PLAN,
    approvedBy: "label",
  };

  it("keeps the claim when the check just before the build can't be read, and builds once it can", async () => {
    const made = await rig({ deps: { recoveryRetryMs: 5 } });
    plans(made);
    const claim = made.active.claim.bind(made.active);
    made.active.claim = async (next) => {
      if (next.command === "build") made.tracker.editedAts.set(7, new Error("GitHub is down"));
      return claim(next);
    };
    await run(made.launcher);
    expect(made.commands()).toEqual(["pickup"]);
    expect(made.active.claims).toMatchObject([{ command: "build", approvedBy: "label" }]);
    expect(made.notifier.kinds()).not.toContain("plan");

    made.tracker.editedAts.clear();
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    await settle();
    expect(made.commands()).toEqual(["pickup", "build"]);
    await made.launcher.stop();
  });

  it.each([
    ["the edit time", (tracker: FakeTracker) => void tracker.editedAts.set(7, new Error("down"))],
    ["who added the label", (tracker: FakeTracker) => void tracker.labelledBys.set(7, new Error("down"))],
  ])("keeps a cut-off build when %s can't be read after a restart", async (_case, setup) => {
    const made = await rig({
      state: ticket({ comments: [planComment()] }),
      runs: [planRun],
      claims: [{ ...restartClaim, state: "running", startedAt: AT }],
      setup,
    });
    await settle();
    expect(made.commands()).toEqual([]);
    expect(made.active.claims).toHaveLength(1);
    expect(made.ledger.runs.at(-1)).toMatchObject({ command: "build", outcome: "cancelled", approvedBy: "label" });
    await made.launcher.stop();
  });

  it("starts one build when a 👍 arrives while the label-approved one runs", async () => {
    const made = await rig();
    plans(made);
    const held = gate();
    made.runner.replies.set("build", async () => {
      await held.promise;
      return result();
    });
    await run(made.launcher);
    const state = made.tracker.states.get(7);
    if (state !== undefined) state.comments = [{ ...planComment(), reactions: [{ id: 4001, userId: HUMAN, content: "+1" }] }];
    await made.launcher.handle({ type: "reaction", repo: REPO, id: "reaction:4001", issue: 7, commentId: 5001, reactionId: 4001, userId: HUMAN, content: "+1", createdAt: AT });
    held.open();
    await settle();
    expect(made.commands().filter((command) => command === "build")).toHaveLength(1);
    await made.launcher.stop();
  });

  it("starts the build of a waiting plan once from the sweep", async () => {
    const made = await rig({ state: ticket({ comments: [planComment()] }), runs: [planRun] });
    made.tracker.open.set(REPO, [7]);
    await made.launcher.sweep();
    await settle();
    await made.launcher.sweep();
    await settle();
    expect(made.commands()).toEqual(["build"]);
    await made.launcher.stop();
  });

  it("starts a claim left by a restart once, still as the label's", async () => {
    const claim: Claim = {
      runId: "r1",
      key: `${REPO}:7:build:${PLAN}:`,
      repo: REPO,
      issue: 7,
      command: "build",
      state: "queued",
      attempt: 1,
      machine: "m",
      queuedAt: AT,
      planId: PLAN,
      approvedBy: "label",
    };
    const made = await rig({ state: ticket({ comments: [planComment()] }), runs: [planRun], claims: [claim] });
    await settle();
    expect(made.commands()).toEqual(["build"]);
    expect(made.runner.requests[0]).toMatchObject({ approvedBy: "label" });
    await made.launcher.stop();
  });
});

describe("hold paths: through the launcher", () => {
  const review: PrState["reviews"][number] = { id: 800, authorId: HUMAN, commitId: SHA_A, body: `<!-- krispy:verdict=approve sha=${SHA_A} -->` };
  const pr: PrState = { number: 30, open: true, headSha: SHA_A, headRef: "krispy/7-widgets", checks: "green", conflict: "none", reviews: [review], unresolvedThreads: 0, openThreads: [], comments: [] };
  const runs: RunRecord[] = [
    planRun,
    { repo: REPO, issue: 7, command: "build", outcome: "done", commentIds: [], planId: PLAN, approvedBy: "label", finishedAt: AT },
    { repo: REPO, issue: 7, command: "review", outcome: "done", commentIds: [800], headSha: SHA_A, finishedAt: AT },
  ];

  it("tells the PR once, and merges after /approve on it", async () => {
    const made = await rig({ state: ticket({ comments: [planComment()], pr: structuredClone(pr) }), runs: [...runs] });
    made.tracker.open.set(REPO, [7]);
    made.tracker.prIssues.set(30, 7);
    made.tracker.files.set(30, ["db/1.sql"]);
    await made.launcher.sweep();
    await settle();
    await made.launcher.sweep();
    await settle();
    expect(made.tracker.comments.map((posted) => posted.number)).toEqual([30]);
    expect(made.tracker.merges).toEqual([]);

    const state = made.tracker.states.get(7);
    if (state?.pr !== undefined) state.pr.comments = [{ id: 9001, authorId: HUMAN, body: "/approve" }];
    await made.launcher.handle(comment(9001, 30));
    await settle();
    expect(made.tracker.merges).toEqual([{ number: 30, options: { sha: SHA_A, method: "merge" } }]);
    await made.launcher.stop();
  });

  it("holds an /approve typed on the PR while a step runs", async () => {
    const made = await rig({ state: ticket({ comments: [planComment()], pr: { ...structuredClone(pr), reviews: [] } }), runs: runs.slice(0, 2) });
    made.tracker.prIssues.set(30, 7);
    const held = gate();
    made.runner.replies.set("review", async () => {
      await held.promise;
      return result({ outcome: "failed" });
    });
    await made.launcher.handle({ type: "pr-head-changed", repo: REPO, id: "head:30", pr: 30, sha: SHA_A, authorId: HUMAN });
    await settle();
    const state = made.tracker.states.get(7);
    if (state?.pr !== undefined) state.pr.comments = [{ id: 9001, authorId: HUMAN, body: "/approve" }];
    await made.launcher.handle(comment(9001, 30));
    expect(made.logs.join("\n")).toContain("holding the /approve until the step running on this ticket is recorded");
    held.open();
    await settle();
    await made.launcher.stop();
  });
});
