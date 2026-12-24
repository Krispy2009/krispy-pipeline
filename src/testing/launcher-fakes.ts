import { checkClaim, type ActiveStore, type UnknownClaim } from "../active.js";
import { isDigestBody } from "../digest-marker.js";
import type { EventSource, LauncherEvent } from "../events.js";
import type { Ledger, UnknownRun } from "../ledger.js";
import type { LeftoverResult, Runner, RunHooks, RunRequest, RunResult } from "../runner.js";
import type { Notification, Notifier, NotifyKind } from "../notify.js";
import type { Claim, ProcessRef, RunRecord, TicketState } from "../state.js";
import type { LabelledBy, MergeOptions, MergeResult, Tracker } from "../tracker.js";

/** In-memory stand-ins for the launcher's plug points, shared by the launcher and `main` tests. */
export class FakeSource implements EventSource {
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

export class FakeTracker implements Tracker {
  readonly states = new Map<number, TicketState>();
  readonly trace: string[];
  readonly comments: { number: number; body: string }[] = [];
  /** The IDs `comment` gave out, in the order of `comments`. */
  private readonly commentIds: number[] = [];
  /** The rolling lists of findings `openIssue` made (#176). `findFindingsList` answers with the lowest open one. */
  readonly lists: { number: number; open: boolean }[] = [];
  readonly labels: { number: number; label: string }[] = [];
  readonly writes: string[] = [];
  readonly merges: { number: number; options: MergeOptions }[] = [];
  /** What the next merges answer, in order; a merge with none left goes through. */
  readonly mergeReplies: (MergeResult | Error)[] = [];
  /** Called on each merge before it answers, e.g. to let a test hold it open. */
  onMerge: (() => Promise<void>) | undefined;
  /** PR number → the issue its head branch names: a comment typed on a PR's conversation carries the PR's number (#63). */
  readonly prIssues = new Map<number, number>();
  /** What `openTickets` answers per repo (#65). A repo with no entry has none; a value that is an Error is thrown. */
  readonly open = new Map<string, number[] | Error>();
  /** Who added the label last, per issue (#65), as `labelledBy` answers. No entry is "can't be read"; an Error is thrown. */
  readonly labelledBys = new Map<number, LabelledBy | Error>();
  /** The repos `openTickets` was asked about, in order. */
  readonly listed: string[] = [];
  /** Every issue `openIssue` made besides the digest: the lists of findings (#176). */
  readonly openedIssues: { number: number; title: string; body: string }[] = [];
  /** What `findOpenedIssue` answers per PR: the follow-up tickets from before #176. */
  readonly existingIssues = new Map<number, number>();
  /** Every reply left in a thread, and every thread resolved, in order (#85). */
  readonly threadReplies: { pr: number; commentId: number; body: string }[] = [];
  readonly resolvedThreads: string[] = [];
  /** The next write of that kind rejects, once. `issue-lost` makes the ticket and then loses the answer. */
  readonly failNext: {
    issue?: Error;
    issueLost?: Error;
    reply?: Error;
    resolve?: Error;
    find?: Error;
    findList?: Error;
    findMoved?: Error;
    comment?: Error;
    commentLost?: Error;
  } = {};
  private nextIssueNumber = 900;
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
    if (event.type === "comment" && this.prIssues.has(event.issue)) return this.prIssues.get(event.issue);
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
  async openTickets(repo: string): Promise<number[]> {
    this.trace.push("openTickets");
    this.listed.push(repo);
    const found = this.open.get(repo) ?? [];
    if (found instanceof Error) throw found;
    return [...found];
  }
  async labelledBy(_repo: string, issue: number): Promise<LabelledBy | undefined> {
    this.trace.push("labelledBy");
    const found = this.labelledBys.get(issue);
    if (found instanceof Error) throw found;
    return found;
  }
  /** What `bodyEditedAt` answers per issue (#177). No entry is "never edited"; an Error is thrown. */
  readonly editedAts = new Map<number, string | null | Error>();
  async bodyEditedAt(_repo: string, issue: number): Promise<string | null> {
    this.trace.push("bodyEditedAt");
    const found = this.editedAts.get(issue) ?? null;
    if (found instanceof Error) throw found;
    return found;
  }
  /** What `changedFiles` answers per PR (#177). No entry is a PR that changes one ordinary file. */
  readonly files = new Map<number, string[] | undefined | Error>();
  async changedFiles(_repo: string, pr: number): Promise<string[] | undefined> {
    this.trace.push("changedFiles");
    const found = this.files.has(pr) ? this.files.get(pr) : ["src/app.ts"];
    if (found instanceof Error) throw found;
    return found === undefined ? undefined : [...found];
  }
  /** Whether each issue is open, as `issueOpen` answers (#107). No entry throws, like a read that failed; an Error is thrown. */
  readonly issuesOpen = new Map<number, boolean | Error>();
  /** The issues `issueOpen` was asked about, in order. */
  readonly openAsked: number[] = [];
  async issueOpen(_repo: string, issue: number): Promise<boolean> {
    this.trace.push("issueOpen");
    this.openAsked.push(issue);
    const found = this.issuesOpen.get(issue);
    if (found === undefined) throw new Error(`no state for issue ${issue}`);
    if (found instanceof Error) throw found;
    return found;
  }
  private takeFailure(kind: keyof FakeTracker["failNext"]): void {
    const error = this.failNext[kind];
    if (error === undefined) return;
    delete this.failNext[kind];
    throw error;
  }
  async comment(_repo: string, number: number, body: string): Promise<number> {
    this.writes.push("comment");
    this.takeFailure("comment");
    this.comments.push({ number, body });
    const id = this.nextId++;
    this.commentIds.push(id);
    this.takeFailure("commentLost");
    return id;
  }
  async findFindingsList(): Promise<number | undefined> {
    this.trace.push("findFindingsList");
    this.takeFailure("findList");
    return this.lists.filter((list) => list.open).map((list) => list.number).sort((a, b) => a - b)[0];
  }
  async findMovedComment(_repo: string, issue: number, pr: number): Promise<number | undefined> {
    this.trace.push("findMovedComment");
    this.takeFailure("findMoved");
    const index = this.comments.findIndex((comment) => comment.number === issue && comment.body.split("\n").includes(`<!-- krispy:moved pr=${pr} -->`));
    return index === -1 ? undefined : this.commentIds[index];
  }
  async addLabel(_repo: string, number: number, label: string): Promise<void> {
    this.writes.push("label");
    this.labels.push({ number, label });
  }
  async openIssue(_repo: string, title: string, body: string): Promise<number> {
    if (isDigestBody(body)) {
      await this.digestCall("openIssue");
      this.digest = { issue: this.nextIssueNumber++, body };
      return this.digest.issue;
    }
    this.writes.push("issue");
    this.takeFailure("issue");
    const number = this.nextIssueNumber++;
    this.openedIssues.push({ number, title, body });
    this.lists.push({ number, open: true });
    this.takeFailure("issueLost");
    return number;
  }
  async findOpenedIssue(_repo: string, pr: number): Promise<number | undefined> {
    this.trace.push("findOpenedIssue");
    this.takeFailure("find");
    return this.existingIssues.get(pr);
  }
  /** The digest issue as GitHub would show it (#175): `openIssue` makes it, `editIssueBody` changes its body. */
  digest: { issue: number; body: string } | undefined;
  /** Every digest call, in order. `openIssue` of a digest issue is listed too. */
  readonly digestCalls: string[] = [];
  /** When set, every digest call answers with it: a rejected promise, or one that never settles. */
  digestFailure: (() => Promise<never>) | undefined;
  private async digestCall(name: string): Promise<void> {
    this.digestCalls.push(name);
    if (this.digestFailure !== undefined) await this.digestFailure();
  }
  async findDigest(): Promise<{ issue: number; body: string } | undefined> {
    await this.digestCall("findDigest");
    return this.digest === undefined ? undefined : { ...this.digest };
  }
  async editIssueBody(_repo: string, issue: number, body: string): Promise<void> {
    await this.digestCall("editIssueBody");
    if (this.digest?.issue !== issue) throw Object.assign(new Error("not found"), { status: 404 });
    this.digest = { issue, body };
  }
  async issueSummary(_repo: string, issue: number): Promise<{ title: string; open: boolean }> {
    await this.digestCall("issueSummary");
    return { title: `Ticket ${issue}`, open: this.states.get(issue)?.open ?? true };
  }
  async mergedPull(): Promise<{ number: number; body: string } | undefined> {
    await this.digestCall("mergedPull");
    return undefined;
  }
  async replyToThread(_repo: string, pr: number, commentId: number, body: string): Promise<void> {
    this.writes.push("reply");
    if (this.failNext.reply !== undefined) {
      const error = this.failNext.reply;
      delete this.failNext.reply;
      throw error;
    }
    this.threadReplies.push({ pr, commentId, body });
  }
  async resolveThread(_repo: string, threadId: string): Promise<void> {
    this.writes.push("resolve");
    if (this.failNext.resolve !== undefined) {
      const error = this.failNext.resolve;
      delete this.failNext.resolve;
      throw error;
    }
    this.resolvedThreads.push(threadId);
    // What GitHub would say on the next read.
    for (const state of this.states.values()) {
      const pr = state.pr;
      if (pr?.openThreads === undefined || !pr.openThreads.some((thread) => thread.id === threadId)) continue;
      pr.openThreads = pr.openThreads.filter((thread) => thread.id !== threadId);
      pr.unresolvedThreads = pr.openThreads.length;
    }
  }
  async merge(_repo: string, number: number, options: MergeOptions): Promise<MergeResult> {
    this.writes.push("merge");
    this.merges.push({ number, options });
    await this.onMerge?.();
    const reply = this.mergeReplies.shift() ?? { merged: true, commitSha: "e".repeat(40) };
    if (reply instanceof Error) throw reply;
    return reply;
  }
}

export class MemoryLedger implements Ledger {
  readonly runs: RunRecord[] = [];
  /** Records the launcher doesn't know (#116): in the file, in no decision. A test sets them. */
  readonly unknown: UnknownRun[] = [];
  constructor(private readonly trace: string[]) {}
  async load(): Promise<RunRecord[]> {
    this.trace.push("ledger.load");
    return structuredClone(this.runs);
  }
  async loadAll(): Promise<{ runs: RunRecord[]; unknown: UnknownRun[] }> {
    this.trace.push("ledger.load");
    return { runs: structuredClone(this.runs), unknown: structuredClone(this.unknown) };
  }
  async append(record: RunRecord): Promise<void> {
    this.trace.push(`ledger.append ${record.command}`);
    this.runs.push(structuredClone(record));
  }
}

/**
 * The store of active claims in memory, shared by launchers in a test the way a file is shared by launchers over one
 * state dir. A claim is checked against the file's schema, so a shape the real store would refuse fails here too.
 */
export class MemoryActiveStore implements ActiveStore {
  claims: Claim[] = [];
  /** Receives one line per write, so a test can see the order against the runner and the ledger. */
  trace: string[] | undefined;
  /** The next write of that kind rejects with this, once. */
  readonly failNext: { claim?: Error; replace?: Error; finish?: Error; list?: Error } = {};
  constructor(trace?: string[]) {
    this.trace = trace;
  }
  private fail(kind: "claim" | "replace" | "finish" | "list"): void {
    const error = this.failNext[kind];
    if (error === undefined) return;
    delete this.failNext[kind];
    throw error;
  }
  /** Claims the launcher doesn't know (#116): in the file, never run. A test sets them. */
  unknown: UnknownClaim[] = [];
  async list(): Promise<Claim[]> {
    this.fail("list");
    return structuredClone(this.claims);
  }
  async listAll(): Promise<{ claims: Claim[]; unknown: UnknownClaim[] }> {
    this.fail("list");
    return { claims: structuredClone(this.claims), unknown: structuredClone(this.unknown) };
  }
  async claim(claim: Claim): Promise<boolean> {
    this.fail("claim");
    const next = checkClaim(claim);
    if ([...this.claims, ...this.unknown].some((held) => held.key === next.key || held.runId === next.runId)) return false;
    this.trace?.push(`active.claim ${next.command}`);
    this.claims.push(structuredClone(next));
    return true;
  }
  async replace(runId: string, claim: Claim): Promise<void> {
    this.fail("replace");
    const next = checkClaim(claim);
    const index = this.claims.findIndex((held) => held.runId === runId);
    if (index === -1) throw new Error("there is no such claim to replace");
    this.trace?.push(`active.replace ${next.state}`);
    this.claims[index] = structuredClone(next);
  }
  async finish(runId: string): Promise<void> {
    this.fail("finish");
    if (!this.claims.some((held) => held.runId === runId)) return;
    this.trace?.push("active.finish");
    this.claims = this.claims.filter((held) => held.runId !== runId);
  }
}

export type Reply = Partial<RunResult> | ((request: RunRequest, signal: AbortSignal) => Promise<RunResult>);

export class FakeRunner implements Runner {
  readonly requests: RunRequest[] = [];
  readonly replies = new Map<string, Reply>();
  /** Reported to `onProcess` before each run's reply, when set. */
  process: ProcessRef | undefined;
  /** What `stopLeftover` answers. */
  leftover: LeftoverResult = "gone";
  /** The processes `stopLeftover` was asked about. */
  readonly leftovers: ProcessRef[] = [];
  running = 0;
  peak = 0;
  constructor(private readonly trace: string[]) {}
  async stopLeftover(process: ProcessRef): Promise<LeftoverResult> {
    this.trace.push("stopLeftover");
    this.leftovers.push(process);
    return this.leftover;
  }
  async run(request: RunRequest, signal: AbortSignal, hooks?: RunHooks): Promise<RunResult> {
    this.trace.push(`run ${request.command}`);
    this.requests.push(request);
    this.running++;
    this.peak = Math.max(this.peak, this.running);
    try {
      if (this.process !== undefined) await hooks?.onProcess?.(this.process);
      const reply = this.replies.get(request.command) ?? {};
      if (typeof reply === "function") return await reply(request, signal);
      return { outcome: "done", marker: null, sessionId: null, commentIds: [], durationMs: 1, ...reply };
    } finally {
      this.running--;
    }
  }
}

export class FakeNotifier implements Notifier {
  readonly sent: Notification[] = [];
  /** What each notification answers after it is noted. */
  reply: () => Promise<void> = () => Promise.resolve();
  notify(notification: Notification): Promise<void> {
    this.sent.push(notification);
    return this.reply();
  }
  kinds(): NotifyKind[] {
    return this.sent.map((notification) => notification.kind);
  }
}

export function gate():{ promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}
