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
  /** When the comment was posted (ISO), when GitHub said. The sweep (#65) reads it to tell a ticket that is idle from one that just changed. */
  createdAt?: string;
  /**
   * The 👍 (`+1`) reactions on the comment, read only for comments that carry a plan marker (#50). Absent means they
   * weren't read, which never counts as "none was added" for a decision that needs one.
   */
  reactions?: ReactionState[];
}

/** One reaction on a comment. Its ID is new every time a person adds it, so a removed and re-added 👍 is a different one. */
export interface ReactionState {
  id: number;
  userId: number;
  /** GitHub's name for it: `+1` is 👍. */
  content: string;
}

/** A PR review. `commitId` is the commit it was left on. */
export interface ReviewState {
  id: number;
  authorId: number;
  commitId: string;
  body: string;
}

/**
 * Whether the PR's head can be merged into its base without a conflict (#66). `unknown` is "GitHub hasn't worked it out
 * yet" or "it couldn't be read": it is looked at again next time and is never taken for either answer.
 */
export type ConflictState = "none" | "conflicting" | "unknown";

/**
 * An unresolved review thread, with who it belongs to (#85). `reviewId` is the review its first comment is part of, as
 * GitHub says, and is what `decide()` matches against the ledger's verdict reviews: the author's ID alone can't tell a
 * person's thread from the reviewer's in BYO-token mode. A thread whose first comment or review can't be read has neither,
 * so it counts as a person's and is never worked, resolved or ticketed.
 */
export interface OpenThread {
  /** GitHub's node ID, what a resolve call names. */
  id: string;
  /** The first comment's ID, which a reply goes to. */
  commentId?: number;
  reviewId?: number;
  /** A link the launcher built from the repo, the PR number and the comment ID: never from any text. */
  url?: string;
  /** The first comment is a `[non-blocking]` finding marked as belonging outside the PR (#176). Its text isn't kept. */
  outOfScope?: true;
}

/** A thread the launcher may work: one that belongs to a verdict review in the ledger. */
export interface ReviewerThread {
  id: string;
  commentId: number;
  url: string;
  outOfScope?: true;
}

export interface PrState {
  number: number;
  open: boolean;
  headSha: string;
  /** The head branch name (`krispy/<issue>-…`). `fix` and `sync` work on it. */
  headRef: string;
  checks: ChecksState;
  /** Whether the head conflicts with its base branch (#66). */
  conflict: ConflictState;
  /**
   * The tip of the PR's base branch, read only while `conflict` isn't `none` (#66). It names the other half of the pair a
   * `sync` is tried for: the same head and the same base are never synced twice by themselves. Absent when it couldn't be
   * read, and then a conflict is `unknown`.
   */
  baseSha?: string;
  /** Oldest first. */
  reviews: ReviewState[];
  /**
   * How many review threads are unresolved. `undefined` when they couldn't all be read, which never counts as none
   * (ADR 0010 condition 3).
   */
  unresolvedThreads: number | undefined;
  /** The unresolved threads themselves (#85). Present exactly when `unresolvedThreads` is, and as many as it counts. */
  openThreads?: OpenThread[];
  /**
   * The PR's conversation comments, oldest first (#63): where a `/retry` or `/answer` typed on the PR is read from. Kept
   * apart from `TicketState.comments`, because the plan, `/approve` and `/stop` rules depend on that list being the
   * issue's, in the order it was posted. Absent means they weren't read, which never counts as "none".
   */
  comments?: CommentState[];
}

export interface TicketState {
  issue: number;
  open: boolean;
  labels: string[];
  /** `bodyHash()` of the issue body as it is now, so an edit after the plan was written can be noticed (ADR 0010). */
  bodyHash: string;
  /**
   * The issue body as it is now (#107). Untrusted text: the sweep reads only the `#N` of its `## Blockers` section from it.
   * Absent when the tracker didn't give it.
   */
  body?: string;
  /** Issue comments, oldest first. Position is the order they were posted in. */
  comments: CommentState[];
  /** The ticket's open or closed pipeline PR, if there is one. */
  pr?: PrState;
  /** Read only for a project with `autoApprove` whose label is on the issue (#177). Absent otherwise. */
  autoApprove?: AutoApproveFacts;
}

