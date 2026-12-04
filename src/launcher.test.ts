import { describe, expect, it } from "vitest";
import { projectSchema, type Project } from "./config.js";
import { DeliveryAbandonedError, type EventSource, type LauncherEvent } from "./events.js";
import { createLauncher, READY_LABEL, type Launcher } from "./launcher.js";
import type { Ledger } from "./ledger.js";
import { createLogger } from "./log.js";
import type { Runner, RunRequest, RunResult } from "./runner.js";
import type { PrState, RunRecord, TicketState } from "./state.js";
import type { Tracker } from "./tracker.js";

const REPO = "acme/widgets";
const HUMAN = 1001;
const PLAN = "p7-202612041906";
const SHA_A = "a".repeat(40);
const AT = "2026-12-04T10:00:00Z";
const HEAD_REF = "krispy/7-widgets";

// ---- Fakes ----

class FakeSource implements EventSource {
  deliver: ((event: LauncherEvent) => void | Promise<void>) | undefined;
  stopped = false;
  async start(onEvent: (event: LauncherEvent) => void | Promise<void>): Promise<void> {
    this.deliver = onEvent;
  }
  async stop(): Promise<void> {
    this.stopped = true;
  }
  emit(event: LauncherEvent): Promise<void> {
    if (this.deliver === undefined) throw new Error("source not started");
    return Promise.resolve(this.deliver(event));
  }
}

class FakeTracker implements Tracker {
  readonly states = new Map<number, TicketState>();
  readonly trace: string[];
  readonly comments: { number: number; body: string }[] = [];
  readonly labels: { number: number; label: string }[] = [];
  readonly writes: string[] = [];
  reads = 0;
  failNextRead = false;
  noTicket = false;
  private nextId = 7001;

  constructor(trace: string[]) {
    this.trace = trace;
  }
  async ticketFor(_repo: string, event: LauncherEvent): Promise<number | undefined> {
    this.trace.push("ticketFor");
    if (this.noTicket) return undefined;
    return "issue" in event ? event.issue : 7;
  }
  async read(_repo: string, issue: number): Promise<TicketState> {
    this.trace.push("read");
    this.reads++;
    if (this.failNextRead) {
      this.failNextRead = false;
      throw new Error("GitHub is down");
    }
    const state = this.states.get(issue);
    if (state === undefined) throw new Error(`no state for ${issue}`);
    return structuredClone(state);
  }
  async comment(_repo: string, number: number, body: string): Promise<number> {
    this.writes.push("comment");
    this.comments.push({ number, body });
    return this.nextId++;
  }
  async addLabel(_repo: string, number: number, label: string): Promise<void> {
    this.writes.push("label");
    this.labels.push({ number, label });
  }
}

class MemoryLedger implements Ledger {
  readonly runs: RunRecord[] = [];
  constructor(private readonly trace: string[]) {}
  async load(): Promise<RunRecord[]> {
    this.trace.push("ledger.load");
    return structuredClone(this.runs);
  }
  async append(record: RunRecord): Promise<void> {
    this.trace.push(`ledger.append ${record.command}`);
    this.runs.push(structuredClone(record));
  }
}

type Reply = Partial<RunResult> | ((request: RunRequest, signal: AbortSignal) => Promise<RunResult>);

class FakeRunner implements Runner {
  readonly requests: RunRequest[] = [];
  readonly replies = new Map<string, Reply>();
  running = 0;
  peak = 0;
  constructor(private readonly trace: string[]) {}
  async run(request: RunRequest, signal: AbortSignal): Promise<RunResult> {
    this.trace.push(`run ${request.command}`);
    this.requests.push(request);
    this.running++;
    this.peak = Math.max(this.peak, this.running);
    try {
      const reply = this.replies.get(request.command) ?? {};
      if (typeof reply === "function") return await reply(request, signal);
      return { outcome: "done", marker: null, sessionId: null, commentIds: [], durationMs: 1, ...reply };
    } finally {
      this.running--;
    }
  }
}

function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

// ---- Builders ----

const project = (over: object = {}): Project =>
  projectSchema.parse({ id: "widgets", repo: REPO, auth: "byo-token", commandUserIds: [HUMAN], workdir: "/tmp/widgets", ...over });

