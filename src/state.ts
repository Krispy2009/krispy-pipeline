/**
 * What `decide()` is given besides the event. Data only: no I/O and no imports. The `Tracker` builds a `TicketState`
 * by re-reading the ticket (ADR 0008: an event is a doorbell), and the run ledger supplies the `RunRecord`s.
 */

/** Combined status of the required checks on the PR's head. Anything unclear is `unknown`, which never means green. */
export type ChecksState = "green" | "pending" | "failing" | "unknown";

/** An issue comment as it stands now: an edited comment shows its current body, a deleted one is absent. */
export interface CommentState {
  id: number;
  authorId: number;
  body: string;
}

/** A PR review. `commitId` is the commit it was left on. */
export interface ReviewState {
  id: number;
  authorId: number;
  commitId: string;
  body: string;
}

export interface PrState {
  number: number;
  open: boolean;
  headSha: string;
  /** The head branch name (`krispy/<issue>-…`). `fix` works on it. */
  headRef: string;
  checks: ChecksState;
  /** Oldest first. */
  reviews: ReviewState[];
}

export interface TicketState {
  issue: number;
  open: boolean;
  labels: string[];
  /** Issue comments, oldest first. Position is the order they were posted in. */
  comments: CommentState[];
  /** The ticket's open or closed pipeline PR, if there is one. */
  pr?: PrState;
}

/**
 * `handback` isn't a run of Claude: it is the launcher returning the ticket to the human, recorded so the same handback
 * isn't posted twice. A plan-round handback has no `headSha`; a PR-round handback has one.
 */
export type RunCommand = "pickup" | "build" | "review" | "fix" | "ready" | "handback";
export type RunOutcome = "done" | "question" | "failed" | "timeout" | "cancelled";

/** One entry of the run ledger (`runs.json`, #14). */
export interface RunRecord {
  /** Lowercased `owner/name`, as on events. */
  repo: string;
  issue: number;
  command: RunCommand;
  outcome: RunOutcome;
  /** The command comment the run was started from. A comment listed here has been acted on and never counts again. */
  triggerCommentId?: number;
  /** Comments and reviews the run created. A verdict is trusted only if its ID is listed here (ADR 0003). */
  commentIds: number[];
  /** The Claude session the run used, so a later run can resume it (see `sessionToResume`). */
  sessionId?: string;
  /** The plan a `pickup` produced or a `build` was approved for. */
  planId?: string;
  /** The PR head a `review`, `fix`, `ready` or PR-round `handback` was for. */
  headSha?: string;
  /** ISO times the launcher started and finished the run, for the log and for people reading `runs.json`. */
  startedAt?: string;
  finishedAt?: string;
}

export type History = readonly RunRecord[];