/** What a label approval is judged on (#177), read by `readTicket()`. */
export interface AutoApproveFacts {
  /** A read failed. Nothing is approved or handed back on such facts: it is looked at again later. */
  unreadable?: true;
  /** Who added the label last, and when. Absent when the tracker can't say, which approves nothing. */
  labelledBy?: { actorId: number; at: string };
  /** When the issue body was last edited, `null` when it never was. */
  bodyEditedAt?: string | null;
  /** The open PR's changed paths at `sha`. `files` absent means the list wasn't complete. */
  changes?: { sha: string; files?: string[] };
}

/**
 * `handback` and `merge` aren't runs of Claude: they are the launcher's own steps, recorded so neither happens twice. A
 * plan-round handback has no `headSha`; a PR handback has one. `ready` is no longer written (#37 replaced it with
 * `merge`); an old ledger may still hold it, and a head it names stays with the human.
 *
 * `remind` (#57) is the one-time reminder that a plan wasn't posted by a launcher run. It is its own command, not a
 * `handback`, so the "plan rounds ran out" and "reviews ran out" checks, which look for a handback, never see it.
 *
 * `reply` (#63) is the one-time answer to a `/retry` or `/answer` that started nothing (nothing to retry, no open
 * question, a PR already open, ...). It is its own command for the same reason as `remind`. Its `retryCommentId` is the
 * command comment it answered, so an edit to that comment can't be answered twice. A comment that only looks like a
 * mistyped command (`/approve.`, #87) gets a `reply` too, recorded the same way.
 *
 * `sync` (#66) merges the default branch into a PR whose head conflicts with it. It is a Claude run like `fix`, on the PR's
 * head branch, and it always leads to a new review.
 *
 * `followup` (#85, #176) is the launcher's own record of moving the review findings an approved PR still has open to the
 * project's rolling list (before #176, to a ticket of their own). A record without `followUp.issue` says "about to move",
 * written before anything is posted; one with it says "moved". It is its own command so no check that looks for a
 * hand-back or a run ever sees it.
 *
 * `preview` (#96) is the launcher's own record of one preview attempt for a PR head: the screenshots and phone update comment,
 * if it posted one, in `commentIds`, and the head in `headSha`. `done` or `failed`, never `cancelled`: one record per head ends
 * the attempt, and a failed one never holds up the merge. Its own command, so no check for a run or a hand-back sees it.
 */
export type RunCommand = "pickup" | "build" | "review" | "fix" | "sync" | "merge" | "handback" | "ready" | "remind" | "reply" | "followup" | "preview";

/** What a `followup` record holds (#85). */
export interface FollowUpRecord {
  pr: number;
  /** The node IDs of the threads the ticket covers. */
  threads: string[];
  /** The issue the threads are moved to, once it is done. */
  issue?: number;
  /**
   * The findings go to the project's rolling list (#176). Absent on a record from before that, whose issue is a ticket of
   * its own for this PR.
   */
  list?: true;
}
export type RunOutcome = "done" | "question" | "failed" | "timeout" | "cancelled";

/**
 * Why a run ended `failed` (#74): a closed list, so a reason can cross from the runner to `decide()` without any text
 * going with it. The runner picks the code; `decide()` turns it into fixed sentences.
 * - `branch-in-the-way`: the clone has a local branch the run won't take over;
 * - `workspace`: the copy of the repo couldn't be prepared (a failed fetch, a missing branch, a full disk);
 * - `no-token`: the GitHub token couldn't be read;
 * - `setup`: the project's settings on the launcher machine need fixing;
 * - `setup-command` (#76): one of the project's `setup` commands failed, so Claude Code wasn't started;
 * - `could-not-start`: Claude Code couldn't be started;
 * - `usage-limit`: Claude Code hit its usage limit;
 * - `crashed`: Claude Code stopped with an error or without a final result;
 * - `no-result`: a `pickup` or `build` ended cleanly, but without the marker that says what it produced;
 * - `tool-refused` (#104): the run was refused a command or tool, because its project doesn't allow it or the launcher
 *   always denies it (#145), and didn't end `done`, except a `pickup` that asked a question (#165).
 */