const labelled = (issue = 7, labelledAt = AT): LauncherEvent => ({
  type: "labelled",
  repo: REPO,
  id: `labelled:${issue}:agent:build:${labelledAt}`,
  issue,
  label: "agent:build",
  actorId: HUMAN,
  labelledAt,
});

const commentEvent = (commentId: number, body: string, updatedAt = AT, issue = 7): LauncherEvent => ({
  type: "comment",
  repo: REPO,
  id: `comment:${commentId}:${updatedAt}`,
  issue,
  commentId,
  authorId: HUMAN,
  body,
  updatedAt,
});

const headEvent = (pr = 30, sha = SHA_A): LauncherEvent => ({
  type: "pr-head-changed",
  repo: REPO,
  id: `head:${pr}:${sha}`,
  pr,
  sha,
  authorId: HUMAN,
});

const ticket = (over: Partial<TicketState> = {}): TicketState => ({ issue: 7, open: true, labels: ["agent:build"], comments: [], ...over });
const planComment = { id: 5001, authorId: HUMAN, body: `## Plan ${PLAN}\n\n<!-- krispy:plan id=${PLAN} -->` };
const prState = (over: Partial<PrState> = {}): PrState => ({
  number: 30,
  open: true,
  headSha: SHA_A,
  headRef: HEAD_REF,
  checks: "green",
  reviews: [],
  ...over,
});
const verdictReview = (id: number, value: "approve" | "changes", sha = SHA_A): PrState["reviews"][number] => ({
  id,
  authorId: HUMAN,
  commitId: sha,
  body: `Review\n\n<!-- krispy:verdict=${value} sha=${sha} -->`,
});

interface Rig {
  tracker: FakeTracker;
  runner: FakeRunner;
  ledger: MemoryLedger;
  sources: FakeSource[];
  launcher: Launcher;
  trace: string[];
  logs: string[];
}

async function rig(options: { sources?: number; project?: Project } = {}): Promise<Rig> {
  const trace: string[] = [];
  const logs: string[] = [];
  const tracker = new FakeTracker(trace);
  const runner = new FakeRunner(trace);
  const ledger = new MemoryLedger(trace);
  const sources = Array.from({ length: options.sources ?? 1 }, () => new FakeSource());
  const launcher = createLauncher({
    sources,
    tracker,
    runner,
    ledger,
    projects: [options.project ?? project()],
    log: createLogger({ write: (line) => void logs.push(line) }),
  });
  await launcher.start();
  tracker.states.set(7, ticket());
  return { tracker, runner, ledger, sources, launcher, trace, logs };
}

