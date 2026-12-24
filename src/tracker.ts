import type { LauncherEvent } from "./events.js";
import type { TicketState } from "./state.js";

/**
 * Where tickets live (ADR 0008). The launcher reads a ticket's current state and posts to it only through this
 * interface, so GitHub-specific code stays behind it. No GitHub types here.
 *
 * Everything it returns is untrusted data: who wrote a comment is a numeric ID, and what a comment says is text.
 * Writes are limited to what the launcher itself does: a comment, a label, its own merge step (ADR 0010), the list of
 * left-over findings with the replies and resolves that go with it (#85, #176), and the digest issue it creates and edits the body of
 * (#175, ADR 0019). Agents
 * never get a `Tracker`, so they never get `merge`. Nothing here closes an issue: `Closes #N` on the merge does that.
 */
export interface Tracker {
  /**
   * The ticket (issue number) an event is about, or `undefined` when it isn't about a pipeline ticket. Events about
   * issues name it directly; a PR event is mapped through the PR's `krispy/<issue>-…` head branch.
   */
  ticketFor(repo: string, event: LauncherEvent): Promise<number | undefined>;
  /** The ticket as it stands now: comments as edited, the pipeline PR with its head, reviews and checks. */
  read(repo: string, issue: number): Promise<TicketState>;
  /**
   * The tickets the sweep looks at (#65), read-only: the open issues that carry `label`, and the issues that an open
   * pipeline PR belongs to. Each number once, smallest first. A ticket nobody has labelled and no PR names isn't listed.
   */
  openTickets(repo: string, label: string): Promise<number[]>;
  /**
   * Who added `label` to the issue last, and when (#65): the numeric ID of the actor and the time GitHub gives, from the
   * issue's own events. `TicketState.labels` holds names only, so this is the one way to tell whether an allowlisted ID
   * started the work (ADR 0003). `undefined` when the label was never added or its actor can't be read, and never an
   * older entry in its place: a label whose author isn't known starts nothing.
   */
  labelledBy(repo: string, issue: number, label: string): Promise<LabelledBy | undefined>;
  /**
   * When the issue's body was last edited (#177), read-only: an ISO time, or `null` when it never was. Throws when it
   * couldn't be read, so an unknown edit time is never taken for "not edited".
   */
  bodyEditedAt(repo: string, issue: number): Promise<string | null>;
  /**
   * Every path PR `pr` changes at head `sha` (#177), read-only, a rename under both its old and its new name. `undefined`
   * when the list can't be known to be complete: the head is no longer `sha`, the count doesn't match, or the PR changes
   * more files than the tracker lists. Throws when it couldn't be read.
   */
  changedFiles(repo: string, pr: number, sha: string): Promise<string[] | undefined>;
  /**
   * Whether issue `issue` of the same repo is open (#107), read-only: what the sweep asks about each blocker a ticket names.
   * A number that is a PR is answered the same way, and one that doesn't exist throws. Throws when it couldn't be read, so a
   * blocker whose state isn't known is never taken for closed.
   */
  issueOpen(repo: string, issue: number): Promise<boolean>;
  /** Posts a comment on an issue or PR and returns its ID. */
  comment(repo: string, number: number, body: string): Promise<number>;
  addLabel(repo: string, number: number, label: string): Promise<void>;
  /**
   * Creates an issue with no labels, so nothing starts on it by itself, and returns its number. The launcher's own write:
   * the rolling list of findings approved PRs left open (#85, #176), in fixed words (ADR 0003), and the digest issue
   * (#175), which also shows titles and PR text made harmless (ADR 0019).
   */
  openIssue(repo: string, title: string, body: string): Promise<number>;
  /**
   * The follow-up ticket already opened for `pr`, if there is one (#85): an issue whose body has the follow-up marker for
   * that PR and whose author is the token's own numeric user ID. Used after a launcher died or an answer was lost, so a
   * second ticket is never created. `undefined` means none was found, and the caller never creates one then.
   */
  findOpenedIssue(repo: string, pr: number): Promise<number | undefined>;
  /**
   * The repo's open rolling list of findings (#176): its author is the token's own numeric user ID and the last line of
   * its body is the findings marker. The lowest number if there are several. `undefined` means there is no open one.
   * Throws when it couldn't look at every open issue, so a second one is never created on a guess.
   */
  findFindingsList(repo: string): Promise<number | undefined>;
  /**
   * The ID of the comment on `issue` that already lists `pr`'s findings (#176), if there is one: by the token's own numeric
   * user ID, with the PR's marker as a whole line.
   */
  findMovedComment(repo: string, issue: number, pr: number): Promise<number | undefined>;
  /**
   * The repo's digest issue (#175), open or closed: its author is the token's own numeric user ID and the last line of its
   * body is the digest marker. `undefined` means there is none. Throws when it couldn't look at every issue, so one is
   * never created on a guess.
   */
  findDigest(repo: string): Promise<DigestIssue | undefined>;
  /** Replaces the body of an issue, and nothing else about it (#175). Only ever called with the digest issue. */
  editIssueBody(repo: string, issue: number, body: string): Promise<void>;
  /** An issue's title and whether it is open (#175). The title is untrusted text. */
  issueSummary(repo: string, issue: number): Promise<{ title: string; open: boolean }>;
  /**
   * The pipeline PR of ticket `issue` that commit `commitSha` came from (#175), or `undefined` when there is none. The
   * body is untrusted text.
   */
  mergedPull(repo: string, issue: number, commitSha: string): Promise<{ number: number; body: string } | undefined>;
  /** Replies in a review thread, to its first comment (#85). */
  replyToThread(repo: string, pr: number, commentId: number, body: string): Promise<void>;
  /** Resolves a review thread by its node ID and checks GitHub says it is resolved. Throws if it isn't (#85). */
  resolveThread(repo: string, threadId: string): Promise<void>;
  /**
   * The launcher's merge step (ADR 0010): marks a draft ready, then merges with `sha` pinned to the approved head, so a
   * push since the approval makes the tracker refuse. Never resends a merge itself. Resolves with a refusal rather than
   * throwing; a refusal that passes by itself says so with `retryable` (#114).
   */
  merge(repo: string, pr: number, options: MergeOptions): Promise<MergeResult>;
}

export interface DigestIssue {
  issue: number;
  body: string;
}

/** The last time the trigger label was added to an issue (#65). `name` and `at` are as the tracker reports them. */
export interface LabelledBy {
  name: string;
  actorId: number;
  at: string;
}

export interface MergeOptions {
  /** The approved head. The merge goes through only if this is still the PR's head. */
  sha: string;
  method: "squash" | "merge" | "rebase";
}

/**
 * `retryable` (#114) is set only for a refusal GitHub gives for a moment, when another PR merged just before ("base branch
 * was modified"). It is a hint to the launcher, which decides whether and when to try again; the tracker never resends.
 */
export type MergeResult = { merged: true; commitSha: string } | { merged: false; reason: string; retryable?: true };

/**
 * When a rate limit ends, if `error` is one (#65). Read by shape, as `failureCodeOf` reads a runner's error, so the core
 * doesn't import the GitHub client's error classes: a tracker's rate-limit error has the name `RateLimitedError` and a
 * `resetAt` date. Anything else is `undefined`.
 */
export function rateLimitResetOf(error: unknown): Date | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { name, resetAt } = error as { name?: unknown; resetAt?: unknown };
  return name === "RateLimitedError" && resetAt instanceof Date && Number.isFinite(resetAt.getTime()) ? resetAt : undefined;
}