export const FAILURE_CODES = [
  "branch-in-the-way",
  "workspace",
  "no-token",
  "setup",
  "setup-command",
  "could-not-start",
  "usage-limit",
  "crashed",
  "no-result",
  "tool-refused",
] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

/**
 * What a `handback` record was about (#122), a closed list so no one has to read it out of an ID string:
 * - `failed-run`, `question-unposted`, `interrupted`: a run that failed or timed out, asked a question that never reached the
 *   ticket, or was cut off twice. Told once per run, so the run's ID is in `failedRunId`;
 * - `plan-rounds`: the plan rounds ran out;
 * - `reviews-used`: the agent reviews ran out (ADR 0009);
 * - `merge-gate`: an approved, green head fails a merge condition a person has to settle;
 * - `no-verdict`: a review of the head left no verdict that counts;
 * - `fix-no-push`: a fix of a head with findings pushed nothing;
 * - `checks-failing`, `checks-stuck`: an approved head whose checks fail, or stay pending for over an hour;
 * - `conflict-no-reviews`, `conflict-left`: a conflicting PR with no review left to check a `sync`, or one a `sync` left
 *   conflicting;
 * - `followup-failed`, `followup-new`: the findings couldn't be moved, or threads opened after they were;
 * - `phone-check` (#100): the merge of an approved head waits for a person to comment `/checked` on the PR;
 * - `hold-paths` (#177): the merge of an auto-approved head that changes held paths waits for `/approve` on the PR.
 */
export const HANDBACK_KINDS = [
  "failed-run",
  "question-unposted",
  "plan-rounds",
  "reviews-used",
  "merge-gate",
  "no-verdict",
  "fix-no-push",
  "checks-failing",
  "checks-stuck",
  "conflict-no-reviews",
  "conflict-left",
  "followup-failed",
  "followup-new",
  "interrupted",
  "phone-check",
  "hold-paths",
] as const;
export type HandbackKind = (typeof HANDBACK_KINDS)[number];

/**
 * What a hand-back is about (#122): its kind, and the PR, head and base where that kind has them. The head and base are
 * here and not in `RunRecord.headSha`, because most kinds deliberately carry no top-level head: other checks look at it.
 */
export interface HandbackSubject {
  kind: HandbackKind;
  pr?: number;
  headSha?: string;
  baseSha?: string;
}

/**
 * What a `[blocking]` review finding is about (#190), a closed list the reviewer picks from. Only counts per kind are
 * kept, never a finding's text. The order is the one the reviewer's instructions and the stats use for a tie.
 */
export const BLOCKING_KINDS = ["failing-check", "acceptance-not-met", "bug", "missing-test", "docs", "scope", "other"] as const;
export type BlockingKind = (typeof BLOCKING_KINDS)[number];
export type BlockingCounts = Partial<Record<BlockingKind, number>>;

