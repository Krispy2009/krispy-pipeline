import type { EventSource, LauncherEvent } from "../events.js";
import type { Ledger } from "../ledger.js";
import type { Runner, RunRequest, RunResult } from "../runner.js";
import type { RunRecord, TicketState } from "../state.js";
import type { MergeOptions, MergeResult, Tracker } from "../tracker.js";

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
  readonly labels: { number: number; label: string }[] = [];
  readonly writes: string[] = [];
  readonly merges: { number: number; options: MergeOptions }[] = [];
  /** What the next merges answer, in order; a merge with none left goes through. */
  readonly mergeReplies: (MergeResult | Error)[] = [];
  /** Called on each merge before it answers, e.g. to let a test hold it open. */
  onMerge: (() => Promise<void>) | undefined;
  /** PR number → the issue its head branch names: a comment typed on a PR's conversation carries the PR's number (#63). */
  readonly prIssues = new Map<number, number>();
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
  async comment(_repo: string, number: number, body: string): Promise<number> {
    this.writes.push("comment");
    this.comments.push({ number, body });
    return this.nextId++;
  }
  async addLabel(_repo: string, number: number, label: string): Promise<void> {
    this.writes.push("label");
    this.labels.push({ number, label });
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

export type Reply = Partial<RunResult> | ((request: RunRequest, signal: AbortSignal) => Promise<RunResult>);

export class FakeRunner implements Runner {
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

export function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}