/** Lets queued jobs and their follow-ups finish. */
async function settle(launcher: Launcher): Promise<void> {
  await launcher.handle(labelled(999, "2000-01-01T00:00:00Z")).catch(() => undefined);
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("launcher", () => {
  it("the same event from two sources reaches decide once", async () => {
    const r = await rig({ sources: 2 });
    const event = labelled();
    await Promise.all([r.sources[0]?.emit(event), r.sources[1]?.emit(event)]);
    await settle(r.launcher);
    expect(r.runner.requests).toHaveLength(1);
    expect(r.trace.filter((t) => t === "ticketFor").length).toBe(1 + 1); // the event, and settle()'s probe
    expect(r.logs.some((line) => line.includes("duplicate event dropped"))).toBe(true);
  });

  it("a stale /approve payload is decided from the comment as it is now", async () => {
    const r = await rig();
    r.runner.replies.set("pickup", { marker: { kind: "plan", id: PLAN }, commentIds: [5001] });
    await r.sources[0]?.emit(labelled());
    await settle(r.launcher);
    // The event says the comment is `/approve`, but the comment was edited to something else before the launcher looked.
    r.tracker.states.set(7, ticket({ comments: [planComment, { id: 5002, authorId: HUMAN, body: "never mind" }] }));
    await r.sources[0]?.emit(commentEvent(5002, "/approve"));
    await settle(r.launcher);
    expect(r.runner.requests.map((q) => q.command)).toEqual(["pickup"]);
  });

  it("goes dedupe → tracker → ledger → decide → runner, in that order", async () => {
    const r = await rig();
    await r.sources[0]?.emit(labelled());
    await settle(r.launcher);
    expect(r.trace.slice(0, 5)).toEqual(["ticketFor", "read", "ledger.load", "ledger.load", "run pickup"]);
    expect(r.trace).toContain("ledger.append pickup");
  });

  it("runs one at a time", async () => {
    const r = await rig();
    r.tracker.states.set(8, ticket({ issue: 8 }));
    const first = gate();
    r.runner.replies.set("pickup", async () => {
      await first.promise;
      return { outcome: "done", marker: null, sessionId: null, commentIds: [], durationMs: 1 };
    });
    await r.sources[0]?.emit(labelled(7));
    await r.sources[0]?.emit(labelled(8));
    for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(r.runner.requests.map((q) => q.ticket)).toEqual([7]);
    first.open();
    await settle(r.launcher);
    expect(r.runner.requests.map((q) => q.ticket)).toEqual([7, 8]);
    expect(r.runner.peak).toBe(1);
  });

  it("a finished run is in the ledger and the next decision sees it", async () => {
    const r = await rig();
    r.runner.replies.set("pickup", { marker: { kind: "plan", id: PLAN }, commentIds: [5001], sessionId: "sess-1" });
    await r.sources[0]?.emit(labelled());
    await settle(r.launcher);
    expect(r.ledger.runs).toEqual([
      expect.objectContaining({ repo: REPO, issue: 7, command: "pickup", outcome: "done", commentIds: [5001], sessionId: "sess-1", planId: PLAN }),
    ]);
    expect(r.ledger.runs[0]?.startedAt).toBeDefined();
    // The plan comment is in the ledger, so the human's `/approve` below it starts a build that resumes the session.
    r.tracker.states.set(7, ticket({ comments: [planComment, { id: 5002, authorId: HUMAN, body: `/approve ${PLAN}` }] }));
    await r.sources[0]?.emit(commentEvent(5002, `/approve ${PLAN}`));
    await settle(r.launcher);
    expect(r.runner.requests.map((q) => q.command)).toEqual(["pickup", "build"]);
    expect(r.runner.requests[1]?.resumeSessionId).toBe("sess-1");
    expect(r.runner.requests[1]?.branch).toEqual({ kind: "new" });
    expect(r.ledger.runs[1]).toEqual(expect.objectContaining({ command: "build", planId: PLAN, triggerCommentId: 5002 }));
  });

  it("an edited /approve that was acted on starts no second build", async () => {
    const r = await rig();
    r.runner.replies.set("pickup", { marker: { kind: "plan", id: PLAN }, commentIds: [5001] });
    // The build fails, so only the comment's own ID can stop a second one.
    r.runner.replies.set("build", { outcome: "failed" });
    await r.sources[0]?.emit(labelled());
    await settle(r.launcher);
    const approve = { id: 5002, authorId: HUMAN, body: `/approve ${PLAN}` };
    r.tracker.states.set(7, ticket({ comments: [planComment, approve] }));
    await r.sources[0]?.emit(commentEvent(5002, approve.body));
    await settle(r.launcher);
    await r.sources[0]?.emit(commentEvent(5002, approve.body, "2026-12-04T11:00:00Z"));
    await settle(r.launcher);
    expect(r.runner.requests.map((q) => q.command)).toEqual(["pickup", "build"]);
  });

  it("a run cut short by stop() doesn't use up the /approve that started it", async () => {
    const r = await rig();
    r.runner.replies.set("pickup", { marker: { kind: "plan", id: PLAN }, commentIds: [5001] });
    await r.sources[0]?.emit(labelled());
    await settle(r.launcher);
    r.tracker.states.set(7, ticket({ comments: [planComment, { id: 5002, authorId: HUMAN, body: `/approve ${PLAN}` }] }));
    const started = gate();
    r.runner.replies.set("build", (_request, signal) => {
      started.open();
      return new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve({ outcome: "cancelled", marker: null, sessionId: null, commentIds: [], durationMs: 1 })),
      );
    });
    await r.sources[0]?.emit(commentEvent(5002, `/approve ${PLAN}`));
    await started.promise;
    await r.launcher.stop();
    const build = r.ledger.runs.find((run) => run.command === "build");
    expect(build).toEqual(expect.objectContaining({ outcome: "cancelled" }));
    expect(build?.triggerCommentId).toBeUndefined();
  });

  it("records a runner that throws as a failed run", async () => {
    const r = await rig();
    r.runner.replies.set("pickup", async () => Promise.reject(new Error("workdir isn't a clone")));
    await r.sources[0]?.emit(labelled());
    await settle(r.launcher);
    expect(r.ledger.runs).toEqual([expect.objectContaining({ command: "pickup", outcome: "failed", commentIds: [] })]);
  });

  describe("after a review", () => {
    async function reviewed(value: "approve" | "changes", checks: PrState["checks"] = "green"): Promise<Rig> {
      const r = await rig();
      r.tracker.states.set(
        7,
        ticket({ comments: [planComment], pr: prState({ checks, reviews: [verdictReview(6001, value)] }) }),
      );
      r.ledger.runs.push({ repo: REPO, issue: 7, command: "pickup", outcome: "done", commentIds: [5001], planId: PLAN });
      r.runner.replies.set("review", { commentIds: [6001] });
      await r.sources[0]?.emit(headEvent());
      await settle(r.launcher);
      return r;
    }

    it("an approving verdict on green checks requests the human's review and nothing else", async () => {
      const r = await reviewed("approve");
      expect(r.runner.requests.map((q) => q.command)).toEqual(["review"]);
      expect(r.runner.requests[0]).toEqual(expect.objectContaining({ pr: 30, ticket: 7 }));
      expect(r.tracker.writes).toEqual(["comment", "label"]);
      expect(r.tracker.comments).toEqual([{ number: 30, body: expect.stringContaining("Ready for your review") }]);
      expect(r.tracker.labels).toEqual([{ number: 30, label: READY_LABEL }]);
      expect(r.ledger.runs.at(-1)).toEqual(expect.objectContaining({ command: "ready", headSha: SHA_A, commentIds: [7001] }));
    });

    it("doesn't request review twice for the same head", async () => {
      const r = await reviewed("approve");
      await r.sources[0]?.emit({ type: "checks-completed", repo: REPO, id: `checks-completed:${SHA_A}:1:${AT}`, sha: SHA_A, checkSuiteId: 1, appId: 15368, conclusion: "success", updatedAt: AT });
      await settle(r.launcher);
      expect(r.tracker.writes).toEqual(["comment", "label"]);
    });

    it("an approval waits for the checks, then a completed suite requests review", async () => {
      const r = await reviewed("approve", "pending");
      expect(r.tracker.writes).toEqual([]);
      r.tracker.states.set(7, ticket({ comments: [planComment], pr: prState({ checks: "green", reviews: [verdictReview(6001, "approve")] }) }));
      await r.sources[0]?.emit({ type: "checks-completed", repo: REPO, id: `checks-completed:${SHA_A}:2:${AT}`, sha: SHA_A, checkSuiteId: 2, appId: 15368, conclusion: "success", updatedAt: AT });
      await settle(r.launcher);
      expect(r.tracker.writes).toEqual(["comment", "label"]);
    });

    it("changes requested starts a fix on the PR's own head branch", async () => {
      const r = await reviewed("changes");
      expect(r.runner.requests.map((q) => q.command)).toEqual(["review", "fix"]);
      expect(r.runner.requests[1]).toEqual(expect.objectContaining({ pr: 30, branch: { kind: "existing", name: HEAD_REF } }));
      expect(r.tracker.writes).toEqual([]);
    });

    it("a review that isn't in the ledger doesn't count, however it reads", async () => {
      const r = await rig();
      r.tracker.states.set(7, ticket({ comments: [planComment], pr: prState({ reviews: [verdictReview(6666, "approve")] }) }));
      r.runner.replies.set("review", { commentIds: [] });
      await r.sources[0]?.emit(headEvent());
      await settle(r.launcher);
      expect(r.tracker.writes).toEqual([]);
    });
  });

  it("hands the ticket back when the plan rounds run out, without starting a run", async () => {
    const r = await rig({ project: project({ limits: { maxPlanRounds: 1 } }) });
    r.ledger.runs.push({ repo: REPO, issue: 7, command: "pickup", outcome: "done", commentIds: [5001], planId: PLAN });
    r.tracker.states.set(7, ticket({ comments: [planComment] }));
    await r.sources[0]?.emit(labelled());
    await settle(r.launcher);
    expect(r.runner.requests).toEqual([]);
    expect(r.tracker.comments).toEqual([{ number: 7, body: expect.stringContaining("Handing this back to you") }]);
    expect(r.ledger.runs.at(-1)).toEqual(expect.objectContaining({ command: "handback", commentIds: [7001] }));
  });

  it("ignores an event for a repo with no project, and one that isn't about a pipeline ticket", async () => {
    const r = await rig();
    await r.sources[0]?.emit({ ...labelled(), repo: "acme/other", id: `labelled:7:agent:build:${AT}` });
    expect(r.trace).toEqual([]);
    r.tracker.noTicket = true;
    await r.sources[0]?.emit(labelled());
    await settle(r.launcher);
    expect(r.trace.filter((t) => t === "read")).toEqual([]);
    expect(r.runner.requests).toEqual([]);
  });

  it("rejects an event it couldn't handle so the source delivers it again, and handles the redelivery", async () => {
    const r = await rig();
    r.tracker.failNextRead = true;
    await expect(r.sources[0]?.emit(labelled())).rejects.toThrow("GitHub is down");
    expect(r.runner.requests).toEqual([]);
    await r.sources[0]?.emit(labelled());
    await settle(r.launcher);
    expect(r.runner.requests.map((q) => q.command)).toEqual(["pickup"]);
  });

  it("logs an abandoned event at error level with the secret masked", () => {
    const logs: string[] = [];
    const launcher = createLauncher({
      sources: [],
      tracker: new FakeTracker([]),
      runner: new FakeRunner([]),
      ledger: new MemoryLedger([]),
      projects: [project()],
      log: createLogger({ write: (line) => void logs.push(line) }),
    });
    const token = `ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4"}`;
    launcher.reportSourceError(REPO, new DeliveryAbandonedError(`comment:900:${AT}`, 5, { cause: new Error(`Bearer ${token}`) }));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^<3>error: LOST DOORBELL/);
    expect(logs[0]).toContain(`comment:900:${AT}`);
    expect(logs[0]).not.toContain(token);
    launcher.reportSourceError(REPO, new Error("HTTP 500"));
    expect(logs[1]).toMatch(/^<4>warn: a poll failed/);
  });

  it("stop() stops every source, cancels the run in flight and waits for its ledger entry", async () => {
    const r = await rig({ sources: 2 });
    const started = gate();
    r.runner.replies.set("pickup", (_request, signal) => {
      started.open();
      return new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve({ outcome: "cancelled", marker: null, sessionId: null, commentIds: [], durationMs: 1 })),
      );
    });
    await r.sources[0]?.emit(labelled());
    await started.promise;
    await r.launcher.stop();
    expect(r.sources.every((s) => s.stopped)).toBe(true);
    expect(r.ledger.runs).toEqual([expect.objectContaining({ command: "pickup", outcome: "cancelled" })]);
    // A late event after stop does nothing, and a second stop is harmless.
    await r.sources[0]?.emit(labelled(7, "2026-12-05T10:00:00Z"));
    await r.launcher.stop();
    expect(r.runner.requests).toHaveLength(1);
  });

  it("stops the sources it started if one fails to start", async () => {
    const good = new FakeSource();
    const bad: EventSource = { start: async () => Promise.reject(new Error("no")), stop: async () => undefined };
    const launcher = createLauncher({
      sources: [good, bad],
      tracker: new FakeTracker([]),
      runner: new FakeRunner([]),
      ledger: new MemoryLedger([]),
      projects: [project()],
      log: createLogger({ write: () => undefined }),
    });
    await expect(launcher.start()).rejects.toThrow("no");
    expect(good.stopped).toBe(true);
  });
});