/** Token counts Claude Code reported for a run. A count it didn't report is absent, not zero. */
export interface RunTokens {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** One entry of the run ledger (`runs.json`, #14). */
export interface RunRecord {
  /** Lowercased `owner/name`, as on events. */
  repo: string;
  issue: number;
  command: RunCommand;
  outcome: RunOutcome;
  /** The command comment the run was started from. A comment listed here has been acted on and never counts again. */
  triggerCommentId?: number;
  /**
   * The 👍 reaction a `build` was approved by, in place of a `/approve` comment (#50). Like `triggerCommentId`, a
   * reaction listed here has been acted on and never starts another build.
   */
  triggerReactionId?: number;
  /** On a `build` the auto-approval label approved (#177): there is no comment or 👍 to record. */
  approvedBy?: "label";
  /**
   * The `/retry` or `/answer` comment a step was restarted by, or that a `reply` answered, a mistyped command included
   * (#63, #87). It is separate from
   * `triggerCommentId` on purpose: a restarted `build` keeps the original `/approve` (or 👍) there, which the merge gate
   * reads (ADR 0010 condition 6). A comment listed in either field has been acted on and never counts again.
   */
  retryCommentId?: number;
  /**
   * The `/answer` comments the run was given to read, oldest first (#63). The prompt carries these IDs and never their
   * text. A restarted run starts from the beginning, so each run is handed every answer so far, not only the last.
   */
  answerCommentIds?: number[];
  /**
   * On a `pickup`: the newest issue comment when the run was decided (#63). A `/stop` after it, and not one before it,
   * blocks a `/retry` of this run, so a `/stop` from before a relabel doesn't. Absent when there was none.
   */
  seenCommentId?: number;
  /**
   * The run this record ends (#64): the `runId` of the claim in the active store. A claim whose `runId` is on a record
   * here (other than a `cancelled` one) is finished work and is dropped, never run again.
   */
  runId?: string;
  /** Comments and reviews the run created. A verdict is trusted only if its ID is listed here (ADR 0003). */
  commentIds: number[];
  /** The Claude session the run used, so a later run can resume it (see `sessionToResume`). */
  sessionId?: string;
  /** The plan a `pickup` produced or a `build` was approved for. */
  planId?: string;
  /** The PR head a `review`, `fix`, `sync`, `merge` or PR `handback` was for. A `merge` names the approved head it merged. */
  headSha?: string;
  /**
   * On a `sync` (#66): the tip of the base branch when it was decided. With `headSha` it is the pair the sync was tried
   * for, so the same pair never gets a second automatic `sync`.
   */
  baseSha?: string;
  /**
   * On a `handback` that told a person a run failed, timed out, or asked a question it never posted (#54, #62): the ID
   * of the `run-finished` event for that run. The name is from the first use and stays, because existing ledgers hold
   * it. It makes the comment once per run, and marks the handback as not one of the "rounds ran out" or "reviews ran
   * out" hand-overs that other decisions look for.
   *
   * Since #81 it also names what a PR hand-back was about, so one kind never hides another: `checks-failing:<pr>:<head>`,
   * `fix-no-push:<pr>:<head>`, `no-verdict:<pr>:<head>` and `reviews-used` (the last two also carry `headSha`). A PR
   * hand-back from before that, with a `headSha` and no `failedRunId`, is sorted by the `review` runs of its head.
   */
  failedRunId?: string;
  /**
   * On a `handback` (#122): what it was about. Every hand-back written from #122 on has it; an older one doesn't, and is
   * read through the fallback in `handback.ts`. `failedRunId` is still written beside it (a real run ID for the three run
   * kinds, the old marker for the rest) so a launcher without this field dedupes as before.
   */
  handback?: HandbackSubject;
  /**
   * Why a run ended `failed` (#74), from a closed list. Absent on a run that didn't fail, and on one that failed before
   * this field existed or for a reason the runner couldn't name. A launcher that doesn't know a code keeps the record
   * and leaves it out of every decision (#116, see `ledger.ts`).
   */
  failureCode?: FailureCode;
  /**
   * On a `pickup`: `bodyHash()` of the issue body the plan was written from. Set only when the body was the same before
   * and after the run, so a plan written while the body changed never counts as written from it.
   */
  bodyHash?: string;
  /**
   * On a `pickup` the sweep started because every blocker of a blocked ticket had closed (#107). A blocked run that carries
   * it never wakes the sweep again: at most one automatic plan per blocked run.
   */
  unblocked?: true;
  /**
   * On a `fix` the launcher started because an approved head's checks were failing (#112, ADR 0013): `checks`. It tells that
   * fix apart from one for a `changes` verdict or for the reviewer's open threads, so each is owed separately. Absent on
   * every other record.
   */
  reason?: "checks";
  /**
   * The run was the launcher's one try by itself after a failure that may pass (#110, ADR 0014). A step with such a
   * record never gets another. Kept on a `cancelled` one too, so a second try that was cut off is still the second try.
   */
  autoRetry?: true;
  /**
   * On a `build` or `fix` that ended `failed` or `timeout`: its unpushed edits were saved for the next run (#124), so the
   * hand-back says they were kept. Absent otherwise.
   */
  editsKept?: true;
  /**
   * On a `review` (#190): the blocking findings of its verdict review, per kind. Absent means not recorded (no line, a
   * malformed one, or an older run), never zero. No decision reads it; `pnpm stats` does.
   */
  blocking?: BlockingCounts;
  /**
   * On a `preview` that ended `done`: whether it asked for a phone check (#100). Absent on a failed preview and on one from
   * before this field, and then nobody knows whether a check is needed.
   */
  phoneCheck?: boolean;
  /** On a `merge` that went through: the merge commit GitHub made. */
  mergeCommitSha?: string;
  /** On a `followup` (#85). */
  followUp?: FollowUpRecord;
  /**
   * What Claude Code reported at the end of the run (#39). Each is absent when the run reported nothing valid for it
   * (a run that was stopped, timed out or crashed has none): absent means unknown, never zero or free.
   */
  costUsd?: number;
  numTurns?: number;
  tokens?: RunTokens;
  /**
   * The model the step's work ran on (#119): the project's choice or the default, a short name or ID. For a `review`, the
   * reviewer helper's. Absent on a run from before this field, and on one a runner didn't report it for.
   */
  model?: string;
  /** ISO times the launcher started and finished the run, for the log and for people reading `runs.json`. */
  startedAt?: string;
  finishedAt?: string;
}

export type History = readonly RunRecord[];

/**
 * A process a runner started, as the launcher keeps it in a claim (#64): the process group the run leads, and an
 * identity only the runner that made it can read. The identity is what tells the run from a different process that was
 * given the same number later, so a stale group ID is never killed.
 */
export interface ProcessRef {
  pgid: number;
  identity: string;
}

/**
 * A step the launcher has taken on and not yet recorded (#64): "this is mine". It is written when the step is queued,
 * updated when it starts, and removed once the ledger holds the run's record. It is not a ledger record and never
 * counts as a finished run: nothing that reads the ledger sees it. Data only, no GitHub text and no token.
 *
 * `state` says how far the step got: `queued` (waiting), or `running` (the runner had been started, so the step may have
 * done something). `attempt` is 1 for a first run and 2 for the one retry after an interruption.
 */
export interface Claim {
  /** Unique per attempt. The ledger record that ends the attempt carries it too. */
  runId: string;
  /** Names the step; two claims never share one, which is what keeps a repeated doorbell from starting it twice. */
  key: string;
  repo: string;
  issue: number;
  command: "pickup" | "build" | "review" | "fix" | "sync";
  state: "queued" | "running";
  attempt: number;
  /** True when this claim replaced the claim of an earlier run of the same step (a clean stop): something may have run. */
  resumed?: boolean;
  /** The machine that claimed it. Unused today; it is what a shared store would need to say whose it is. */
  machine: string;
  queuedAt: string;
  startedAt?: string;
  /** What the step was decided from, as `Decision` carries it. IDs only. */
  triggerCommentId?: number;
  triggerReactionId?: number;
  /** `build`: approved by the auto-approval label (#177). */
  approvedBy?: "label";
  retryCommentId?: number;
  answerCommentIds?: number[];
  /** `pickup`: the newest issue comment when it was decided, so a `/stop` before it can be told from one after. */
  seenCommentId?: number;
  /** `pickup` started by the sweep because the ticket's blockers had closed (#107). */
  unblocked?: true;
  /** `fix` for failing checks (#112). */
  reason?: "checks";
  /** The launcher's one try by itself after a failure that may pass (#110). */
  autoRetry?: true;
  planId?: string;
  pr?: number;
  headSha?: string;
  /** `sync`: the base branch's tip when it was decided (#66). */
  baseSha?: string;
  /** Set once the runner reported its process. */
  process?: ProcessRef;
}
