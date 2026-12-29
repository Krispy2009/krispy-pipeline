import { mayPassOnRetry } from "./auto-retry.js";
import { nearMiss, parseCommand, type CommandName } from "./commands.js";
import type { Project } from "./config.js";
import { isDigestBody } from "./digest-marker.js";
import { isFindingsList } from "./follow-up.js";
import type { LauncherEvent } from "./events.js";
import { handbackFields, handedBack, runHandbackFields } from "./handback.js";
import { blockingCounts, lastMarker, parseMarkers, planFit } from "./markers.js";
import { matchesGlob } from "./path-glob.js";
import { isSafeBranchName } from "./runner.js";
import { sameRepoBlockers } from "./ticket.js";
import {
  FAILURE_CODES,
  type BlockingCounts,
  type Claim,
  type FailureCode,
  type FollowUpRecord,
  type HandbackSubject,
  type History,
  type PrState,
  type ReviewerThread,
  type RunCommand,
  type RunOutcome,
  type RunRecord,
  type TicketState,
} from "./state.js";

/**
 * The launcher's brain (ADR 0008): given an event, the ticket's current state and the run ledger, choose the one next
 * step. Pure: no I/O, no `Tracker`, no GitHub client, no clock. Anything this needs comes in as an argument.
 *
 * An event is a doorbell, not the truth. It says what changed, so every check here (who wrote a comment, what it says,
 * which commit is the head, whether a verdict counts) runs against `state`, never the event's payload. Commands count
 * by numeric user ID, verdicts by the run ledger, and each command comment counts once (ADR 0003).
 *
 * `merge` means "the launcher may merge this head" (ADR 0010). `mergeGate()` holds every condition, and the launcher
 * runs it again on a fresh read just before it merges. Deciding is all this file does: it never merges anything itself.
 */

export type Action = "pickup" | "build" | "review" | "fix" | "sync" | "preview" | "merge" | "followup" | "handback" | "remind" | "reply" | "ignore";

export interface Decision {
  action: Action;
  /**
   * One plain sentence for the log and, for `handback`, the comment to the human. For `remind` and `reply`, the whole
   * comment.
   */
  reason: string;
  issue?: number;
  /** `build`: the plan the approval names. */
  planId?: string;
  /**
   * `review`, `fix`, `sync`, `merge` and a PR `handback`: the PR and the head the step is for. `merge` pins this head. A
   * `reply` to a command typed on the PR: the PR, which is where the reply goes.
   */
  pr?: number;
  sha?: string;
  /** `sync` (#66): the tip of the base branch it was decided for. With `sha` it is the pair that is never synced twice. */
  baseSha?: string;
  /**
   * `followup` (#85): the reviewer's threads that are still open and not yet moved to a ticket, and the ticket once it
   * exists (absent when it hasn't been created, or a launcher died before it knew). The launcher reads the PR again and
   * decides again before it writes anything.
   */
  threads?: ReviewerThread[];
  followUpIssue?: number;
  /**
   * The command comment this decision acts on. The ledger records it so an edited copy never fires again. A `reply` to a
   * `/approve` that wasn't built because the issue was edited (#106) carries it too.
   */
  triggerCommentId?: number;
  /**
   * A `/retry` or `/answer` comment (#63): the one a restarted step, or a `reply`, answers. The ledger records it so an
   * edited copy never fires again. It is not `triggerCommentId`: a restarted `build` keeps the original `/approve` there
   * (or its 👍 in `triggerReactionId`), because the merge gate reads the approval from the build record.
   */
  retryCommentId?: number;
  /** A restarted step: the `/answer` comments it is to read, oldest first. IDs only; the text never leaves GitHub. */
  answerCommentIds?: number[];
  /**
   * `build` approved by a 👍: the reaction. The ledger records it so the same reaction never starts a second build. A
   * `reply` to a 👍 that wasn't built because the issue was edited (#106) carries it too.
   */
  triggerReactionId?: number;
  /**
   * `build` approved by the auto-approval label (#177), in place of a comment or a 👍. The ledger records it, and the merge
   * gate then judges the label instead of a person's approval.
   */
  approvedBy?: "label";
  /**
   * A `handback` about a run that failed, timed out, or asked a question that wasn't posted (#54, #62): the
   * `run-finished` event it answers. The ledger records it so the comment is posted once.
   */
  failedRunId?: string;
  /** Every `handback` (#122): what it is about, and the PR, head and base where that applies. The ledger records it. */
  handback?: HandbackSubject;
  /**
   * `handback` about a failed run (#74): the whole comment, in fixed words, when one line isn't enough. `reason` stays the
   * one sentence for the log. Without it the comment is `reason` in the usual hand-back wrapper.
   */
  comment?: string;
  /**
   * A decision the sweep made (#65): how long the ticket had been idle, in milliseconds, so the rescue can be logged with
   * it. Absent when nothing on the ticket carries a time, and on every decision a real event makes.
   */
  idleMs?: number;
  /**
   * `pickup` the sweep started because every blocker of a blocked ticket had closed (#107). The launcher records it on the
   * claim and the run, so a plan that ends blocked again doesn't wake the sweep a second time.
   */
  unblocked?: true;
  /**
   * `fix` for an approved head whose checks are failing (#112, ADR 0013). Not `reason`: that is the log sentence. The launcher
   * records it as `reason: "checks"` on the claim and the run, and the run's prompt gets `checks=failing`.
   */
  fixReason?: "checks";
}

/**
 * A round of the sweep looks at one ticket (#65). Like `RunFinished` it isn't a source event: the launcher feeds it in,
 * no source can send one, and it isn't in the `LauncherEvent` schema. It only says "look at this ticket as it is now";
 * everything is read from `state` and the ledger. `decide()` has no clock, so the time comes in on the event.
 */
export interface Sweep {
  type: "sweep";
  repo: string;
  id: string;
  issue: number;
  /** Milliseconds since the epoch, from the launcher's clock. */
  now: number;
  /**
   * Who added the trigger label last, and when, as the tracker read it from the issue's events. Absent when it couldn't be
   * read (or isn't asked for: a ticket with a PR doesn't need it), and then the sweep starts no plan from the label.
   */
  label?: { name: string; actorId: number; at: string };
  /**
   * Whether each blocker named by `blockersToRead()` is still open (#107), as the tracker read it. Absent when none was
   * asked for or one couldn't be read, and then the sweep starts no plan from a blocked run.
   */
  blockers?: Readonly<Record<number, boolean>>;
}

/** A run ended. Not a source event: the main loop feeds it in so a finished review can lead to `fix` or `merge`. */
export interface RunFinished {
  type: "run-finished";
  repo: string;
  id: string;
  issue: number;
  command: RunCommand;
  outcome: RunOutcome;
  /**
   * Why the run failed (#74; it replaces the `usageLimit` flag of #54): a code from a closed list. Absent when the runner
   * didn't say. The run's own text never gets here, and a value outside the list is treated as absent.
   */
  failureCode?: FailureCode;
  /** When the launcher started the run (ISO, UTC). The comment tells a person where to look in the log. */
  startedAt?: string;
  /**
   * The IDs of the comments and reviews this run created, as the launcher recorded them. IDs only: the run's own text
   * never gets here. A run that ended `question` is checked against these (#62).
   */
  commentIds?: readonly number[];
  /**
   * Set only by the launcher's own follow-up of a run, while it still holds the run's claim (#110): a failure that may pass
   * may be answered with a second try instead of a hand-back. The sweep never sets it, so it never starts one.
   */
  mayRetry?: true;
}

/**
 * The ID of the `run-finished` event for a recorded run. A hand-back about a failed run is recorded under it
 * (`failedRunId`), so the launcher's own follow-up and the sweep (#65) agree on whether it was already said.
 */
export function runFinishedId(run: Pick<RunRecord, "repo" | "issue" | "command" | "finishedAt">): string {
  return `run-finished:${run.repo}:${run.issue}:${run.command}:${run.finishedAt ?? ""}`;
}

export type DecideEvent = LauncherEvent | RunFinished | Sweep;

export type DecideConfig = Pick<Project, "auth" | "commandUserIds" | "reviewerBotUserId" | "limits" | "triggerLabel" | "preview" | "autoApprove">;

type Comment = TicketState["comments"][number];

const ignore = (reason: string): Decision => ({ action: "ignore", reason });

const DIGEST_REASON = "this is the digest issue, which never starts a step";
const FINDINGS_REASON = "this is the list of left-over review findings, which never starts a step";

export function decide(
  event: DecideEvent,
  state: TicketState,
  history: History,
  config: DecideConfig,
): Decision {
  // The digest issue (#175) is never a ticket, whatever is on it and whether or not the setting is still on.
  if (isDigestBody(state.body)) return ignore(DIGEST_REASON);
  // Nor is the rolling list of findings (#176), even with the trigger label on it.
  if (isFindingsList(state.body)) return ignore(FINDINGS_REASON);
  const runs = history.filter((run) => run.repo === event.repo && run.issue === state.issue);
  switch (event.type) {
    case "labelled":
      return onLabelled(event, state, runs, config);
    case "comment":
      return onComment(event, state, runs, config);
    case "issue-edited":
      return ignore("an edit to the issue body doesn't start work by itself");
    case "pr-head-changed":
      return onHeadChanged(event, state, runs, config);
    case "checks-completed":
      return onChecksCompleted(state, runs, config);
    case "run-finished":
      return onRunFinished(event, state, runs, config);
    case "reaction":
      return onReaction(event, state, runs, config);
    case "sweep":
      return onSweep(event, state, runs, config);
  }
}

// ---- Rounds and trust ----

function planRounds(runs: readonly RunRecord[]): number {
  return runs.filter((run) => run.command === "pickup" && run.outcome === "done").length;
}

interface Verdict {
  reviewId: number;
  value: "approve" | "changes";
  sha: string;
}

/**
 * Verdicts that count (ADR 0003): the review was posted by a launcher `review` run listed in the ledger, carries exactly
 * one verdict marker whose SHA is the commit the review was left on, and, in `app` mode, comes from the reviewer App's bot user ID.
 * In BYO-token mode every bot posts as the human, so the ledger is the only proof of who posted it.
 */
function trustedVerdicts(pr: PrState, runs: readonly RunRecord[], config: DecideConfig): Verdict[] {
  const posted = new Set(runs.filter((run) => run.command === "review").flatMap((run) => run.commentIds));
  const verdicts: Verdict[] = [];
  for (const review of pr.reviews) {
    if (!posted.has(review.id)) continue;
    if (config.auth === "app" && (config.reviewerBotUserId === undefined || review.authorId !== config.reviewerBotUserId)) continue;
    const found = parseMarkers(review.body).filter((marker) => marker.kind === "verdict");
    const only = found.length === 1 ? found[0] : undefined;
    if (only?.kind !== "verdict" || only.sha !== review.commitId) continue;
    verdicts.push({ reviewId: review.id, value: only.value, sha: only.sha });
  }
  return verdicts;
}

/**
 * The blocking counts of the verdict review that `record`, a `review` run, posted (#190), under the same trust rule as
 * the verdict itself (ADR 0003). `undefined` when the run left no verdict that counts or the review has no well-formed
 * counts line. For the ledger and the stats only: no decision reads it.
 */
export function reviewBlocking(state: TicketState, record: RunRecord, config: DecideConfig): BlockingCounts | undefined {
  const pr = state.pr;
  if (pr === undefined) return undefined;
  const verdict = trustedVerdicts(pr, [record], config).at(-1);
  const review = pr.reviews.find((candidate) => candidate.id === verdict?.reviewId);
  return verdict === undefined || review === undefined ? undefined : blockingCounts(review.body, verdict.value);
}

/** The last plan comment a launcher `pickup` run posted. A plan marker pasted by anyone else doesn't count. */
function latestPlan(state: TicketState, runs: readonly RunRecord[]): { id: string; index: number } | undefined {
  const posted = new Set(runs.filter((run) => run.command === "pickup").flatMap((run) => run.commentIds));
  for (let index = state.comments.length - 1; index >= 0; index--) {
    const comment = state.comments[index];
    if (comment === undefined || !posted.has(comment.id)) continue;
    const plan = lastMarker(comment.body, "plan");
    if (plan !== undefined) return { id: plan.id, index };
  }
  return undefined;
}

/** Where the launcher's comment for plan `planId` sits in the comments, or -1 when it is gone. */
function planIndexOf(state: TicketState, runs: readonly RunRecord[], planId: string): number {
  const posted = new Set(runs.filter((run) => run.command === "pickup").flatMap((run) => run.commentIds));
  for (let index = state.comments.length - 1; index >= 0; index--) {
    const comment = state.comments[index];
    if (comment !== undefined && posted.has(comment.id) && lastMarker(comment.body, "plan")?.id === planId) return index;
  }
  return -1;
}

function isAllowlisted(config: DecideConfig, userId: number): boolean {
  return config.commandUserIds.includes(userId);
}

/** Every comment or review ID a launcher run created. In BYO-token mode these carry the human's ID, so ID alone can't tell them apart. */
function postedByLauncher(runs: readonly RunRecord[]): ReadonlySet<number> {
  return new Set(runs.flatMap((run) => run.commentIds));
}

/** A comment a person wrote: from an allowlisted ID and not one a launcher run posted. Only these can hold a command. */
function isHumanCommand(comment: Comment, launcher: ReadonlySet<number>, config: DecideConfig): boolean {
  return isAllowlisted(config, comment.authorId) && !launcher.has(comment.id);
}

// ---- Events ----

function onLabelled(
  event: Extract<LauncherEvent, { type: "labelled" }>,
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
): Decision {
  const wanted = config.triggerLabel.toLowerCase();
  if (event.issue !== state.issue) return ignore("the event is for another ticket");
  if (event.label.toLowerCase() !== wanted) return ignore("not the trigger label");
  if (!state.open) return ignore("the issue is closed");
  if (!state.labels.some((label) => label.toLowerCase() === wanted)) return ignore("the trigger label is no longer on the issue");
  if (!isAllowlisted(config, event.actorId)) return ignore("the label was added by an ID that isn't allowlisted");
  if (state.pr?.open) return ignore("a PR is already open for this ticket");
  // The deduper is in memory, so a restart forgets a label the sweep already planned from (#82): the ledger is what holds.
  // `unknown` (a `pickup` with no time) doesn't stop a label event, as before.
  const at = timeOf(event.labelledAt);
  if (at !== undefined && labelActedOn(at, runs) === "yes") return ignore("a plan run already acted on this label");
  return pickupOrHandback(state, runs, config, undefined);
}

function pickupOrHandback(
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
  triggerCommentId: number | undefined,
): Decision {
  const rounds = planRounds(runs);
  const max = config.limits.maxPlanRounds;
  if (rounds >= max) {
    // Once per ticket: a relabel or a new `/changes` comment shouldn't post the same handback again.
    if (handedBack(runs, { kind: "plan-rounds" })) {
      return ignore("the ticket was already handed back after the plan rounds ran out");
    }
    return {
      action: "handback",
      reason: `${rounds} plan rounds are used (limit ${max}); the ticket goes back to the human`,
      issue: state.issue,
      ...handbackFields({ kind: "plan-rounds" }),
      ...(triggerCommentId === undefined ? {} : { triggerCommentId }),
    };
  }
  return {
    action: "pickup",
    reason: triggerCommentId === undefined ? "the trigger label was added" : "changes were requested on the plan",
    issue: state.issue,
    ...(triggerCommentId === undefined ? {} : { triggerCommentId }),
  };
}

function onComment(
  event: Extract<LauncherEvent, { type: "comment" }>,
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
): Decision {
  // A comment on the PR carries the PR's own number. The tracker maps it to the ticket, and it is read from the PR's
  // conversation in `state`, never from the event (#63).
  const onPr = state.pr !== undefined && event.issue === state.pr.number;
  if (event.issue !== state.issue && !onPr) return ignore("the comment is on another ticket");
  const list = onPr ? (state.pr?.comments ?? []) : state.comments;
  const index = list.findIndex((comment) => comment.id === event.commentId);
  const comment = list[index];
  if (comment === undefined) return ignore("the comment no longer exists");
  if (postedByLauncher(runs).has(comment.id)) return ignore("the comment was posted by a launcher run, so it isn't a human command");
  if (runs.some((run) => run.triggerCommentId === comment.id || run.retryCommentId === comment.id)) {
    return ignore("the command in this comment was already acted on");
  }
  if (!isAllowlisted(config, comment.authorId)) return ignore("the comment's author isn't allowlisted");
  if (!state.open) return ignore("the issue is closed");
  const command = parseCommand(comment.body);
  // Not a command, but it looks like one that was mistyped (#87): say so once, and start or stop nothing.
  const missed = command === undefined ? nearMiss(comment.body) : undefined;
  if (onPr) {
    // `/stop`, `/approve` and `/changes` count on the issue only: the plan and every `/stop` rule are read from there.
    if (command?.name === "retry" || command?.name === "answer") return onRestart(command, comment, state, runs, config, true);
    if (missed === "retry" || missed === "answer") return onNearMiss(missed, comment, state, runs, config, true);
    // A bare `/approve` releases a PR held for its paths (#177). The merge gate reads it, so this only asks the gate again.
    if (config.autoApprove !== undefined && (command?.name === "approve" || missed === "approve")) {
      if (releasesHold(comment.body)) return onVerdict(state, runs, config, { allowFix: false });
      if (state.pr === undefined || pathHold(state, runs, config, state.pr).kind !== "held") return ignore("this PR isn't held for its paths");
      return onNearMiss("approve", comment, state, runs, config, true, HELD_APPROVE_REPLY);
    }
    // `/checked` (#100) is read by the merge gate, so all this does is ask the gate again.
    if (command?.name === "checked" && holdsForPhoneCheck(config)) return onVerdict(state, runs, config, { allowFix: false });
    if (missed === "checked" && holdsForPhoneCheck(config)) return onNearMiss(missed, comment, state, runs, config, true);
    return ignore(`only /retry and /answer${holdsForPhoneCheck(config) ? " and /checked" : ""} count on the PR conversation`);
  }
  // Where the project doesn't hold for a phone check there is no `/checked`, mistyped or not (#100).
  if ((command?.name === "checked" || missed === "checked") && !holdsForPhoneCheck(config)) {
    return ignore("this project doesn't hold merges for a phone check");
  }
  if (missed !== undefined) return onNearMiss(missed, comment, state, runs, config, false);
  if (command === undefined) return onPossibleHandPostedPlan(comment, state, runs, config);
  if (command.name === "checked") return onCheckedOnIssue(comment, state, runs, config);
  if (command.name === "approve") return onApprove(command.planId, comment, index, state, runs, config);
  if (command.name === "changes") return onChanges(comment, index, state, runs, config);
  if (command.name === "retry" || command.name === "answer") return onRestart(command, comment, state, runs, config, false);
  // Nothing to start: `haltReason()` reads the /stop wherever a later step is decided (ADR 0010).
  return ignore("/stop: no further step starts on this ticket");
}

// ---- A command that looks mistyped (#87) ----

const NOT_UNDERSTOOD = "I didn't understand that as a command, so nothing was started or stopped";
const POST_NEW = "An edit to a comment isn't read";
// An edited `/stop.` or `/changes.` is still read where those are (`haltReason()`, `approveLatestPlan()`), so no claim here.
const POST_NEW_ONLY = "Post a new comment rather than editing this one";

/** The reply for each mistyped command: fixed words, the accepted form, and "post a new comment". Nothing from the comment. */
const NEAR_MISS_REPLY: Record<CommandName, string> = {
  approve:
    `${NOT_UNDERSTOOD}. To approve the latest plan, post a new comment that says exactly \`/approve\` (or \`/approve\` and the plan's ID), ` +
    `or give the plan a 👍. ${POST_NEW}`,
  changes: `${NOT_UNDERSTOOD}. To ask for a new plan, post a new comment that starts with \`/changes\` and says what to change. ${POST_NEW_ONLY}`,
  answer: `${NOT_UNDERSTOOD}. To answer a question, post a new comment that starts with \`/answer\` and gives your decision. ${POST_NEW}`,
  stop: `${NOT_UNDERSTOOD}. To stop the ticket, post a new comment that says exactly \`/stop\`, or remove the trigger label. ${POST_NEW_ONLY}`,
  retry: `${NOT_UNDERSTOOD}. To start the last step again, post a new comment that says exactly \`/retry\`. ${POST_NEW}`,
  checked: `${NOT_UNDERSTOOD}. To confirm a phone check, post a new comment on the PR that says exactly \`/checked\` and nothing else. ${POST_NEW_ONLY}`,
};

/** The reply to a mistyped `/approve` on a PR held for its paths (#177): there it means something else than on the issue. */
const HELD_APPROVE_REPLY = `${NOT_UNDERSTOOD}. To release this PR, post a new comment on it that says exactly \`/approve\` and nothing else. ${POST_NEW_ONLY}`;

/** A `/checked` typed on the issue (#100). It counts on the PR only, so say where, once. */
function onCheckedOnIssue(comment: Comment, state: TicketState, runs: readonly RunRecord[], config: DecideConfig): Decision {
  const halted = haltReason(state, runs, config);
  if (halted !== undefined) return ignore(halted);
  return {
    action: "reply",
    reason: "`/checked` counts on the PR only, so nothing was confirmed. Post it as a new comment on the PR",
    issue: state.issue,
    retryCommentId: comment.id,
  };
}

/**
 * A comment that isn't a command but looks like a mistyped one (`/approve.`, `/aprove`): the caller has checked the
 * author's numeric ID, that the launcher didn't post it, that it wasn't acted on and that the issue is open. It is never
 * acted on as the command it resembles. It gets one `reply` in fixed words, which never quote the comment, recorded
 * against the comment so an edit or a repeated event isn't answered twice. A ticket that is stopped or has lost its
 * trigger label gets none, as for `/retry`. On the PR conversation only `/retry` and `/answer` are answered (and
 * `/checked` where the project holds for a phone check, #100), because the other commands don't count there even when
 * they are spelled right.
 */
function onNearMiss(
  name: CommandName,
  comment: Comment,
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
  typedOnPr: boolean,
  reply: string = NEAR_MISS_REPLY[name],
): Decision {
  // With a PR open the default position stands (the approval the build ran on). Otherwise a `/stop` after the latest plan
  // counts, except for a `/retry` or `/answer` that would restart a `pickup` that didn't end `done`: that counts a `/stop`
  // only after the run's `seenCommentId`, as `restartPickup()` does, so the reply is there whenever the command would work.
  const stuck = runs.filter((run) => RESTARTABLE.has(run.command)).at(-1);
  const restartsPickup = (name === "retry" || name === "answer") && stuck?.command === "pickup" && stuck.outcome !== "done";
  const halted = state.pr?.open
    ? haltReason(state, runs, config)
    : haltReason(state, runs, config, restartsPickup ? pickupStopPosition(stuck, state, runs) : (latestPlan(state, runs)?.index ?? -1));
  if (halted !== undefined) return ignore(halted);
  return {
    action: "reply",
    reason: reply,
    issue: state.issue,
    retryCommentId: comment.id,
    ...(typedOnPr && state.pr !== undefined ? { pr: state.pr.number } : {}),
  };
}

/** A comment of the ticket's, on the issue or on its PR's conversation, by ID. `undefined` when it is gone. */
export function commentById(state: TicketState, id: number): Comment | undefined {
  return state.comments.find((comment) => comment.id === id) ?? state.pr?.comments?.find((comment) => comment.id === id);
}

// ---- /retry and /answer (#63) ----

type Restart = { name: "retry" } | { name: "answer"; hasText: boolean };

/** The steps `/retry` can start again: the ones a `Runner` carries out. */
const RESTARTABLE: ReadonlySet<RunCommand> = new Set(["pickup", "build", "review", "fix", "sync"]);
const RETRYABLE_OUTCOMES: ReadonlySet<RunOutcome> = new Set(["failed", "timeout", "question", "cancelled"]);

const NO_QUESTION = "there is no open question: the latest run on this ticket didn't stop to ask anything";
const EMPTY_ANSWER =
  "your /answer has no text. Write the decision on the same line or below it, in a new comment: an edit to this one won't be read";

/**
 * A `/retry` or `/answer` from a person (the caller has checked the author's numeric ID, that the launcher didn't post
 * the comment, that it wasn't acted on and that the issue is open). It starts the ticket's latest `pickup`, `build`,
 * `review` or `fix` again, from the beginning, when that run ended `failed`, `timeout`, `question` or `cancelled`.
 * `/answer` needs a `question` and some text, and hands the step the comment's ID, never its text.
 *
 * Every guard of a first run holds again, read from `state` as it is now. A ticket that is stopped, or has lost its label,
 * gets no reply: that is a person's decision. Anything else that stops the command gets one fixed-words `reply`, on the
 * issue or the PR, recorded against the comment so an edit to it isn't answered twice.
 */
function onRestart(
  command: Restart,
  comment: Comment,
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
  typedOnPr: boolean,
): Decision {
  const wanted = config.triggerLabel.toLowerCase();
  if (!state.labels.some((label) => label.toLowerCase() === wanted)) return ignore("the trigger label is no longer on the issue");
  const say = (reason: string): Decision => ({
    action: "reply",
    reason,
    issue: state.issue,
    retryCommentId: comment.id,
    ...(typedOnPr && state.pr !== undefined ? { pr: state.pr.number } : {}),
  });

  const stuck = runs.filter((run) => RESTARTABLE.has(run.command)).at(-1);
  if (stuck === undefined) {
    return say(command.name === "answer" ? NO_QUESTION : "there is nothing to retry: no plan, build, review or fix has run on this ticket yet");
  }
  const step = STEP_NAME[stuck.command] ?? stuck.command;
  if (command.name === "answer") {
    // A `review` run doesn't ask questions, so a `question` outcome on one isn't something to answer.
    if (stuck.outcome !== "question" || stuck.command === "review") return say(NO_QUESTION);
    if (!command.hasText) return say(EMPTY_ANSWER);
  } else if (!RETRYABLE_OUTCOMES.has(stuck.outcome)) {
    return say(`there is nothing to retry: the latest ${step} run finished`);
  }

  // A restarted run starts from the beginning, so it is handed every answer so far, not only this one.
  const answers = stuck.command === "review" ? [] : answerIds(stuck, command.name === "answer" ? comment.id : undefined, state, runs, config);
  const base = {
    issue: state.issue,
    retryCommentId: comment.id,
    ...(answers.length === 0 ? {} : { answerCommentIds: answers }),
  };
  const by = command.name === "answer" ? "an /answer" : "a /retry";
  switch (stuck.command) {
    case "pickup":
      return restartPickup(base, by, say, stuck, state, runs, config);
    case "build":
      return restartBuild(base, by, say, state, runs, config);
    case "review":
      return restartReview(base, by, say, state, runs, config);
    case "fix":
      return restartFix(base, by, say, stuck, state, runs, config);
    case "sync":
      return restartSync(base, by, say, state, runs, config);
    default:
      return ignore("this run doesn't lead to a next step");
  }
}

/** The `/answer` comments a restarted run is to read: the stuck run's, plus this one, that still stand as a person's. */
function answerIds(
  stuck: RunRecord,
  added: number | undefined,
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
): number[] {
  return standingAnswers([...(stuck.answerCommentIds ?? []), ...(added === undefined ? [] : [added])], state, runs, config);
}

/** Of `ids`, in order and once each, the ones whose comment still stands as a person's `/answer` with text. */
function standingAnswers(ids: readonly number[], state: TicketState, runs: readonly RunRecord[], config: DecideConfig): number[] {
  const launcher = postedByLauncher(runs);
  return [...new Set(ids)].filter((id) => {
    const found = commentById(state, id);
    const parsed = found === undefined ? undefined : parseCommand(found.body);
    return found !== undefined && isHumanCommand(found, launcher, config) && parsed?.name === "answer" && parsed.hasText;
  });
}

type Say = (reason: string) => Decision;
/** `retryCommentId` is absent for the launcher's own second try (#110), which no comment asked for. */
type RestartBase = { issue: number; retryCommentId?: number; answerCommentIds?: number[] };

/**
 * Where a `/stop` starts to count for a restart of the `pickup` run `stuck`: only after the run being restarted was
 * decided. One from before a relabel doesn't: adding the label again is how a stopped ticket is restarted (ADR 0010). A
 * record from before `seenCommentId` existed falls back to the latest plan; a comment that is gone makes every `/stop`
 * count. Shared by `restartPickup()` and the reply to a mistyped `/retry` or `/answer`, so the two agree.
 */
function pickupStopPosition(stuck: RunRecord, state: TicketState, runs: readonly RunRecord[]): number {
  return stuck.seenCommentId === undefined
    ? (latestPlan(state, runs)?.index ?? -1)
    : state.comments.findIndex((comment) => comment.id === stuck.seenCommentId);
}

function restartPickup(
  base: RestartBase,
  by: string,
  say: Say,
  stuck: RunRecord,
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
): Decision {
  const halted = haltReason(state, runs, config, pickupStopPosition(stuck, state, runs));
  if (halted !== undefined) return ignore(halted);
  if (state.pr?.open) return say("a PR is already open for this ticket, so it isn't planned again");
  const rounds = planRounds(runs);
  const max = config.limits.maxPlanRounds;
  if (rounds >= max) return say(`${rounds} plan rounds are used (limit ${max}), so this ticket stays with you`);
  return { action: "pickup", reason: `${by} restarts the plan step`, ...base };
}

/**
 * An approval the build can carry: the original `/approve` comment or 👍, which the merge gate reads (ADR 0010), or the
 * auto-approval label (#177).
 */
type Approval = { triggerCommentId: number } | { triggerReactionId: number } | { approvedBy: "label" };

/** No person's approval stands, and the label's couldn't be checked: nothing is concluded from it (#177). */
type Unchecked = { unchecked: string };

/**
 * The approval of `plan` that still stands, for a restarted build to carry. First the one a build of this plan ran on,
 * newest first: a 👍 stands as recorded (ADR 0010 amendment); a `/approve` must still be a person's, for this plan. A
 * build that was cut short or never started recorded none, so then a `/approve` after the plan, or an allowlisted 👍 on
 * it, is looked for as a first build would. The auto-approval label (#177) comes last: a person's approval always wins.
 */
function standingApproval(
  plan: { id: string; index: number },
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
): Approval | Unchecked | undefined {
  const launcher = postedByLauncher(runs);
  const approves = (found: Comment | undefined): found is Comment => {
    const parsed = found === undefined ? undefined : parseCommand(found.body);
    return (
      found !== undefined &&
      isHumanCommand(found, launcher, config) &&
      parsed?.name === "approve" &&
      (parsed.planId === undefined || parsed.planId === plan.id)
    );
  };
  for (const build of runs.filter((run) => run.command === "build" && run.planId === plan.id).reverse()) {
    if (build.triggerReactionId !== undefined) return { triggerReactionId: build.triggerReactionId };
    const recorded = state.comments.find((candidate) => candidate.id === build.triggerCommentId);
    if (build.triggerCommentId !== undefined && approves(recorded)) return { triggerCommentId: build.triggerCommentId };
  }
  const standing = state.comments.slice(plan.index + 1).find((later) => approves(later));
  if (standing !== undefined) return { triggerCommentId: standing.id };
  const thumbs = state.comments[plan.index]?.reactions?.find((reaction) => reaction.content === "+1" && isAllowlisted(config, reaction.userId));
  if (thumbs !== undefined) return { triggerReactionId: thumbs.id };
  const problem = labelApproval(plan, state, runs, config);
  if (problem === undefined) return { approvedBy: "label" };
  return problem.wait === true ? { unchecked: problem.reason } : undefined;
}

function restartBuild(
  base: RestartBase,
  by: string,
  say: Say,
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
  unchecked: Say = say,
): Decision {
  const plan = latestPlan(state, runs);
  if (plan === undefined) return say("there is no plan from a launcher run to build");
  const halted = haltReason(state, runs, config, plan.index);
  if (halted !== undefined) return ignore(halted);
  if (state.pr?.open) return say("a PR is already open for this ticket, so it isn't built again");
  const stuck = runs.filter((run) => run.command === "build").at(-1);
  if (stuck?.planId !== plan.id) return say(`the build ran on an older plan than the latest one, ${plan.id}, so this build can't be restarted`);
  const approval = standingApproval(plan, state, runs, config);
  if (approval !== undefined && "unchecked" in approval) {
    return unchecked(`${approval.unchecked}, so plan ${plan.id} isn't built. Try again in a few minutes`);
  }
  if (approval === undefined) {
    return say(`plan ${plan.id} has no approval that still stands, so it isn't built. Comment /approve on it, or give it a 👍`);
  }
  const decision = approveLatestPlan(plan, state, runs, config, approval);
  // An edited issue (#106): the reply is recorded against this `/retry`, not the original approval, so a repeat isn't answered twice.
  if (decision.action === "reply") return say(decision.reason);
  if (decision.action !== "build") return decision;
  return { ...decision, reason: `${by} restarts the build of plan ${plan.id}`, ...base };
}

function restartReview(
  base: RestartBase,
  by: string,
  say: Say,
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
): Decision {
  const halted = haltReason(state, runs, config);
  if (halted !== undefined) return ignore(halted);
  const pr = state.pr;
  if (pr === undefined || !pr.open) return say("there is no open PR to review");
  // A review of a push-back (#113) that didn't finish is the one second review of a head a `/retry` may start again.
  const retryReplies = repliesReview(runs, config, pr) === "unfinished" && latestVerdict(pr, runs, config)?.value === "changes";
  if (!retryReplies && runs.some((run) => run.command === "review" && run.headSha === pr.headSha && run.outcome === "done")) {
    return say("the current head was already reviewed");
  }
  const rounds = trustedVerdicts(pr, runs, config).length;
  const max = config.limits.maxPrRounds;
  if (rounds >= max) return say(`${rounds} agent reviews are used (limit ${max}), so this PR stays with you`);
  return { action: "review", reason: `${by} restarts the review`, pr: pr.number, sha: pr.headSha, ...base };
}

/**
 * Skips the one check `onVerdict` makes for an automatic event, "this head was already fixed", which is what stops a
 * repeated event from starting a second `fix`. A person's `/retry` is a new comment, so it is let through.
 */
function restartFix(
  base: RestartBase,
  by: string,
  say: Say,
  stuck: RunRecord,
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
): Decision {
  const halted = haltReason(state, runs, config);
  if (halted !== undefined) return ignore(halted);
  const pr = state.pr;
  if (pr === undefined || !pr.open) return say("there is no open PR to fix");
  // A fix for failing checks (#112) is restarted as one, and only while what started it still holds for this head.
  if (stuck.reason === "checks") {
    if (stuck.headSha !== pr.headSha) return say("the PR head moved since the fix for its failing checks started, so there is nothing to retry");
    if (pr.checks === "green") return say("the checks pass now, so there is nothing to fix");
    if (!checksFixAllowed(state, runs, config, pr)) return say("this head isn't approved with an agent review left, so its failing checks aren't fixed");
    return { action: "fix", reason: `${by} restarts the fix for the failing checks`, pr: pr.number, sha: pr.headSha, fixReason: "checks", ...base };
  }
  // An approved head with the reviewer's threads still open is owed one fix too (#85); anything else needs `changes`.
  if (latestVerdict(pr, runs, config)?.value !== "changes" && !extraFixAllowed(state, runs, config, pr)) {
    return say("the latest review of the current head doesn't ask for changes, so there is nothing to fix");
  }
  return { action: "fix", reason: `${by} restarts the fix`, pr: pr.number, sha: pr.headSha, ...base };
}

/**
 * A person's `/retry` or `/answer` for a `sync` (#66). It skips the one check that stops a repeated event from starting a
 * second `sync` for the same head and base branch, like `restartFix`, and keeps every other: the ticket isn't stopped, the
 * PR is open and still conflicts (read now, so a conflict someone has fixed meanwhile starts nothing), and an agent review
 * is left to check the result.
 *
 * `failedBaseSha` is for the launcher's second try only (#110): the base of the run that failed. With it, a conflict
 * state GitHub hasn't worked out yet still runs, as in `checkResume`, because there is nobody to ask to try again.
 */
function restartSync(
  base: RestartBase,
  by: string,
  say: Say,
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
  failedBaseSha?: string,
): Decision {
  const halted = haltReason(state, runs, config);
  if (halted !== undefined) return ignore(halted);
  const pr = state.pr;
  if (pr === undefined || !pr.open) return say("there is no open PR to fix a conflict on");
  if (pr.conflict === "none") return say("the PR doesn't conflict with its base branch any more, so there is nothing to fix");
  const baseSha = pr.baseSha ?? failedBaseSha;
  if ((pr.conflict === "unknown" && failedBaseSha === undefined) || baseSha === undefined) {
    return say("GitHub hasn't said yet whether the PR conflicts with its base branch, so try again in a few minutes");
  }
  const rounds = trustedVerdicts(pr, runs, config).length;
  const max = config.limits.maxPrRounds;
  if (rounds >= max) return say(`${rounds} agent reviews are used (limit ${max}), so this PR stays with you`);
  return { action: "sync", reason: `${by} restarts the conflict fix`, pr: pr.number, sha: pr.headSha, baseSha, ...base };
}

// ---- Resuming a claim after an interruption (#64) ----

/** What to do with a claim the launcher found left behind. `run` carries what changed since it was decided. */
export type Resume =
  | { action: "run"; answerCommentIds: number[]; triggerCommentId?: number; triggerReactionId?: number; approvedBy?: "label" }
  | { action: "drop"; reason: string }
  | { action: "handback"; reason: string }
  | { action: "later"; reason: string };

const BUILD_PR_OPENED =
  "the build was cut off after it opened its PR, so it isn't built again, and the launcher won't merge that PR because no " +
  "finished build is on record for it. Finish it yourself, or close the PR and comment `/retry` on this ticket to build again";

/**
 * Why a claim from a run that was cut off twice, or whose Claude process couldn't be settled, goes to a person (#64). Fixed
 * words only: nothing from GitHub is copied into the comment.
 */
export function interruptedReason(command: Claim["command"], why: "twice" | "process"): string {
  const step = STEP_NAME[command] ?? command;
  const hint = restartHint(command) ?? "ask for it again";
  return why === "twice"
    ? `the ${step} run was cut off twice, by the launcher stopping or the machine losing power, so it isn't started a third time. To start it again, ${hint}`
    : `the ${step} run was cut off, and the Claude process it left behind couldn't be told apart from another one or stopped, so no second run was started beside it. Check that nothing is still running, then ${hint}`;
}

/**
 * Whether the step a claim stands for still makes sense, read from the ticket as it is now (#64): the launcher was off
 * or crashed, so what was true when the step was decided may not be true any more. It reuses the checks a first run
 * goes through (`haltReason`, the plan and approval, the head and the caps), so there is no second set of rules.
 *
 * - `drop`: it no longer makes sense, or someone else already did it. Nothing is said; the caller logs why.
 * - `handback`: it can't be run again safely, and a person is told. A build whose PR is already open, or a build of an
 *   edited issue whose approval the ledger already holds a (cancelled) build for, which nothing else would answer.
 * - `run`: go ahead, with the answers that still stand and, for a build, the approval that stands now.
 * - `later`: the auto-approval label couldn't be checked, so the claim is kept and looked at again (#177).
 */
export function checkResume(claim: Claim, state: TicketState, history: History, config: DecideConfig): Resume {
  const drop = (reason: string): Resume => ({ action: "drop", reason });
  if (state.issue !== claim.issue) return drop("the claim is for another ticket");
  if (isDigestBody(state.body)) return drop(DIGEST_REASON);
  if (isFindingsList(state.body)) return drop(FINDINGS_REASON);
  if (!state.open) return drop("the issue is closed");
  const runs = history.filter((run) => run.repo === claim.repo && run.issue === state.issue);
  const answerCommentIds = claim.command === "review" ? [] : standingAnswers(claim.answerCommentIds ?? [], state, runs, config);

  switch (claim.command) {
    case "pickup": {
      // A `/stop` counts only if it came after the step was decided, as for a `/retry` of a plan (restartPickup).
      const seen = claim.seenCommentId === undefined ? -1 : state.comments.findIndex((comment) => comment.id === claim.seenCommentId);
      const halted = haltReason(state, runs, config, seen);
      if (halted !== undefined) return drop(halted);
      if (state.pr?.open) return drop("a PR is already open for this ticket");
      for (const run of runs) {
        if (run.command === "pickup" && run.outcome === "done" && run.planId !== undefined && planIndexOf(state, runs, run.planId) > seen) {
          return drop(`a newer plan, ${run.planId}, was posted after this plan step was decided`);
        }
      }
      const rounds = planRounds(runs);
      if (rounds >= config.limits.maxPlanRounds) return drop(`${rounds} plan rounds are used (limit ${config.limits.maxPlanRounds})`);
      return { action: "run", answerCommentIds };
    }
    case "build": {
      const plan = latestPlan(state, runs);
      if (plan === undefined) return drop("there is no plan from a launcher run to build");
      if (claim.planId !== plan.id) return drop(`the build was for plan ${claim.planId ?? "?"}, but the latest is ${plan.id}`);
      const halted = haltReason(state, runs, config, plan.index);
      if (halted !== undefined) return drop(halted);
      if (state.pr?.open) {
        // A build that had started may be the one that opened it; one that never started can't have been.
        return claim.state === "running" || claim.resumed === true
          ? { action: "handback", reason: BUILD_PR_OPENED }
          : drop("a PR is already open for this ticket");
      }
      const approval = standingApproval(plan, state, runs, config);
      if (approval === undefined) return drop(`plan ${plan.id} has no approval that still stands`);
      if ("unchecked" in approval) return { action: "later", reason: approval.unchecked };
      const next = approveLatestPlan(plan, state, runs, config, approval);
      // An edited issue is told to a person (#106) only when the ledger already holds a build for this plan (a clean stop wrote a
      // cancelled one): then neither the event path nor the sweep would ever answer it, and no PR is opened for the merge gate to
      // refuse. Without one, the claim is dropped and the sweep's own reply is the single answer, so one approval isn't told twice.
      if (next.action === "reply") {
        return runs.some((run) => run.command === "build" && run.planId === plan.id) ? { action: "handback", reason: next.reason } : drop(next.reason);
      }
      if (next.action !== "build") return drop(next.reason);
      return { action: "run", answerCommentIds, ...approval };
    }
    case "review":
    case "fix": {
      const pr = state.pr;
      if (pr === undefined || !pr.open) return drop("there is no open PR");
      if (pr.number !== claim.pr) return drop("the open PR isn't the one this step was decided for");
      if (pr.headSha !== claim.headSha) return drop("the PR head moved since this step was decided");
      const halted = haltReason(state, runs, config);
      if (halted !== undefined) return drop(halted);
      if (claim.command === "review") {
        if (runs.some((run) => run.command === "review" && run.headSha === pr.headSha && run.outcome === "done")) {
          return drop("the current head was already reviewed");
        }
        const rounds = trustedVerdicts(pr, runs, config).length;
        if (rounds >= config.limits.maxPrRounds) return drop(`${rounds} agent reviews are used (limit ${config.limits.maxPrRounds})`);
        return { action: "run", answerCommentIds };
      }
      if (claim.reason === "checks") {
        if (!checksFixAllowed(state, runs, config, pr)) return drop("the current head isn't approved with an agent review left");
        if (checksFixesOf(runs, pr.headSha).some((run) => run.outcome === "done")) return drop("the failing checks of this head were already fixed");
        return { action: "run", answerCommentIds };
      }
      if (latestVerdict(pr, runs, config)?.value !== "changes" && !extraFixAllowed(state, runs, config, pr)) {
        return drop("the latest review of the current head doesn't ask for changes");
      }
      if (runs.some((run) => run.command === "fix" && run.headSha === pr.headSha && run.outcome === "done")) {
        return drop("this head was already fixed");
      }
      return { action: "run", answerCommentIds };
    }
    case "sync": {
      const pr = state.pr;
      if (pr === undefined || !pr.open) return drop("there is no open PR");
      if (pr.number !== claim.pr) return drop("the open PR isn't the one this step was decided for");
      if (pr.headSha !== claim.headSha) return drop("the PR head moved since this step was decided");
      const halted = haltReason(state, runs, config);
      if (halted !== undefined) return drop(halted);
      // `unknown` still runs: after downtime GitHub often hasn't worked the answer out yet, and the merge itself is the test.
      if (pr.conflict === "none") return drop("the PR no longer conflicts with its base branch");
      const rounds = trustedVerdicts(pr, runs, config).length;
      if (rounds >= config.limits.maxPrRounds) return drop(`${rounds} agent reviews are used (limit ${config.limits.maxPrRounds})`);
      return { action: "run", answerCommentIds };
    }
  }
}

/**
 * A plan comment no launcher run posted (#57). A 👍 or `/approve` on it starts nothing (ADR 0003), and nothing says so,
 * so the ticket looks stuck. The caller has already checked the author's numeric ID, that the issue is open and that no
 * launcher run posted this comment. What is left:
 * - the comment, as it reads now, carries a plan marker for this issue (`p<issue>-…`), so a plan pasted in from another
 *   ticket doesn't count;
 * - no `pickup` run recorded that plan, which also covers a launcher plan whose comment ID wasn't captured;
 * - no PR is open, and the ticket wasn't reminded before. That record is its own command, so it never stands in for a
 *   `handback` (`pickupOrHandback` looks for one).
 *
 * The launcher decides again on a fresh read just before it posts, and holds the decision while a `pickup` is running,
 * because that run's own plan can be polled before the run is in the ledger. The text is fixed sentences and the
 * configured label only: nothing from the comment is copied, and it carries no marker and starts with no command.
 */
function onPossibleHandPostedPlan(
  comment: Comment,
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
): Decision {
  const plan = lastMarker(comment.body, "plan");
  if (plan === undefined) return ignore("the comment holds no command");
  if (!plan.id.startsWith(`p${state.issue}-`)) return ignore("the plan marker is for another ticket");
  if (runs.some((run) => run.command === "pickup" && run.planId === plan.id)) {
    return ignore("a launcher run recorded this plan");
  }
  // A plan a run posted just before the launcher died isn't in the ledger, and the restarted `pickup` posts another (#64).
  // An older plan than the one a launcher run stands behind isn't one anybody is waiting to approve.
  const position = state.comments.findIndex((candidate) => candidate.id === comment.id);
  const standing = latestPlan(state, runs);
  if (standing !== undefined && position !== -1 && position < standing.index) {
    return ignore("a later plan from a launcher run stands, so this older one isn't waiting for approval");
  }
  if (state.pr?.open) return ignore("a PR is already open for this ticket");
  if (runs.some((run) => run.command === "remind")) return ignore("the ticket was already reminded about a plan the launcher didn't post");
  const wanted = config.triggerLabel.toLowerCase();
  const labelled = state.labels.some((label) => label.toLowerCase() === wanted);
  const label = `\`${config.triggerLabel}\``;
  const start = labelled
    ? `To have the launcher post its own plan, remove and re-add the ${label} label (adding it is what starts a plan, and it is on already).`
    : `To have the launcher post its own plan, add the ${label} label.`;
  return {
    action: "remind",
    reason:
      "I have no record of posting this plan, so a 👍 or `/approve` on it won't start a build. " +
      `${start} To use this plan instead, run \`/build ${state.issue}\` by hand.`,
    issue: state.issue,
    triggerCommentId: comment.id,
  };
}

function onApprove(
  planId: string | undefined,
  comment: Comment,
  index: number,
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
): Decision {
  const plan = latestPlan(state, runs);
  if (plan === undefined) return ignore("there's no plan from a launcher run to approve");
  if (index < plan.index) return ignore("the approval was posted before the latest plan");
  if (planId !== undefined && planId !== plan.id) return ignore(`the approval names plan ${planId}, but the latest is ${plan.id}`);
  return approveLatestPlan(plan, state, runs, config, { triggerCommentId: comment.id });
}

/**
 * A 👍 on the latest launcher plan counts as `/approve` of it (ADR 0003, amended 2026-12-08), when it is a `+1` from an
 * allowlisted numeric user ID and a person's reaction the ledger hasn't acted on. Every fact is read from `state`: the
 * event only says where to look, so a forged event, or one for a reaction that was removed meanwhile, starts nothing.
 */
function onReaction(
  event: Extract<LauncherEvent, { type: "reaction" }>,
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
): Decision {
  if (event.issue !== state.issue) return ignore("the reaction is on another ticket");
  if (!state.open) return ignore("the issue is closed");
  if (runs.some((run) => run.triggerReactionId === event.reactionId)) return ignore("this reaction was already acted on");
  const plan = latestPlan(state, runs);
  if (plan === undefined) return ignore("there's no plan from a launcher run to approve");
  const planComment = state.comments[plan.index];
  if (planComment === undefined || planComment.id !== event.commentId) return ignore("the reaction isn't on the latest launcher plan");
  const reaction = planComment.reactions?.find((candidate) => candidate.id === event.reactionId);
  if (reaction === undefined) return ignore("the reaction is no longer on the plan");
  if (reaction.content !== "+1") return ignore("only a 👍 approves a plan");
  if (!isAllowlisted(config, reaction.userId)) return ignore("the reaction's author isn't allowlisted");
  return approveLatestPlan(plan, state, runs, config, { triggerReactionId: reaction.id });
}

/**
 * What `/approve` and a 👍 share once the approval itself is trusted: nothing may have asked for changes to the latest
 * plan, the ticket must not be stopped, and the plan must not already be built or have a PR. A `/stop` posted anywhere
 * after the plan blocks a 👍, before or after it by time: a reaction has no position among the comments, so the rule
 * is the one `/approve` already follows and needs no reaction timestamp.
 */
function approveLatestPlan(
  plan: { id: string; index: number },
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
  trigger: Approval,
): Decision {
  const launcher = postedByLauncher(runs);
  const revising = state.comments
    .slice(plan.index + 1)
    .some((later) => isHumanCommand(later, launcher, config) && parseCommand(later.body)?.name === "changes");
  if (revising) return ignore("changes were requested on the latest plan, so it needs revising first");
  const halted = haltReason(state, runs, config, plan.index);
  if (halted !== undefined) return ignore(halted);
  if (state.pr?.open) return ignore("a PR is already open for this ticket");
  if (runs.some((run) => run.command === "build" && run.planId === plan.id && run.outcome === "done")) {
    return ignore(`plan ${plan.id} was already built`);
  }
  // The merge gate refuses a PR whose issue was edited after the plan (ADR 0010 condition 6), so say so now, before a whole
  // build and its reviews are spent on it (#106). Fixed words: nothing from the issue is copied. The reply carries the
  // approval, so the ledger records it and the same comment or 👍 is never answered twice.
  const body = planBodyProblem(plan.id, state, runs);
  if (body !== undefined) {
    const recorded = body === NO_BODY_HASH;
    return {
      action: "reply",
      reason: recorded
        ? `the issue text plan ${plan.id} was written from wasn't recorded, so it isn't built. Comment \`/changes\` to get a new plan`
        : `the issue was edited after plan ${plan.id} was written, so it isn't built. Comment \`/changes\` and say what changed to get a new plan`,
      issue: state.issue,
      ...trigger,
    };
  }
  const how = "approvedBy" in trigger ? "was auto-approved by the label" : "was approved";
  return { action: "build", reason: `plan ${plan.id} ${how}`, issue: state.issue, planId: plan.id, ...trigger };
}

// ---- Auto-approval (#177, ADR 0020) ----

/** Why the label approves nothing. `wait` is a read that failed: nothing is concluded from it. */
type LabelProblem = { reason: string; wait?: true };

/**
 * Whether the auto-approval label still stands behind plan `planId`, or why it doesn't: it is on the issue, its latest adder
 * is allowlisted, the issue was last edited strictly before both the label and the start of the plan's `pickup`, the body is
 * the one the plan was written from, and no person has said `/stop` or `/changes` since that `pickup` was decided. It holds
 * what starting a build and merging its PR share. Anything it can't establish is a problem.
 */
function labelProblem(planId: string, state: TicketState, runs: readonly RunRecord[], config: DecideConfig): LabelProblem | undefined {
  const label = config.autoApprove?.label.toLowerCase();
  if (label === undefined) return { reason: "the project no longer auto-approves plans" };
  if (!state.labels.some((name) => name.toLowerCase() === label)) return { reason: "the auto-approval label is no longer on the issue" };
  const facts = state.autoApprove;
  if (facts === undefined || facts.unreadable === true) return { reason: "the auto-approval label couldn't be checked yet", wait: true };
  const added = facts.labelledBy;
  if (added === undefined || !isAllowlisted(config, added.actorId)) return { reason: "the auto-approval label wasn't added by an allowlisted ID" };
  const body = planBodyProblem(planId, state, runs);
  if (body !== undefined) return { reason: body };
  const pickup = runs.filter((run) => run.command === "pickup" && run.outcome === "done" && run.planId === planId).at(-1);
  const edited = facts.bodyEditedAt;
  if (edited === undefined) return { reason: "when the issue was last edited couldn't be read", wait: true };
  if (edited !== null) {
    const at = timeOf(edited);
    const labelled = timeOf(added.at);
    const started = timeOf(pickup?.startedAt);
    if (at === undefined || labelled === undefined || started === undefined || at >= labelled || at >= started) {
      return { reason: "the issue body was edited after the auto-approval label was added or the plan step started" };
    }
  }
  const launcher = postedByLauncher(runs);
  const seen = state.comments.findIndex((comment) => comment.id === pickup?.seenCommentId);
  for (const comment of state.comments.slice(seen + 1)) {
    if (!isHumanCommand(comment, launcher, config)) continue;
    const name = parseCommand(comment.body)?.name;
    if (name === "stop" || name === "changes") return { reason: `/${name} was posted since the plan step started` };
  }
  return undefined;
}

/**
 * `labelProblem()`, plus what only starting a build asks: the latest `pickup` wrote this plan, the plan says it is fit, and
 * nobody outside the allowlist has commented on the issue, so no stranger's text reaches a build nobody read the plan for.
 */
function labelApproval(
  plan: { id: string; index: number },
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
): LabelProblem | undefined {
  const problem = labelProblem(plan.id, state, runs, config);
  if (problem !== undefined) return problem;
  const pickup = runs.filter((run) => run.command === "pickup").at(-1);
  if (pickup?.outcome !== "done" || pickup.planId !== plan.id) return { reason: "the latest plan step didn't write this plan" };
  if (!planFit(state.comments[plan.index]?.body ?? "")) return { reason: "the plan doesn't say it may be auto-approved" };
  const launcher = postedByLauncher(runs);
  if (state.comments.some((comment) => !isAllowlisted(config, comment.authorId) && !launcher.has(comment.id))) {
    return { reason: "someone who isn't allowlisted commented on the issue" };
  }
  return undefined;
}

/**
 * The build the label owes the latest plan, or why there is none. `undefined` when the label has nothing to say: the project
 * doesn't auto-approve, the label isn't on the issue, or a build of the plan is already on record.
 */
function labelBuild(state: TicketState, runs: readonly RunRecord[], config: DecideConfig): Decision | undefined {
  const label = config.autoApprove?.label.toLowerCase();
  if (label === undefined || !state.open || !state.labels.some((name) => name.toLowerCase() === label)) return undefined;
  const plan = latestPlan(state, runs);
  if (plan === undefined || runs.some((run) => run.command === "build" && run.planId === plan.id)) return undefined;
  const problem = labelApproval(plan, state, runs, config);
  if (problem !== undefined) return ignore(`not auto-approved: ${problem.reason}`);
  return approveLatestPlan(plan, state, runs, config, { approvedBy: "label" });
}

function onChanges(
  comment: Comment,
  index: number,
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
): Decision {
  const plan = latestPlan(state, runs);
  if (plan === undefined) return ignore("there's no plan to change");
  if (index < plan.index) return ignore("the request was posted before the latest plan");
  const halted = haltReason(state, runs, config, plan.index);
  if (halted !== undefined) return ignore(halted);
  if (state.pr?.open) return ignore("a PR is already open for this ticket");
  return pickupOrHandback(state, runs, config, comment.id);
}

function onHeadChanged(
  event: Extract<LauncherEvent, { type: "pr-head-changed" }>,
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
): Decision {
  const pr = state.pr;
  if (pr === undefined || event.pr !== pr.number) return ignore("the event is for a PR this ticket doesn't have");
  return reviewHead(state, runs, config, pr);
}

/**
 * A head no `review` run was recorded for may be waiting on these checks (#111), so it goes through `reviewHead()`. Any
 * other head is decided from its verdict, as is a conflicting one: a checks event alone never starts a `sync` (ADR 0011).
 */
function onChecksCompleted(state: TicketState, runs: readonly RunRecord[], config: DecideConfig): Decision {
  const pr = state.pr;
  if (pr?.open === true && pr.conflict !== "conflicting" && !runs.some((run) => run.command === "review" && run.headSha === pr.headSha)) {
    return reviewHead(state, runs, config, pr);
  }
  return onVerdict(state, runs, config, { allowFix: false });
}

/** How long a review waits for a new head's checks to finish (#111, ADR 0015). */
export const REVIEW_CHECKS_WAIT_MS = 20 * 60_000;

/**
 * Whether a head's review waits for its checks (#111, ADR 0015). Only `pending` ones are waited for. With no clock (every
 * event but the sweep) they always are: a poll can see a push before the run that made it is recorded. The sweep brings
 * `now`, and the wait ends `REVIEW_CHECKS_WAIT_MS` after the newest `build`, `fix` or `sync` run. Their records don't say
 * which commit they pushed, so the run's head isn't compared. With no such record, or no time on it, nothing is waited for.
 */
function waitsForChecks(runs: readonly RunRecord[], pr: PrState, now: number | undefined): boolean {
  if (pr.checks !== "pending") return false;
  if (now === undefined) return true;
  const pushed = runs.filter((run) => run.command === "build" || run.command === "fix" || run.command === "sync").at(-1);
  const at = timeOf(pushed?.finishedAt) ?? timeOf(pushed?.startedAt);
  return at !== undefined && now - at < REVIEW_CHECKS_WAIT_MS;
}

/** The step a PR's current head is owed: its review, or the hand-back when the reviews ran out. Shared with the sweep (#65). */
function reviewHead(state: TicketState, runs: readonly RunRecord[], config: DecideConfig, pr: PrState, now?: number): Decision {
  if (!pr.open) return ignore("the PR is closed");
  const halted = haltReason(state, runs, config);
  if (halted !== undefined) return ignore(halted);
  // A conflicting PR is owed its `sync` before anything else: no review, fix or merge can finish on it (#66).
  const conflict = conflictStep(state, runs, config, pr);
  if (conflict !== undefined) return conflict;
  // A green head is owed its preview whatever its verdict will be (#96): the PRs a person has to look at are the ones sent back.
  const preview = previewStep(state, runs, config, pr);
  if (preview !== undefined) return preview;
  // The head in `state` wins: a late event for an older commit still means "look at the PR as it is now".
  if (runs.some((run) => run.command === "review" && run.headSha === pr.headSha && run.outcome === "done")) {
    return ignore("the current head was already reviewed");
  }
  const rounds = trustedVerdicts(pr, runs, config).length;
  const max = config.limits.maxPrRounds;
  if (rounds >= max) {
    // Once per ticket: a push after the hand-over shouldn't post the same handback again. Only this hand-back counts (#81):
    // one about a thread or the checks must not stand in for it.
    if (handedBack(runs, { kind: "reviews-used" })) {
      return ignore("the PR was already handed back after the agent reviews ran out");
    }
    return {
      action: "handback",
      reason: `${rounds} agent reviews are used (limit ${max}); the PR goes to the human (ADR 0009)`,
      issue: state.issue,
      pr: pr.number,
      sha: pr.headSha,
      ...handbackFields({ kind: "reviews-used", pr: pr.number, headSha: pr.headSha }),
    };
  }
  if (waitsForChecks(runs, pr, now)) return ignore("the checks of the current head are still running, so its review waits for them");
  return { action: "review", reason: "the PR head changed", issue: state.issue, pr: pr.number, sha: pr.headSha };
}

function onRunFinished(
  event: RunFinished,
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
): Decision {
  if (event.issue !== state.issue) return ignore("the event is for another ticket");
  // A preview (#96) is never a reason to hand a ticket back: whatever it ended as, the head is decided as it was, and the
  // merge no longer waits for it. A head that has no review yet is owed it now: the preview came first.
  if (event.command === "preview") {
    const pr = state.pr;
    if (pr === undefined) return ignore("there's no open PR");
    const conflict = conflictStep(state, runs, config, pr);
    if (conflict !== undefined) return conflict;
    const reviewsOfHead = runs.filter((run) => run.command === "review" && run.headSha === pr.headSha);
    if (reviewsOfHead.some((run) => run.outcome === "done")) return onVerdict(state, runs, config, { allowFix: true });
    // A review of this head that ended any other way waits for a /retry or a new push, as in `sweepPr`: a preview must not restart it.
    if (reviewsOfHead.length > 0) return ignore("the latest review of this head didn't finish; it waits for a /retry or a new push");
    return reviewHead(state, runs, config, pr);
  }
  if (event.outcome === "failed" || event.outcome === "timeout") return onFailedRun(event, state, runs, config);
  // A `review` run doesn't ask questions, so it keeps the path below.
  if (event.outcome === "question" && event.command !== "review") return onQuestion(event, state, runs);
  if (event.command === "fix" && event.outcome === "done" && state.pr?.open === true) {
    // A `fix` of an approved head that pushed nothing (#85): the findings it left are the follow-up's. After a `changes`
    // verdict, or a fix that pushed, the head or the verdict says nothing more and the next review is what follows.
    const verdict = latestVerdict(state.pr, runs, config)?.value;
    if (verdict === "approve") {
      return conflictStep(state, runs, config, state.pr) ?? onVerdict(state, runs, config, { allowFix: true });
    }
    // A `fix` of a `changes` verdict that left the head as it was (#81): the findings still stand, so a person is told.
    if (verdict === "changes") {
      return conflictStep(state, runs, config, state.pr) ?? fixWithoutPush(state, runs, config, state.pr) ?? ignore("this run doesn't lead to a next step");
    }
    return ignore("this run doesn't lead to a next step");
  }
  // A fresh plan may be approved by the label (#177). Without it, the plan waits for a person as it always did.
  if (event.command === "pickup" && event.outcome === "done") return labelBuild(state, runs, config) ?? ignore("this run doesn't lead to a next step");
  if (event.command !== "review" || event.outcome !== "done") return ignore("this run doesn't lead to a next step");
  // A conflict comes before whatever the verdict leads to, as in `reviewHead` (#66).
  const conflict = state.pr === undefined ? undefined : conflictStep(state, runs, config, state.pr);
  return conflict ?? unrecordedReview(state, runs, config) ?? onVerdict(state, runs, config, { allowFix: true });
}

/**
 * How to start each step again: the same comment for every one (#63). The old ways (the label, the 👍, a push) still work,
 * but they are no longer the ones to point a person at.
 */
function restartHint(command: RunCommand): string | undefined {
  return STEP_NAME[command] === undefined ? undefined : "comment `/retry` on this ticket or its PR";
}

const STEP_NAME: Partial<Record<RunCommand, string>> = { pickup: "plan", build: "build", review: "review", fix: "fix", sync: "conflict fix" };

/** `YYYY-MM-DD HH:MM UTC` from an ISO time the launcher wrote, or `undefined` when it isn't one. */
function utcTime(iso: string | undefined): string | undefined {
  const match = iso === undefined ? null : /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso);
  return match === null || match[1] === undefined || match[2] === undefined ? undefined : `${match[1]} ${match[2]} UTC`;
}

/** Where to look for the reason. The log has it; a comment never does (#74). */
function logPointer(startedAt: string | undefined): string {
  const when = utcTime(startedAt);
  return when === undefined
    ? "The launcher's log has the details."
    : `The launcher's log has the details: look for the run that started at ${when}.`;
}

/** What one failure says, before it is laid out. Every string here is fixed, or a number or a checked branch name. */
interface Explained {
  head: string;
  why: string;
  /** One item is a sentence after the label; more are a numbered list. */
  todo: readonly string[];
  /** The run got going, so a retry throws away what it hadn't pushed. Otherwise nothing was started. */
  started: boolean;
  /** The reason is in the launcher's log, so the comment says when to look. */
  log: boolean;
  /** Replaces the closing line for a step that didn't start, when "nothing was started" would be untrue (#76). */
  noWorkLost?: string;
}

/** Capitalises the first letter, for a hint that starts a sentence. */
const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * The words for each failure code (#74). `branch` is the PR's head branch from the ticket, already checked, or `undefined`.
 * Nothing from the run or from an error comes in: the runner picked a code from a closed list, and these are the sentences
 * for it.
 */
function explainFailure(code: FailureCode, step: string, command: RunCommand, retry: string, branch: string | undefined): Explained {
  const couldntStart = `The ${step} couldn't start`;
  switch (code) {
    case "branch-in-the-way":
      return {
        head: `${couldntStart}: an old branch is in the way`,
        why:
          `the launcher's copy of this repo still has a branch ${branch === undefined ? "with the same name as the PR's" : `called \`${branch}\``}. ` +
          "I don't replace a branch I didn't make, in case it holds someone's work.",
        todo: [
          branch === undefined
            ? "On the launcher machine, in its copy of this repo, find that branch with `git branch` and remove it with `git branch -d <its name>`"
            : `On the launcher machine, in its copy of this repo, run \`git branch -d ${branch}\``,
          "If git refuses, the branch is in use or may hold unsaved work, so look at it before deleting it",
          sentence(retry),
        ],
        started: false,
        log: false,
      };
    case "workspace":
      return {
        head: `${couldntStart}: I couldn't prepare a copy of the repo`,
        why: "fetching the repo or setting up a working copy of it failed.",
        todo: [
          "Check the network and the free disk space on the launcher machine, and that the PR's branch (for a fix) still exists on GitHub",
          sentence(retry),
        ],
        started: false,
        log: true,
      };
    case "no-token":
      return {
        head: `${couldntStart}: I couldn't read the GitHub token`,
        why: "the launcher couldn't get the token from the GitHub CLI's password store.",
        todo: ["On the launcher machine, log in to unlock the keyring, or run `gh auth login`", sentence(retry)],
        started: false,
        log: false,
      };
    case "setup":
      return {
        head: `${couldntStart}: the project's settings need fixing`,
        why: "the launcher machine's settings for this project didn't pass the launcher's checks, so nothing was run.",
        todo: [
          "Fix the setting that the launcher's log names",
          "Restart the launcher: it reads the settings only when it starts",
          sentence(retry),
        ],
        started: false,
        log: true,
      };
    case "setup-command":
      return {
        head: `${couldntStart}: a setup command failed`,
        why: "one of the project's `setup` commands didn't finish cleanly, so Claude Code wasn't started.",
        todo: [
          "Look in the launcher's log for the command and what it printed, and fix the cause",
          "If you changed the project's `setup` list, restart the launcher: it reads the settings only when it starts",
          sentence(retry),
        ],
        started: false,
        log: true,
        // Earlier setup commands may have run (a container started, packages installed), but nothing of the ticket's own.
        noWorkLost: "Claude Code wasn't started, so no work was lost. `/retry` won't help until that is done.",
      };
    case "could-not-start":
      return {
        head: `${couldntStart}: Claude Code didn't launch`,
        why: "the launcher couldn't start Claude Code. It may not be installed, or the launcher can't find it.",
        todo: ["Install Claude Code on the launcher machine, or fix the `PATH` the launcher runs with", "Restart the launcher", sentence(retry)],
        started: false,
        log: true,
      };
    case "usage-limit":
      return {
        head: `The ${step} stopped: Claude Code hit its usage limit`,
        why: "Claude Code reached its usage limit, so the run couldn't go on.",
        todo: [`Wait for the limit to reset, then ${retry}. The launcher doesn't retry by itself`],
        started: true,
        log: false,
      };
    case "crashed":
      return {
        head: `The ${step} stopped partway`,
        why: "Claude Code stopped with an error, or without a final result.",
        todo: [sentence(retry)],
        started: true,
        log: true,
      };
    case "no-result": {
      const made = command === "pickup" ? "a plan" : command === "build" ? "a PR" : "a result";
      return {
        head: `The ${step} run finished without ${made}`,
        why: "Claude Code ended cleanly, but without the marker that says what it produced.",
        todo: [`Look at the ticket for anything this run posted. If there is nothing, ${retry}`],
        started: true,
        log: false,
      };
    }
    case "tool-refused":
      // The refused command is the run's own text, so it is in the log only (#104). Nothing from the run comes in here.
      return {
        head: `The ${step} stopped: a command it needed isn't allowed`,
        // Two causes, one code (#145): which it was is only in the log, so the words cover both.
        why: "the run was refused a command, so it couldn't go on. Either the project's `allowedTools` has no rule for it, or it is one the launcher always denies. A comment can't change that, so there is nothing to answer.",
        todo: [
          "Find the refused command in the launcher's log. The line says \"always denied\" when the launcher can tell, and a missing note isn't proof",
          "If it is always denied, don't add a rule: a deny rule beats an allow rule. Do that part by hand, or, if the command was harmless, fix the instructions that made the run use it",
          "Otherwise, if it should be allowed, add a rule for it to the project's `allowedTools` and restart the launcher: it reads the settings only when it starts",
          sentence(retry),
        ],
        started: true,
        log: true,
      };
  }
}

/** The last line of the hand-back for a run that had started: what became of what it hadn't pushed. Fixed words. */
function retryNote(editsKept: boolean): string {
  return editsKept
    ? "`/retry` starts this step again. The edits this run hadn't pushed were kept, and the next run picks them up."
    : "`/retry` starts this step again; anything it hadn't pushed is thrown away.";
}

/** Lays an explanation out: what happened, why, what to do, and whether any work was lost. */
function failureComment(explained: Explained, startedAt: string | undefined, twice: boolean, editsKept: boolean): string {
  const { head, why, todo, started, log, noWorkLost } = explained;
  const parts = [`🙋 **${head}**`, `**Why:** ${why}${log ? ` ${logPointer(startedAt)}` : ""}`];
  parts.push(
    todo.length === 1
      ? `**What to do:** ${todo[0] ?? ""}.`
      : `**What to do**\n${todo.map((item, index) => `${index + 1}. ${item}`).join("\n")}`,
  );
  if (twice) parts.push(`${TRIED_TWICE}.`);
  parts.push(
    started
      ? retryNote(editsKept)
      : (noWorkLost ?? "Nothing was started, so no work was lost. `/retry` won't help until that is done."),
  );
  return parts.join("\n\n");
}

/**
 * The comment for a run that hit Claude Code's usage limit and is waiting to start again by itself (#109). Fixed words: the
 * only values in it are the step's name and the launcher's own time for the next try. The run's text never comes in here.
 */
export function usagePauseComment(command: RunCommand, nextTry: string): string {
  const step = STEP_NAME[command] ?? "step";
  const when = utcTime(nextTry);
  return [
    "⏳ **Waiting: Claude Code hit its usage limit**",
    `**What happened:** the ${step} stopped because Claude Code reached its usage limit. It isn't counted as a failure and no approval was used up.`,
    `**What happens next:** the launcher starts no new Claude Code step until ${when === undefined ? "the wait is over" : `about ${when}`}, then starts this ${step} again by itself, ahead of the others in the queue. If the limit is still on, it waits longer. Merges aren't held up.`,
    "**What to do:** nothing. There is no need for `/retry`.",
  ].join("\n\n");
}

/** Added to a hand-back about the launcher's own second try (#110). Fixed words. */
const TRIED_TWICE = "This step was tried twice: the launcher had already started it a second time by itself";

/** The comment for a run that hit `limits.runMinutes`. */
function timeoutComment(step: string, runMinutes: number, retry: string, twice: boolean, editsKept: boolean): string {
  return [
    `🙋 **The ${step} ran out of time**`,
    `**Why:** it was still working after ${runMinutes} minutes, the limit set by \`limits.runMinutes\` for this project.`,
    `**What to do:** ${sentence(retry)}. A ticket that times out twice probably needs splitting into smaller tickets.`,
    ...(twice ? [`${TRIED_TWICE}.`] : []),
    retryNote(editsKept),
  ].join("\n\n");
}

/**
 * A `pickup`, `build`, `review` or `fix` run ended `failed` or `timeout` (#54): tell a person once, so the ticket doesn't
 * look like it is still working. The comment goes on the PR for a review or fix when there is an open one, else on the
 * issue. It says why and what to do, from the failure code the runner picked (#74): a code from a closed list, turned into
 * fixed sentences here. The run's own text and any error's message are untrusted and never reach this function; the only
 * values from outside that appear are the step, `limits.runMinutes`, the run's start time and, for a refused branch, the
 * PR's head branch, and only if it is a name a run could have worked on. A failure with no code, or one that isn't on
 * the list, gets the general wording and a pointer to the log. It starts no step, so `/stop` doesn't matter. `cancelled`
 * isn't handled here: that is a person stopping the launcher.
 */
function onFailedRun(event: RunFinished, state: TicketState, runs: readonly RunRecord[], config: DecideConfig): Decision {
  // The latest match: the ID is made from the finish time, which two quick runs of a step could share.
  const record = runs.filter((run) => runFinishedId(run) === event.id).at(-1);
  if (event.mayRetry === true && record !== undefined) {
    const again = checkAutoRetry(record, state, runs, config);
    if (again.action === "retry") return again.decision;
    // The launcher keeps the claim and looks again after its wait, so nothing is started or said now (#177).
    if (again.action === "later") return { action: "build", reason: again.reason, issue: state.issue };
  }
  // The run that just failed was the launcher's own second try (#110), so the person is told it was tried twice.
  const twice = record?.autoRetry === true;
  const editsKept = record?.editsKept === true;
  const hint = restartHint(event.command);
  const step = STEP_NAME[event.command];
  if (hint === undefined || step === undefined) return ignore("this run doesn't lead to a next step");
  if (handedBack(runs, { kind: "failed-run", runId: event.id })) {
    return ignore("this failed run was already handed back");
  }
  const onPr = (event.command === "review" || event.command === "fix" || event.command === "sync") && state.pr?.open === true;
  const where = {
    issue: state.issue,
    ...runHandbackFields({ kind: "failed-run", ...(onPr && state.pr !== undefined ? { pr: state.pr.number } : {}) }, event.id),
    ...(onPr && state.pr !== undefined ? { pr: state.pr.number } : {}),
  };
  if (event.outcome === "timeout") {
    return {
      action: "handback",
      reason: `the ${step} run timed out. To start it again, ${hint}`,
      comment: timeoutComment(step, config.limits.runMinutes, hint, twice, editsKept),
      ...where,
    };
  }
  const code = FAILURE_CODES.find((known) => known === event.failureCode);
  if (code === undefined) {
    const when = utcTime(event.startedAt);
    return {
      action: "handback",
      reason: `the ${step} run failed. To start it again, ${hint}. The launcher's log has the reason${when === undefined ? "" : `: look for the run that started at ${when}`}${twice ? `. ${TRIED_TWICE}` : ""}`,
      ...where,
    };
  }
  // The PR's branch is a value from GitHub: it is used only for the step that works on it, and only if it is a safe name.
  const head = event.command === "fix" || event.command === "sync" ? state.pr?.headRef : undefined;
  const branch = head !== undefined && isSafeBranchName(head) ? head : undefined;
  return {
    action: "handback",
    reason: `the ${step} run failed (${code}). To start it again, ${hint}`,
    comment: failureComment(explainFailure(code, step, event.command, hint, branch), event.startedAt, twice, editsKept),
    ...where,
  };
}

// ---- The second try (#110, ADR 0014) ----

/**
 * What a failed run is owed from the launcher itself:
 * - `retry`: the step again, as `decision` says;
 * - `stopped`: it would be, but a person stopped the ticket (or it is closed, or lost its label), so nothing is started;
 * - `superseded`: the ticket has moved on (a later step ran, or the PR head moved), so nothing is started;
 * - `no`: a person is told, as for any failed run;
 * - `later`: the auto-approval label couldn't be checked, so the try is still owed (#177).
 *
 * Right after the failure, `superseded` is told like `no`. After the wait it is dropped without a word, because a comment
 * about the old step would only mislead.
 */
export type AutoRetry =
  | { action: "retry"; decision: Decision }
  | { action: "stopped"; reason: string }
  | { action: "superseded"; reason: string }
  | { action: "no"; reason: string }
  | { action: "later"; reason: string };

/**
 * Whether the recorded run `run` gets one more try by itself. The code must be one that may pass, `run` must be the
 * ticket's latest step, and no run of the same step may have been a second try already. The same step is the same command
 * for the same plan (`build`) or head (`review`, `fix`, `sync`); a `pickup` has neither, so it is the plan runs since the
 * last one that finished. Every other guard is a `/retry`'s: the step is decided by the function that restarts it, which
 * brings the approval, the answers, the limits, the stop and label checks and "no PR is open" for a build.
 */
export function checkAutoRetry(run: RunRecord, state: TicketState, history: History, config: DecideConfig): AutoRetry {
  const no = (reason: string): AutoRetry => ({ action: "no", reason });
  if (run.outcome !== "failed" || !mayPassOnRetry(run.failureCode)) return no("this failure doesn't pass by itself");
  const runs = history.filter((other) => other.repo === run.repo && other.issue === state.issue);
  const latest = runs.filter((other) => RESTARTABLE.has(other.command)).at(-1);
  if (latest === undefined || run.issue !== state.issue || runFinishedId(latest) !== runFinishedId(run)) {
    return { action: "superseded", reason: "a later step has run on the ticket" };
  }
  if (sameStep(run, runs).some((other) => other.autoRetry === true)) return no("this step had its second try");
  if (!state.open) return { action: "stopped", reason: "the issue is closed" };
  // A plan run that posted its plan and then failed: a second plan would only compete with the one on the ticket.
  if (run.command === "pickup") {
    const posted = new Set(run.commentIds);
    if (state.comments.some((comment) => posted.has(comment.id) && lastMarker(comment.body, "plan") !== undefined)) {
      return no("the run posted its plan");
    }
  }

  const onHead = run.command === "review" || run.command === "fix" || run.command === "sync";
  if (onHead && state.pr !== undefined && state.pr.headSha !== run.headSha) return { action: "superseded", reason: "the PR head moved" };

  const answers = run.command === "review" ? [] : answerIds(run, undefined, state, runs, config);
  const base: RestartBase = { issue: state.issue, ...(answers.length === 0 ? {} : { answerCommentIds: answers }) };
  const by = "the launcher's second try";
  const say: Say = (reason) => ({ action: "reply", reason });
  let decision: Decision;
  let unchecked: string | undefined;
  switch (run.command) {
    case "pickup":
      decision = restartPickup(base, by, say, run, state, runs, config);
      break;
    case "build":
      decision = restartBuild(base, by, say, state, runs, config, (reason) => {
        unchecked = reason;
        return say(reason);
      });
      break;
    case "review":
      decision = restartReview(base, by, say, state, runs, config);
      break;
    case "fix":
      decision = restartFix(base, by, say, run, state, runs, config);
      break;
    case "sync":
      decision = restartSync(base, by, say, state, runs, config, run.baseSha);
      break;
    default:
      return no("this run doesn't lead to a next step");
  }
  if (unchecked !== undefined) return { action: "later", reason: unchecked };
  if (decision.action === "ignore") return { action: "stopped", reason: decision.reason };
  if (decision.action !== run.command) return no(decision.reason);
  if (run.command === "build" && decision.planId !== run.planId) return no("the plan changed");
  // A plan the sweep started for closed blockers (#107) stays one, so the same blocked run never gets two automatic plans.
  return { action: "retry", decision: run.command === "pickup" && run.unblocked === true ? { ...decision, unblocked: true } : decision };
}

/** The records of the same step as `run`, `run` included. */
function sameStep(run: RunRecord, runs: readonly RunRecord[]): RunRecord[] {
  const same = runs.filter((other) => other.command === run.command);
  if (run.command === "build") return same.filter((other) => other.planId === run.planId);
  if (run.command !== "pickup") return same.filter((other) => other.headSha === run.headSha);
  return same.slice(same.map((other) => other.outcome).lastIndexOf("done") + 1);
}

/** The `run-finished` event of a recorded run, for a decision made about it later than the run itself. */
export function runFinishedEvent(run: RunRecord): RunFinished {
  return {
    type: "run-finished",
    repo: run.repo,
    id: runFinishedId(run),
    issue: run.issue,
    command: run.command,
    outcome: run.outcome,
    commentIds: run.commentIds,
    ...(run.startedAt === undefined ? {} : { startedAt: run.startedAt }),
    ...(run.failureCode === undefined ? {} : { failureCode: run.failureCode }),
  };
}

/**
 * A `pickup`, `build` or `fix` run ended `question` (#62). The agent is told to post its question on the issue before it
 * stops, so a person can see it. Whether it did is read from the ticket as it is now: a comment whose ID this run
 * created (the launcher recorded it) and whose last marker is `result=question` or `result=blocked`. Counting any
 * comment the run posted would be wrong, because a `build` always posts its "Approved interactively" comment first.
 *
 * If there is one, the person has been told. If not, hand back once per run, on the issue, in fixed words: the run's own
 * text is untrusted and never copied. It starts no step, so `/stop` doesn't matter.
 */
function onQuestion(event: RunFinished, state: TicketState, runs: readonly RunRecord[]): Decision {
  const hint = restartHint(event.command);
  const step = STEP_NAME[event.command];
  if (hint === undefined || step === undefined) return ignore("this run doesn't lead to a next step");
  const posted = new Set(event.commentIds ?? []);
  const asked = state.comments.some((comment) => {
    if (!posted.has(comment.id)) return false;
    const last = parseMarkers(comment.body).at(-1);
    return last?.kind === "result" && (last.value === "question" || last.value === "blocked");
  });
  if (asked) return ignore("the run posted its question on the ticket, so the person has been told");
  if (handedBack(runs, { kind: "question-unposted", runId: event.id })) {
    return ignore("this question was already handed back");
  }
  return {
    action: "handback",
    reason: `the ${step} run stopped to ask you something, but its question couldn't be posted. To start it again, ${hint}`,
    issue: state.issue,
    ...runHandbackFields({ kind: "question-unposted" }, event.id),
  };
}

/**
 * A `review` run that ended `done` for the current head and left no trusted verdict for that head gave the launcher
 * nothing it can trust: either it recorded no review ID (the reviewer reshaped GitHub's reply, say, #53), or it recorded
 * one whose review has no verdict that counts (#81: a missing or doubled marker, the wrong commit, another author). That
 * fails closed, and a person is told once per head, so the PR doesn't sit idle. `undefined` means this isn't that case and
 * the usual verdict logic applies, as it does when the head moved during the run.
 */
function unrecordedReview(state: TicketState, runs: readonly RunRecord[], config: DecideConfig): Decision | undefined {
  const pr = state.pr;
  if (pr === undefined || !pr.open) return undefined;
  if (latestVerdict(pr, runs, config) !== undefined) return undefined;
  const review = runs.filter((run) => run.command === "review" && run.outcome === "done" && run.headSha === pr.headSha).at(-1);
  if (review === undefined) return undefined;
  const halted = haltReason(state, runs, config);
  if (halted !== undefined) return ignore(halted);
  const about: HandbackSubject = { kind: "no-verdict", pr: pr.number, headSha: pr.headSha };
  if (handedBack(runs, about)) {
    return ignore("the review of this head left no verdict that counts; this head was already handed back");
  }
  return {
    action: "handback",
    reason:
      review.commentIds.length === 0
        ? "the review run for this head finished, but no review it posted could be recorded, so its verdict can't be trusted (ADR 0003)"
        : "the review run for this head finished and posted a review, but it has no verdict the launcher can trust (ADR 0003), so nothing is merged or fixed from it. Look at the review on the PR, then push a commit or settle the PR yourself",
    issue: state.issue,
    pr: pr.number,
    sha: pr.headSha,
    ...handbackFields(about),
  };
}

/**
 * Where the review of a push-back stands (#113), for a head whose latest `fix` ended `done` and whose verdict is `changes`:
 * - `owed`: the fix posted at least one comment (a reply), no review of the head came after it, and an agent review is left;
 * - `unfinished`: a review came after the fix and none of them ended `done` (a `/retry` starts it again);
 * - `judged`: a review came after the fix, and the latest trusted verdict (`changes`) is one that review posted;
 * - `silent`: a review came after the fix and one ended `done`, but it left no verdict that counts, so the `changes` is the earlier one;
 * - `none`: the fix posted nothing, or no review is left. The person is told as before.
 * One review per head: once any review of the head follows the fix, `owed` is never answered again.
 */
type RepliesReview = "owed" | "unfinished" | "judged" | "silent" | "none";

function repliesReview(runs: readonly RunRecord[], config: DecideConfig, pr: PrState): RepliesReview {
  const fix = runs.filter((run) => run.command === "fix" && run.headSha === pr.headSha).at(-1);
  if (fix === undefined) return "none";
  const at = runs.indexOf(fix);
  const after = runs.slice(at + 1).filter((run) => run.command === "review" && run.headSha === pr.headSha);
  if (after.length > 0) {
    if (!after.some((run) => run.outcome === "done")) return "unfinished";
    const latest = latestVerdict(pr, runs, config);
    return latest !== undefined && after.some((run) => run.commentIds.includes(latest.reviewId)) ? "judged" : "silent";
  }
  if (fix.commentIds.length === 0) return "none";
  return trustedVerdicts(pr, runs, config).length < config.limits.maxPrRounds ? "owed" : "none";
}

/**
 * A `fix` that ended `done` on a head with a `changes` verdict, with the head still the same (#81): the findings still
 * stand, and it may only have argued against them. If it posted a reply, the reviewer reads the replies once first (#113);
 * then, or with no reply or no review left, a person is told once per head. `undefined` when this isn't that case.
 */
function fixWithoutPush(state: TicketState, runs: readonly RunRecord[], config: DecideConfig, pr: PrState): Decision | undefined {
  if (latestVerdict(pr, runs, config)?.value !== "changes") return undefined;
  if (runs.filter((run) => run.command === "fix" && run.headSha === pr.headSha).at(-1)?.outcome !== "done") return undefined;
  const halted = haltReason(state, runs, config);
  if (halted !== undefined) return ignore(halted);
  const about: HandbackSubject = { kind: "fix-no-push", pr: pr.number, headSha: pr.headSha };
  if (handedBack(runs, about)) {
    return ignore("the fix of this head pushed nothing; this head was already handed back");
  }
  // A fix that replied to the findings gets one review of the replies before a person is told (#113).
  const replies = repliesReview(runs, config, pr);
  if (replies === "owed") {
    return {
      action: "review",
      reason: "the fix of this head pushed nothing but replied to the findings, so the reviewer reads the replies once",
      issue: state.issue,
      pr: pr.number,
      sha: pr.headSha,
    };
  }
  if (replies === "unfinished") return ignore("the review of the fix's replies didn't finish; it waits for a /retry");
  return {
    action: "handback",
    reason:
      replies === "judged"
        ? "the reviewer read the fix's replies on this head and still asks for changes. Read the review and the replies, then push a commit or settle the PR yourself"
        : replies === "silent"
          ? "the reviewer read the fix's replies on this head but left no verdict that counts, so the earlier review's findings still stand. Read the review and the replies, then push a commit or settle the PR yourself"
          : "the fix run for this head finished without pushing anything, so the review's findings still stand. It may have argued against them in its replies on the PR. Read those, then push a commit that fixes them or settle the PR yourself",
    issue: state.issue,
    pr: pr.number,
    ...handbackFields(about),
  };
}

/**
 * An approved head whose checks are failing (#81, #112, ADR 0013). The first time for a head, with an agent review left to
 * check what it pushes, it is owed one `fix` marked `checks`, and the run's push is reviewed like any other head before
 * anything merges. Once that fix ended `done` (the head is unchanged, so it pushed nothing), or when no review is left, a
 * person is told once per head. A fix that failed, timed out or asked something waits for a `/retry` or an `/answer`: its
 * own hand-back said so. A conflict comes first (a `sync` is owed), a stopped ticket gets neither a fix nor a comment, and
 * a head a merge was tried for is with the human already. `undefined` when this isn't that case.
 */
function failingChecks(state: TicketState, runs: readonly RunRecord[], config: DecideConfig, pr: PrState): Decision | undefined {
  if (pr.checks !== "failing" || pr.conflict === "conflicting") return undefined;
  if (haltReason(state, runs, config) !== undefined) return undefined;
  if (mergeTried(runs, pr.headSha) || runs.some((run) => run.command === "ready" && run.headSha === pr.headSha)) return undefined;
  const about: HandbackSubject = { kind: "checks-failing", pr: pr.number, headSha: pr.headSha };
  if (handedBack(runs, about)) return undefined;
  // A `cancelled` one is a stop of the launcher or a usage-limit pause: its claim carries on by itself, so it doesn't count.
  const latest = checksFixesOf(runs, pr.headSha).at(-1);
  let reason: string;
  if (latest === undefined) {
    if (checksFixAllowed(state, runs, config, pr)) {
      return {
        action: "fix",
        reason: "the PR is approved, but its checks are failing",
        issue: state.issue,
        pr: pr.number,
        sha: pr.headSha,
        fixReason: "checks",
      };
    }
    // No fix: either no review is left to check one, or another lasting merge condition fails (the plan, the issue edited
    // since), where a fix would spend a review for a PR that can't merge anyway and a resume or /retry would drop it. The
    // full gate stops at the checks and only waits, so the person is told here, once per head, with both problems named.
    const spent = trustedVerdicts(pr, runs, config).length >= config.limits.maxPrRounds;
    const lasting = mergeGate(state, runs, config, { threads: false, lastingOnly: true });
    reason =
      spent || lasting.ok
      ? "the PR is approved, but its checks are failing, and no agent review is left to check a fix, so it can't merge until they pass. Look at why they fail, then re-run them or push a fix"
      : `the PR is approved, but its checks are failing, and it also can't merge because ${lasting.reason}, so no fix was tried. Settle that, and look at why the checks fail, then re-run them or push a fix`;
  } else if (latest.outcome !== "done") {
    return ignore("the fix of this head's failing checks didn't finish; it waits for a /retry, an /answer or a new push");
  } else {
    reason =
      "the PR is approved, but its checks are failing, and the fix run for them pushed nothing, so it can't merge until they pass. Its comment on the PR may say why the failure isn't this PR's. Look at why they fail, then re-run them or push a fix; a push gets a fresh review";
  }
  return {
    action: "handback",
    reason,
    issue: state.issue,
    pr: pr.number,
    ...handbackFields(about),
  };
}

/** The `fix` runs for failing checks (#112) recorded for `sha`, whatever they ended as but `cancelled`, oldest first. */
function checksFixesOf(runs: readonly RunRecord[], sha: string): RunRecord[] {
  return runs.filter((run) => run.command === "fix" && run.reason === "checks" && run.headSha === sha && run.outcome !== "cancelled");
}

/**
 * `changes` → `fix`; `approve` → `merge` when `mergeGate()` passes. Only the latest trusted verdict for the current head
 * counts. An approved, green PR that fails a condition a person has to settle (a thread, the review cap, the plan) is
 * handed back once per head, so it doesn't sit there silently.
 */
function onVerdict(
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
  options: { allowFix: boolean },
): Decision {
  const pr = state.pr;
  if (pr === undefined || !pr.open) return ignore("there's no open PR");
  // The preview comes first (#96), whatever the verdict is or whether there is one yet: a green head gets its screenshots on
  // the PR before a fix, a hand-back or the merge, so a person can use them in review.
  const preview = previewStep(state, runs, config, pr);
  if (preview !== undefined) return preview;
  const latest = latestVerdict(pr, runs, config);
  if (latest === undefined) return ignore("no trusted verdict for the current head");
  const target = { issue: state.issue, pr: pr.number, sha: pr.headSha };
  if (latest.value === "changes") {
    if (!options.allowFix) return ignore("the latest verdict asks for changes");
    const halted = haltReason(state, runs, config);
    if (halted !== undefined) return ignore(halted);
    const unpushed = fixWithoutPush(state, runs, config, pr);
    if (unpushed !== undefined) return unpushed;
    if (runs.some((run) => run.command === "fix" && run.headSha === pr.headSha)) return ignore("this head was already fixed");
    return { action: "fix", reason: "the latest verdict for the current head asks for changes", ...target };
  }
  // The merge waits for the preview (#96): it was decided above, so a head that gets here has had its preview.
  const gate = mergeGate(state, runs, config);
  if (gate.ok) return { action: "merge", reason: "every merge condition holds for the current head (ADR 0010)", ...target };
  const failing = failingChecks(state, runs, config, pr);
  if (failing !== undefined) return failing;
  // The reviewer's own open threads are worked or ticketed before anything else, but only on a PR that would merge without
  // them: one that fails for another reason gets no fix and no ticket (#85).
  const threads = reviewerThreadStep(state, runs, config, pr);
  if (threads !== undefined) return threads;
  // A hold on an auto-approved PR's paths (#177) is said once per head, before any phone check.
  const held = holdPathsStep(state, runs, config, pr);
  if (held !== undefined) return held;
  // A phone check that is all that is left (#100) is said once per head.
  const waiting = phoneCheckStep(state, runs, config, pr);
  if (waiting !== undefined) return waiting;
  // With the reviewer's threads open, say what else stops the merge, not only the threads: they will be dealt with once it holds.
  const others =
    (reviewerThreads(pr, runs, config) ?? []).length > 0 ? mergeGate(state, runs, config, { threads: false, phoneCheck: false, holdPaths: false }) : gate;
  const shown = others.ok ? gate : others;
  if (!shown.handback) return ignore(shown.reason);
  // Only a hand-back about the merge gate counts: one about the checks, the reviews or a missing verdict is another matter (#81).
  const about: HandbackSubject = { kind: "merge-gate", pr: pr.number, headSha: pr.headSha };
  if (handedBack(runs, about)) {
    return ignore(`${shown.reason}; this head was already handed back`);
  }
  return {
    action: "handback",
    reason: `the PR is approved and its checks are green, but ${shown.reason}, so it won't be merged automatically`,
    ...target,
    ...handbackFields(about),
  };
}

// ---- The phone check (#100) ----

function holdsForPhoneCheck(config: DecideConfig): boolean {
  return config.preview?.holdForPhoneCheck === true;
}

/**
 * What still holds the merge of this head for a phone check: `asked` (its preview asked for one), `unknown` (nothing on
 * record says whether one is needed: the preview failed, or is from before the answer was recorded) or `none`.
 */
function phoneCheckHold(state: TicketState, runs: readonly RunRecord[], config: DecideConfig, pr: PrState): "none" | "asked" | "unknown" {
  if (!holdsForPhoneCheck(config)) return "none";
  const preview = runs.filter((run) => run.command === "preview" && run.headSha === pr.headSha).at(-1);
  const asked = preview?.outcome === "done" ? preview.phoneCheck : undefined;
  if (asked === false || phoneCheckConfirmed(state, runs, config, pr)) return "none";
  return asked === true ? "asked" : "unknown";
}

/**
 * Whether a person confirmed the phone check of the PR's current head: a `/checked` on the PR conversation, from an
 * allowlisted numeric ID, that no launcher run posted and that wasn't answered as a mistyped command. It is read from the
 * PR as it is now, so deleting it takes it back.
 *
 * A comment doesn't say which commit it is about, so it counts for the head of the newest launcher comment posted before it
 * that names one: a preview, or the message that the merge is waiting. Comment IDs grow with time. A `/checked` typed after
 * a push but before the new head was previewed therefore counts for the old head only.
 */
function phoneCheckConfirmed(state: TicketState, runs: readonly RunRecord[], config: DecideConfig, pr: PrState): boolean {
  const anchors = runs.flatMap((run) => {
    const head =
      run.command === "preview"
        ? run.headSha
        : run.command === "handback" && run.handback?.kind === "phone-check" && run.handback.pr === pr.number
          ? run.handback.headSha
          : undefined;
    return head === undefined ? [] : run.commentIds.map((id) => ({ id, head }));
  });
  const launcher = postedByLauncher(runs);
  return (pr.comments ?? []).some((comment) => {
    if (parseCommand(comment.body)?.name !== "checked" || !isHumanCommand(comment, launcher, config)) return false;
    if (runs.some((run) => run.retryCommentId === comment.id)) return false;
    const before = anchors.filter((anchor) => anchor.id < comment.id).sort((a, b) => a.id - b.id);
    return before.at(-1)?.head === pr.headSha;
  });
}

/** The fixed words of the waiting message (#100). Nothing from the PR, a comment or a run goes into them. */
function phoneCheckComment(hold: "asked" | "unknown"): string {
  const why =
    hold === "asked"
      ? "The preview asked for a check on a real phone. Its comment on this PR says which part of the app to try."
      : "Nothing on record says whether this needs a check on a real phone: the preview may have failed. Try the change on a phone if it could matter.";
  return [
    "## 👀 Read this first",
    "**📱 Waiting for you before merging.** This PR is approved and its checks are green, but it isn't merged yet.",
    why,
    "**What to do:** when you are happy, comment exactly `/checked` on this PR. After a new push you may be asked again.",
  ].join("\n\n");
}

/**
 * The one message per head that the merge is waiting for a phone check, when that is the only condition left. `undefined`
 * when something else holds the merge too, which the usual path says. It carries no `sha`, so it never stands in for another
 * hand-back of the head.
 */
function phoneCheckStep(state: TicketState, runs: readonly RunRecord[], config: DecideConfig, pr: PrState): Decision | undefined {
  const hold = phoneCheckHold(state, runs, config, pr);
  if (hold === "none" || !mergeGate(state, runs, config, { phoneCheck: false }).ok) return undefined;
  // With no preview attempt on record there is nothing to say yet: the preview comes first.
  if (!runs.some((run) => run.command === "preview" && run.headSha === pr.headSha)) return undefined;
  const about: HandbackSubject = { kind: "phone-check", pr: pr.number, headSha: pr.headSha };
  if (handedBack(runs, about)) return ignore("the merge waits for /checked on the PR; this head was already told");
  return {
    action: "handback",
    reason: "the PR is approved, but its merge waits for a phone check",
    comment: phoneCheckComment(hold),
    issue: state.issue,
    pr: pr.number,
    ...handbackFields(about),
  };
}

// ---- The hold on an auto-approved PR's paths (#177) ----

/** `globs` are the configured ones the PR matches. Empty when its files couldn't all be listed, which holds too. */
type PathHold = { kind: "none" } | { kind: "wait" } | { kind: "held"; globs: string[] };

/**
 * Whether this head waits for a person because of what it changes. Only a PR whose build the label approved is held, and a
 * person's `/approve` on the PR releases it.
 */
function pathHold(state: TicketState, runs: readonly RunRecord[], config: DecideConfig, pr: PrState): PathHold {
  if (latestBuild(runs)?.approvedBy !== "label" || pathsReleased(state, runs, config, pr)) return { kind: "none" };
  const changes = state.autoApprove?.changes;
  const holdPaths = config.autoApprove?.holdPaths;
  if (holdPaths === undefined || state.autoApprove?.unreadable === true || changes?.sha !== pr.headSha) return { kind: "wait" };
  const { files } = changes;
  if (files === undefined) return { kind: "held", globs: [] };
  const globs = holdPaths.filter((glob) => files.some((file) => matchesGlob([glob], file)));
  return globs.length === 0 ? { kind: "none" } : { kind: "held", globs };
}

/** As for `/checked` (#100), the whole comment: an `/approve` with a condition written under it releases nothing. */
function releasesHold(body: string): boolean {
  return body.trim() === "/approve";
}

/**
 * Whether a person released the hold on the PR's current head: a comment on the PR conversation that is only `/approve`, from
 * an allowlisted numeric ID, that no launcher run posted and that wasn't answered as a mistyped command. As for `/checked` (#100), it
 * counts for the head the newest hold message before it names, and it is read from the PR as it is now.
 */
function pathsReleased(state: TicketState, runs: readonly RunRecord[], config: DecideConfig, pr: PrState): boolean {
  const anchors = runs.flatMap((run) => {
    const head = run.command === "handback" && run.handback?.kind === "hold-paths" && run.handback.pr === pr.number ? run.handback.headSha : undefined;
    return head === undefined ? [] : run.commentIds.map((id) => ({ id, head }));
  });
  const launcher = postedByLauncher(runs);
  return (pr.comments ?? []).some((comment) => {
    if (!releasesHold(comment.body) || !isHumanCommand(comment, launcher, config)) return false;
    if (runs.some((run) => run.retryCommentId === comment.id)) return false;
    const before = anchors.filter((anchor) => anchor.id < comment.id).sort((a, b) => a.id - b.id);
    return before.at(-1)?.head === pr.headSha;
  });
}

/** Fixed words and globs from the project's config, which allows no backtick. Never a file name from the PR. */
function holdPathsComment(globs: readonly string[]): string {
  const why =
    globs.length === 0
      ? "The list of files it changes couldn't be read in full, so it may touch something you asked to look at yourself."
      : `It changes files you asked to look at yourself: ${globs.map((glob) => `\`${glob}\``).join(", ")}.`;
  return [
    "## 👀 Read this first",
    "**✋ Waiting for you before merging.** The auto-approval label approved this PR's plan. It is reviewed and its checks are green, but it isn't merged yet.",
    why,
    "**What to do:** look at the change, then comment exactly `/approve` on this PR. After a new push you may be asked again.",
  ].join("\n\n");
}

/** The one message per head that a held PR is waiting, when nothing but this and a phone check is left. */
function holdPathsStep(state: TicketState, runs: readonly RunRecord[], config: DecideConfig, pr: PrState): Decision | undefined {
  const hold = pathHold(state, runs, config, pr);
  if (hold.kind !== "held" || !mergeGate(state, runs, config, { holdPaths: false, phoneCheck: false }).ok) return undefined;
  const about: HandbackSubject = { kind: "hold-paths", pr: pr.number, headSha: pr.headSha };
  if (handedBack(runs, about)) return ignore("the merge waits for /approve on the PR; this head was already told");
  return {
    action: "handback",
    reason: "the PR is approved, but it changes held paths, so its merge waits for /approve on the PR",
    comment: holdPathsComment(hold.globs),
    issue: state.issue,
    pr: pr.number,
    ...handbackFields(about),
  };
}

// ---- The preview (#96) ----

/**
 * True when the PR's current head is owed its preview: the project has a `preview` block, the PR is open with green checks and
 * no conflict, the ticket isn't stopped, and no preview was recorded for this head, whatever it ended as and whatever the
 * verdict is (or whether there is one). One attempt per head: a failed preview never holds up the merge, and a cancelled one
 * writes no record, so it is owed again.
 */
export function previewOwed(state: TicketState, history: History, config: DecideConfig, repo: string): boolean {
  const pr = state.pr;
  if (pr === undefined) return false;
  const runs = history.filter((run) => run.repo === repo && run.issue === state.issue);
  return previewStep(state, runs, config, pr) !== undefined;
}

/**
 * The body of the plan a person approved, or `undefined` (#98): the only plan text the preview reads screens from. It is the
 * latest launcher plan, and only while condition 6 of the merge gate holds for it: a finished build ran on it, its
 * approval stands and the issue body is unchanged.
 */
export function approvedPlanBody(state: TicketState, history: History, config: DecideConfig, repo: string): string | undefined {
  const runs = history.filter((run) => run.repo === repo && run.issue === state.issue);
  if (planProblem(state, runs, config) !== undefined) return undefined;
  const plan = latestPlan(state, runs);
  return plan === undefined ? undefined : state.comments[plan.index]?.body;
}

function previewStep(state: TicketState, runs: readonly RunRecord[], config: DecideConfig, pr: PrState): Decision | undefined {
  if (config.preview === undefined || !pr.open) return undefined;
  if (pr.checks !== "green" || pr.conflict !== "none") return undefined;
  if (haltReason(state, runs, config) !== undefined) return undefined;
  if (runs.some((run) => run.command === "preview" && run.headSha === pr.headSha)) return undefined;
  return { action: "preview", reason: "the head has green checks and its preview isn't made yet", issue: state.issue, pr: pr.number, sha: pr.headSha };
}

// ---- Findings left open on an approval (#85) ----

/**
 * The open threads that belong to a verdict review in the ledger: the reviewer's own, and no one else's (ADR 0003). The
 * author's ID alone can't tell them from a person's in BYO-token mode, so the review the thread starts in has to be one a
 * launcher `review` run posted. `undefined` when the threads couldn't all be read, which never counts as "none".
 */
function reviewerThreads(pr: PrState, runs: readonly RunRecord[], config: DecideConfig): ReviewerThread[] | undefined {
  if (pr.openThreads === undefined || pr.unresolvedThreads !== pr.openThreads.length) return undefined;
  const reviews = new Set(trustedVerdicts(pr, runs, config).map((verdict) => verdict.reviewId));
  const mine: ReviewerThread[] = [];
  for (const thread of pr.openThreads) {
    if (thread.reviewId === undefined || thread.commentId === undefined || thread.url === undefined) continue;
    if (!reviews.has(thread.reviewId)) continue;
    // The scope mark (#176) is carried only past the check above, so a person's thread can't use it.
    mine.push({ id: thread.id, commentId: thread.commentId, url: thread.url, ...(thread.outOfScope ? { outOfScope: true as const } : {}) });
  }
  return mine;
}

/** The latest `followup` record for a PR: "about to open" without `issue`, "opened" with it. */
function latestFollowUp(runs: readonly RunRecord[], pr: number): FollowUpRecord | undefined {
  return runs
    .filter((run) => run.command === "followup" && run.followUp?.pr === pr)
    .at(-1)?.followUp;
}

/**
 * The extra `fix` an approval with open reviewer threads is owed (#85), once per PR: a `fix` recorded for any head a
 * trusted verdict approved counts as it, whatever its outcome, so it is never started twice, and a replacement PR starts
 * fresh. It needs a review left to check what it pushes.
 */
function extraFixesOf(pr: PrState, runs: readonly RunRecord[], config: DecideConfig): RunRecord[] {
  const approved = new Set(trustedVerdicts(pr, runs, config).filter((verdict) => verdict.value === "approve").map((verdict) => verdict.sha));
  // A fix for failing checks (#112) is owed on its own, so it doesn't use up this one.
  return runs.filter((run) => run.command === "fix" && run.reason !== "checks" && run.headSha !== undefined && approved.has(run.headSha));
}

/**
 * Whether an approved head whose checks are failing may still get its fix, for a resume or a /retry (#112): an approved
 * head, a review left to check the push, not stopped, no plan problem. Like `extraFixAllowed`, the checks and the conflict
 * state aren't asked again: a restart may see them `pending` or `unknown`, and they pass by themselves.
 */
function checksFixAllowed(state: TicketState, runs: readonly RunRecord[], config: DecideConfig, pr: PrState): boolean {
  if (latestVerdict(pr, runs, config)?.value !== "approve") return false;
  if (trustedVerdicts(pr, runs, config).length >= config.limits.maxPrRounds) return false;
  return mergeGate(state, runs, config, { threads: false, lastingOnly: true }).ok;
}

/**
 * Whether an approved head with open reviewer threads may still be fixed, for a resume or a /retry: only what lasts is
 * checked (approved head, open reviewer threads, a review left, not stopped, no plan problem). The conflict state and the
 * checks may be `unknown` or `pending` right after a restart, and they pass by themselves, so they don't drop the fix.
 */
function extraFixAllowed(state: TicketState, runs: readonly RunRecord[], config: DecideConfig, pr: PrState): boolean {
  if (latestVerdict(pr, runs, config)?.value !== "approve") return false;
  if ((reviewerThreads(pr, runs, config) ?? []).length === 0) return false;
  if (trustedVerdicts(pr, runs, config).length >= config.limits.maxPrRounds) return false;
  return mergeGate(state, runs, config, { threads: false, lastingOnly: true }).ok;
}

/**
 * What an approved, green PR is owed when the reviewer's own threads are still open: one `fix`, never more than one per
 * PR and none when every thread is marked as outside the PR (#176), then, for what is still open (all marked, the fix
 * pushed nothing, the next approval left some, or no review is left to check a fix), one move to the project's rolling
 * list (`followup`). A person's thread is never in this list, so it is never worked, resolved or moved, and it still
 * blocks the merge through the gate. `undefined` means this doesn't apply and the gate's own answer stands.
 *
 * Every other merge condition must hold first. A failure of the launcher's own (the list can't be found or made, a
 * thread can't be resolved) is handed back once under its own marker, so it never hides another hand-back.
 */
function reviewerThreadStep(state: TicketState, runs: readonly RunRecord[], config: DecideConfig, pr: PrState): Decision | undefined {
  const mine = reviewerThreads(pr, runs, config);
  if (mine === undefined || mine.length === 0) return undefined;
  // The phone check isn't asked for here (#100): a push would void it, so the threads are dealt with first.
  // Nor is a hold on its paths (#177): a fix or a move doesn't merge anything.
  if (!mergeGate(state, runs, config, { threads: false, phoneCheck: false, holdPaths: false }).ok) return undefined;
  const target = { issue: state.issue, pr: pr.number, sha: pr.headSha };

  const record = latestFollowUp(runs, pr.number);
  const covered = record === undefined ? [] : mine.filter((thread) => record.threads.includes(thread.id));
  if (record !== undefined && covered.length > 0) {
    if (handedBack(runs, { kind: "followup-failed", pr: pr.number })) return ignore("this PR's findings couldn't be moved and a person was told");
    return {
      action: "followup",
      reason: record.issue === undefined ? "the open findings are being moved" : `the open findings are moved to #${record.issue}`,
      ...target,
      threads: covered,
      ...(record.issue === undefined ? {} : { followUpIssue: record.issue }),
    };
  }

  const extra = extraFixesOf(pr, runs, config);
  // Only an extra fix that ran on this head holds the move back. One that ended badly on an older head was told to a
  // person already, and the new head was reviewed and approved since, so the one extra fix is spent and a move is owed.
  const here = extra.filter((run) => run.headSha === pr.headSha).at(-1);
  if (here !== undefined && here.outcome !== "done") {
    // Its failure, question or stop was told to a person already, and a /retry starts it again.
    return ignore("the extra fix of this PR didn't finish; it waits for a /retry, an /answer, or for the threads to be resolved");
  }
  // The extra fix is for findings that belong in this PR: with every one marked as outside it (#176), there is nothing
  // for a run to do. An unmarked thread that opens after a move still gets the fix, if it was never used.
  const fixable = mine.some((thread) => thread.outOfScope !== true);
  if (extra.length === 0 && fixable && trustedVerdicts(pr, runs, config).length < config.limits.maxPrRounds) {
    return { action: "fix", reason: "the PR is approved but the reviewer's threads are still open", ...target };
  }

  if (record !== undefined) {
    // Open reviewer threads that weren't moved: told once, because one move per PR is all this makes.
    const about: HandbackSubject = { kind: "followup-new", pr: pr.number };
    if (handedBack(runs, about)) return ignore("findings opened after the move were already handed back");
    const where = record.issue === undefined ? "the findings were moved" : `the findings were moved to #${record.issue}`;
    return {
      action: "handback",
      reason: `${mine.length} review thread${mine.length === 1 ? " was" : "s were"} opened after ${where}, so ${mine.length === 1 ? "it isn't" : "they aren't"} listed there. Findings are moved once for each PR, so it won't be merged automatically`,
      issue: state.issue,
      pr: pr.number,
      ...handbackFields(about),
    };
  }
  return { action: "followup", reason: "the reviewer's threads are still open after the approval", ...target, threads: mine };
}

/**
 * Whether the follow-up step still holds on the ticket as it is now (#85). The launcher calls it on a fresh read before it
 * writes anything, and again after, as it does for the merge: the answer is `followup` while there is something to move,
 * `merge` or `handback` once there isn't, and anything else means stop.
 */
export function checkFollowUp(repo: string, state: TicketState, history: History, config: DecideConfig): Decision {
  return onVerdict(state, history.filter((run) => run.repo === repo && run.issue === state.issue), config, { allowFix: false });
}

/**
 * The reviews a `fix` of an approved head is to work (#85): every verdict review a launcher `review` run posted, by ID. The
 * run is told these and no one's say-so about who wrote a thread. Empty for a head that isn't approved.
 */
export function approvedReviewIds(state: TicketState, history: History, repo: string, config: DecideConfig): number[] {
  const pr = state.pr;
  if (pr === undefined) return [];
  const runs = history.filter((run) => run.repo === repo && run.issue === state.issue);
  if (latestVerdict(pr, runs, config)?.value !== "approve") return [];
  return [...new Set(trustedVerdicts(pr, runs, config).map((verdict) => verdict.reviewId))];
}

// ---- The sweep (#65) ----

/**
 * A ticket that changed less than this long ago is left to the normal path, so the rescue log shows mostly real misses. Not
 * only: `idleSince()` sees comments, recorded runs and the label, and nothing else (#82). A new PR head, checks turning
 * green and a 👍 can all be the first step a round takes within seconds of the change, so a review or conflict fix of a
 * new head, a merge or failing-checks hand-back after checks finish, and a build from a 👍 can be logged as a
 * `sweep rescue` without a missed event, with an `idleMs` counted from the last thing it can see.
 */
export const SWEEP_QUIET_MS = 2 * 60_000;
/** How long an approved PR may wait on checks that are `pending` or `unknown` before a person is told. */
export const STUCK_CHECKS_MS = 60 * 60_000;

/** An ISO time as milliseconds, or `undefined` when it is missing or isn't one. */
function timeOf(iso: string | undefined): number | undefined {
  if (iso === undefined) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

/** Milliseconds since the newest thing that happened on the ticket (a comment, a recorded run, the label), or `undefined`. */
function idleSince(event: Sweep, state: TicketState, runs: readonly RunRecord[]): number | undefined {
  const times = [
    ...state.comments.map((comment) => timeOf(comment.createdAt)),
    ...(state.pr?.comments ?? []).map((comment) => timeOf(comment.createdAt)),
    ...runs.flatMap((run) => [timeOf(run.startedAt), timeOf(run.finishedAt)]),
    timeOf(event.label?.at),
  ].filter((time): time is number => time !== undefined);
  return times.length === 0 ? undefined : Math.max(0, event.now - times.reduce((a, b) => Math.max(a, b)));
}

/**
 * One round of the sweep over one ticket (#65): the one step it is owed, read from `state` and the ledger as they are now,
 * or `ignore`. It adds no rules of its own about *how* a step is decided. Each step goes through the function the event
 * for it would have gone through, so a missed doorbell and a sweep reach the same answer. The sweep only decides *which*
 * of them to ask, and guards against asking again for something already tried.
 */
function onSweep(event: Sweep, state: TicketState, runs: readonly RunRecord[], config: DecideConfig): Decision {
  if (event.issue !== state.issue) return ignore("the sweep is for another ticket");
  if (!state.open) return ignore("the issue is closed");
  const wanted = config.triggerLabel.toLowerCase();
  if (!state.labels.some((label) => label.toLowerCase() === wanted)) return ignore("the trigger label is no longer on the issue");
  const idle = idleSince(event, state, runs);
  if (idle !== undefined && idle < SWEEP_QUIET_MS) return ignore("the ticket changed a moment ago, so the normal path gets the first go");
  const owed = owedStep(event, state, runs, config);
  return owed.action === "ignore" || idle === undefined ? owed : { ...owed, idleMs: idle };
}

function owedStep(event: Sweep, state: TicketState, runs: readonly RunRecord[], config: DecideConfig): Decision {
  // The ticket's latest step that a `Runner` carries out. One that didn't end `done` waits for a person: the sweep never
  // starts a failure again (the launcher's one second try, #110, is made by its own follow-up, and #64's by recovery), so
  // what counts as new is limited to what a person did after it (a command, a push, the label), and an old approval that a
  // thrown run never used up can't start the step again every round.
  const latest = runs.filter((run) => RESTARTABLE.has(run.command)).at(-1);
  const stuck = latest !== undefined && latest.outcome !== "done" ? latest : undefined;

  const typed = sweepCommand(event, state, runs, config, stuck);
  if (typed !== undefined) return typed;
  if (stuck !== undefined) {
    const told = missingHandback(stuck, state, runs, config);
    if (told !== undefined) return told;
  } else {
    const thumbs = sweepThumbs(event, state, runs, config);
    if (thumbs !== undefined) return thumbs;
    // The label added to a plan that was already waiting, or a read that failed when the plan was posted (#177).
    const labelApproved = labelBuild(state, runs, config);
    if (labelApproved?.action === "build") return labelApproved;
  }
  const labelled = sweepLabel(event, state, runs, config);
  if (labelled !== undefined) return labelled;
  if (stuck !== undefined) {
    const unblocked = sweepUnblocked(event, state, runs, config, stuck);
    if (unblocked !== undefined) return unblocked;
  }
  return sweepPr(event, state, runs, config, stuck);
}

/**
 * A comment's ID is higher than every comment the launcher posted about `stuck` since; with none recorded, it is later in
 * time than the run's end, or its start when it has no end (#82: a run `recover.ts` recorded as `cancelled` has neither
 * comments nor a `finishedAt`, and without the fallback no comment would ever count as newer).
 */
function newerThan(stuck: RunRecord, runs: readonly RunRecord[]): (comment: Comment) => boolean {
  // A `review` run lists review IDs, which are not comment IDs and can't be compared with them.
  const ids = runs
    .slice(Math.max(runs.indexOf(stuck), 0))
    .filter((run) => run.command !== "review")
    .flatMap((run) => run.commentIds);
  const boundary = ids.length === 0 ? undefined : ids.reduce((a, b) => Math.max(a, b));
  const end = timeOf(stuck.finishedAt) ?? timeOf(stuck.startedAt);
  return (comment) => {
    if (boundary !== undefined) return comment.id > boundary;
    const at = timeOf(comment.createdAt);
    return end !== undefined && at !== undefined && at > end;
  };
}

/**
 * A command nobody acted on: `/approve` and `/changes` on the issue, and `/retry` and `/answer` on the issue or the PR. A
 * `/retry` or `/answer` counts only for a step that is stuck: for any other ticket there is nothing to restart, and one
 * that was dropped while a step was running (ADR 0003) must not be answered late. Newest first, the first that starts
 * something wins, and each goes through `onComment`, which checks the author's numeric ID, the ledger and the ticket.
 */
function sweepCommand(event: Sweep, state: TicketState, runs: readonly RunRecord[], config: DecideConfig, stuck: RunRecord | undefined): Decision | undefined {
  const after = stuck === undefined ? undefined : newerThan(stuck, runs);
  const found: { comment: Comment; issue: number }[] = [];
  const consider = (comment: Comment, issue: number, names: readonly string[]): void => {
    const name = parseCommand(comment.body)?.name;
    if (name === undefined || !names.includes(name)) return;
    if (after !== undefined && !after(comment)) return;
    found.push({ comment, issue });
  };
  for (const comment of state.comments) consider(comment, state.issue, stuck === undefined ? ["approve", "changes"] : ["approve", "changes", "retry", "answer"]);
  if (stuck !== undefined && state.pr !== undefined) {
    for (const comment of state.pr.comments ?? []) consider(comment, state.pr.number, ["retry", "answer"]);
  }
  for (const { comment, issue } of found.sort((a, b) => b.comment.id - a.comment.id)) {
    const decision = onComment(
      {
        type: "comment",
        repo: event.repo,
        // Never validated or recorded: `onComment` reads the comment from `state` by `commentId`, and nothing else.
        id: `${event.id}:comment:${comment.id}`,
        issue,
        commentId: comment.id,
        authorId: comment.authorId,
        body: comment.body,
        updatedAt: new Date(event.now).toISOString(),
      },
      state,
      runs,
      config,
    );
    if (decision.action !== "ignore") return decision;
  }
  return undefined;
}

/**
 * What a person is owed to be told about a step that didn't end `done`: the hand-back its follow-up should have posted
 * (#54, #62). It is the same function a `run-finished` event goes through, so the words are the same, and it is recorded
 * under the same ID, so a person is told once. A `cancelled` step is a stop of the launcher, not a failure: its claim
 * carries on at the next start, and a claim dropped because it no longer made sense isn't news.
 */
function missingHandback(stuck: RunRecord, state: TicketState, runs: readonly RunRecord[], config: DecideConfig): Decision | undefined {
  if (stuck.outcome === "cancelled") return undefined;
  if (stuck.runId !== undefined && handedBack(runs, { kind: "failed-run", runId: stuck.runId })) return undefined;
  // A person who stopped the ticket after the run doesn't need to be told it failed (#82). Only here: the event path still
  // reports a failure on a stopped ticket, on purpose (`onFailedRun`).
  if (stoppedAfter(state, runs, config, timeOf(stuck.finishedAt) ?? timeOf(stuck.startedAt))) return undefined;
  const decision = onRunFinished(runFinishedEvent(stuck), state, runs, config);
  return decision.action === "ignore" ? undefined : decision;
}

/**
 * A 👍 on the latest launcher plan that nothing acted on, through `onReaction`. Only for a plan no `build` was ever
 * recorded for: a build that threw before it started leaves its reaction unused (so it can start again by hand), and a
 * sweep must not be what starts it again, round after round.
 */
function sweepThumbs(event: Sweep, state: TicketState, runs: readonly RunRecord[], config: DecideConfig): Decision | undefined {
  const plan = latestPlan(state, runs);
  const planComment = plan === undefined ? undefined : state.comments[plan.index];
  if (plan === undefined || planComment === undefined) return undefined;
  if (runs.some((run) => run.command === "build" && run.planId === plan.id)) return undefined;
  const thumbs = (planComment.reactions ?? []).filter((reaction) => reaction.content === "+1").sort((a, b) => b.id - a.id);
  for (const reaction of thumbs) {
    const decision = onReaction(
      {
        type: "reaction",
        repo: event.repo,
        id: `${event.id}:reaction:${reaction.id}`,
        issue: state.issue,
        commentId: planComment.id,
        reactionId: reaction.id,
        userId: reaction.userId,
        content: reaction.content,
        createdAt: new Date(event.now).toISOString(),
      },
      state,
      runs,
      config,
    );
    if (decision.action !== "ignore") return decision;
  }
  return undefined;
}

/**
 * A label nobody acted on: one that was added after the latest `pickup` ended (adding it again is how a new plan is asked
 * for), by an allowlisted numeric ID that the tracker could read. `TicketState.labels` has names only, so without the
 * actor a sweep would let anyone who can label an issue start work (ADR 0003): with no actor it starts nothing. A `/stop`
 * after the label, or one with no time, also stops it. A `pickup` with no time on record counts as having acted on it.
 */
function sweepLabel(event: Sweep, state: TicketState, runs: readonly RunRecord[], config: DecideConfig): Decision | undefined {
  const label = event.label;
  if (label === undefined || !isAllowlisted(config, label.actorId) || state.pr?.open) return undefined;
  const at = timeOf(label.at);
  if (at === undefined) return undefined;
  // A `pickup` with no time on record counts as having acted on it: with nothing to compare, the sweep starts nothing.
  if (labelActedOn(at, runs) !== "no") return undefined;
  if (stoppedAfter(state, runs, config, at)) return undefined;
  const decision = pickupOrHandback(state, runs, config, undefined);
  return decision.action === "ignore" ? undefined : decision;
}

/**
 * The blockers of a ticket whose latest step is a plan run that stopped because of them (#107): a `pickup` that ended
 * `question`, was not itself started by the sweep for closed blockers, and posted a comment whose last marker is
 * `result=blocked` (the same test `onQuestion` makes), for an issue whose `## Blockers` names only plain `#N` of this repo,
 * few enough to read. `undefined` for anything else.
 */
function blockedOn(state: TicketState, stuck: RunRecord | undefined): number[] | undefined {
  if (stuck?.command !== "pickup" || stuck.outcome !== "question" || stuck.unblocked === true || state.body === undefined) return undefined;
  const posted = new Set(stuck.commentIds);
  const blocked = state.comments.some((comment) => {
    if (!posted.has(comment.id)) return false;
    const last = parseMarkers(comment.body).at(-1);
    return last?.kind === "result" && last.value === "blocked";
  });
  return blocked ? sameRepoBlockers(state.body) : undefined;
}

/**
 * The blockers whose state the sweep is to read for this ticket (#107), or `undefined` when it needs none. The launcher
 * calls it first, so it asks the tracker only for a ticket the sweep could start a plan on. Every other guard is `decide()`'s.
 */
export function blockersToRead(repo: string, state: TicketState, history: History, config: DecideConfig): number[] | undefined {
  if (!state.open || state.pr?.open === true) return undefined;
  const wanted = config.triggerLabel.toLowerCase();
  if (!state.labels.some((label) => label.toLowerCase() === wanted)) return undefined;
  const runs = history.filter((run) => run.repo === repo && run.issue === state.issue);
  const latest = runs.filter((run) => RESTARTABLE.has(run.command)).at(-1);
  return latest !== undefined && latest.outcome !== "done" ? blockedOn(state, latest) : undefined;
}

/**
 * A plan run that stopped on blockers that have all closed since (#107): the one place the sweep starts a step again after
 * one that didn't end `done`. Everything a first plan needs holds again: the label was added by an allowlisted numeric ID
 * the tracker could read, no `/stop` came after the blocked run was decided, no PR is open and the plan rounds aren't used
 * up (`pickupOrHandback`). The blocker numbers come from the issue body, so they only choose what to read: a number the
 * tracker didn't report, or one that is still open, starts nothing. The plan it starts is marked `unblocked`, so if it is
 * blocked again the ticket waits for a person.
 */
function sweepUnblocked(event: Sweep, state: TicketState, runs: readonly RunRecord[], config: DecideConfig, stuck: RunRecord): Decision | undefined {
  const blockers = blockedOn(state, stuck);
  if (blockers === undefined || event.blockers === undefined) return undefined;
  if (!blockers.every((number) => event.blockers?.[number] === false)) return undefined;
  const label = event.label;
  if (label === undefined || !isAllowlisted(config, label.actorId) || state.pr?.open) return undefined;
  if (haltReason(state, runs, config, pickupStopPosition(stuck, state, runs)) !== undefined) return undefined;
  const decision = pickupOrHandback(state, runs, config, undefined);
  if (decision.action !== "pickup") return decision.action === "ignore" ? undefined : decision;
  return { ...decision, reason: "every blocker of the ticket is closed", unblocked: true };
}

/**
 * Whether a `pickup` already acted on a label added at `at` (#82): the latest `pickup` ended (or, with no end, started) at
 * or after it. `unknown` is a `pickup` with no time on record. Shared by `sweepLabel()` and `onLabelled()`, so a label event
 * that rings again after a restart, when the deduper is empty, starts no second plan.
 */
function labelActedOn(at: number, runs: readonly RunRecord[]): "yes" | "no" | "unknown" {
  const lastPickup = runs.filter((run) => run.command === "pickup").at(-1);
  if (lastPickup === undefined) return "no";
  const acted = timeOf(lastPickup.finishedAt) ?? timeOf(lastPickup.startedAt);
  if (acted === undefined) return "unknown";
  return acted >= at ? "yes" : "no";
}

/**
 * A person's `/stop` posted after `at` (ms since the epoch), by an allowlisted numeric ID and not one a launcher run posted
 * (#82). A `/stop` with no time on record counts as after, and so does any `/stop` when `at` is unknown: the sweep stays
 * quiet when it can't tell.
 */
function stoppedAfter(state: TicketState, runs: readonly RunRecord[], config: DecideConfig, at: number | undefined): boolean {
  const launcher = postedByLauncher(runs);
  return state.comments.some((comment) => {
    if (!isHumanCommand(comment, launcher, config) || parseCommand(comment.body)?.name !== "stop") return false;
    const posted = timeOf(comment.createdAt);
    return at === undefined || posted === undefined || posted > at;
  });
}

/**
 * The open PR's head: its review, and then what its verdict leads to (`fix`, `merge`, or the hand-back when something has
 * to be settled by a person), each through the function the event for it goes through. A conflict comes first (#66), even
 * after a `review` or `fix` that didn't finish; otherwise, after one that didn't end `done` for this head nothing
 * starts: that waits for a person's `/retry` or a new push. Checks that stay
 * `pending` or `unknown` on an approved PR for more than `STUCK_CHECKS_MS` are told to a person once.
 */
function sweepPr(event: Sweep, state: TicketState, runs: readonly RunRecord[], config: DecideConfig, stuck: RunRecord | undefined): Decision {
  const pr = state.pr;
  if (pr === undefined || !pr.open) return ignore("there's no open PR");
  // A `sync` that didn't finish waits for a person, unless the base branch has moved since: that is a new pair (#66). One that
  // stopped to ask waits for its answer however far the base branch moves.
  if (stuck?.command === "sync" && stuck.headSha === pr.headSha && (stuck.outcome === "question" || stuck.baseSha === pr.baseSha)) {
    return ignore("the latest conflict fix of this head didn't finish; it waits for a /retry, an /answer or a new push");
  }
  // Before the check below, as the plan has it (#66): a conflicting PR whose last review or fix didn't finish still gets its
  // `sync` or its hand-back, because a `/retry` of that review or fix would spend a run on a PR that can't merge.
  const conflict = conflictStep(state, runs, config, pr);
  if (conflict !== undefined) return conflict;
  // An extra fix of an approved head (#85) that didn't finish stops waiting once the reviewer's threads are gone, so
  // resolving them by hand lets the PR merge.
  const settled =
    stuck?.command === "fix" && latestVerdict(pr, runs, config)?.value === "approve" && reviewerThreads(pr, runs, config)?.length === 0;
  if ((stuck?.command === "review" || stuck?.command === "fix") && stuck.headSha === pr.headSha && !settled) {
    return ignore(`the latest ${stuck.command} of this head didn't finish; it waits for a /retry or a new push`);
  }
  if (!runs.some((run) => run.command === "review" && run.headSha === pr.headSha && run.outcome === "done")) {
    return reviewHead(state, runs, config, pr, event.now);
  }
  const next = unrecordedReview(state, runs, config) ?? onVerdict(state, runs, config, { allowFix: true });
  if (next.action !== "ignore") return next;
  return stuckChecks(event, state, runs, config) ?? next;
}

/**
 * What a PR whose head conflicts with its base branch is owed (#66): a `sync`, which merges the default branch into the PR
 * branch, before any review, fix or merge, because none of them can finish on a conflicting PR. `undefined` when the PR
 * isn't `conflicting` (an `unknown` conflict starts nothing and is looked at again next time). For a conflicting PR it
 * always answers, `ignore` included, so the steps after it don't run on a PR that can't merge.
 *
 * - The ticket must not be stopped, and a `fix` or `sync` of this head that stopped to ask something waits for its answer.
 * - With every agent review used there is no review left to check a merge, so the PR is handed back, once per PR (ADR 0009).
 * - One head and base-branch tip get one automatic `sync`, whatever its outcome: a failed or cut-off one is said once, and only
 *   a person's `/retry` starts it again, apart from the one second try after a failure that may pass (#110). A base
 *   branch that has moved is a new pair. If a `sync` ended `done` and the same head still conflicts, it pushed nothing,
 *   so a person is told once.
 *
 * The new head the push makes gets a review before any merge: the approval of the old head is tied to its SHA.
 */
function conflictStep(state: TicketState, runs: readonly RunRecord[], config: DecideConfig, pr: PrState): Decision | undefined {
  if (!pr.open || pr.conflict !== "conflicting") return undefined;
  const halted = haltReason(state, runs, config);
  if (halted !== undefined) return ignore(halted);
  const latest = runs.filter((run) => RESTARTABLE.has(run.command)).at(-1);
  if (latest?.outcome === "question" && (latest.command === "fix" || latest.command === "sync") && latest.headSha === pr.headSha) {
    return ignore("a question about this PR is waiting for your answer, so its conflict isn't fixed until you answer");
  }
  const rounds = trustedVerdicts(pr, runs, config).length;
  const max = config.limits.maxPrRounds;
  if (rounds >= max) {
    // No `sha`: the hand-back about the reviews running out looks for one, and this one must not stand in for it.
    const about: HandbackSubject = { kind: "conflict-no-reviews", pr: pr.number };
    if (handedBack(runs, about)) return ignore("the PR was already handed back with a conflict and no agent reviews left");
    return {
      action: "handback",
      reason: `the PR conflicts with its base branch and ${rounds} agent reviews are used (limit ${max}), so no review is left to check a fix; it goes to the human (ADR 0009)`,
      issue: state.issue,
      pr: pr.number,
      ...handbackFields(about),
    };
  }
  if (pr.baseSha === undefined) return ignore("the base branch's tip couldn't be read, so a conflict fix can't be recorded");
  const tried = runs.filter((run) => run.command === "sync" && run.headSha === pr.headSha && run.baseSha === pr.baseSha);
  if (tried.length > 0) {
    if (!tried.some((run) => run.outcome === "done")) return ignore("a conflict fix of this head and base branch was already tried");
    const about: HandbackSubject = { kind: "conflict-left", pr: pr.number, headSha: pr.headSha, baseSha: pr.baseSha };
    if (handedBack(runs, about)) return ignore("the conflict fix pushed nothing and a person was already told");
    return {
      action: "handback",
      reason: "the conflict fix finished, but the PR still conflicts with its base branch",
      issue: state.issue,
      pr: pr.number,
      ...handbackFields(about),
    };
  }
  return {
    action: "sync",
    reason: "the PR conflicts with its base branch",
    issue: state.issue,
    pr: pr.number,
    sha: pr.headSha,
    baseSha: pr.baseSha,
  };
}

function stuckChecks(event: Sweep, state: TicketState, runs: readonly RunRecord[], config: DecideConfig): Decision | undefined {
  const pr = state.pr;
  if (pr === undefined || !pr.open || (pr.checks !== "pending" && pr.checks !== "unknown")) return undefined;
  if (latestVerdict(pr, runs, config)?.value !== "approve") return undefined;
  if (haltReason(state, runs, config) !== undefined) return undefined;
  // Not `headSha`: the other hand-backs on a head look for one, and this one must not stand in for them.
  const about: HandbackSubject = { kind: "checks-stuck", pr: pr.number, headSha: pr.headSha };
  if (handedBack(runs, about)) return undefined;
  const review = runs.filter((run) => run.command === "review" && run.outcome === "done" && run.headSha === pr.headSha).at(-1);
  const since = timeOf(review?.finishedAt) ?? timeOf(review?.startedAt);
  if (since === undefined || event.now - since <= STUCK_CHECKS_MS) return undefined;
  return {
    action: "handback",
    reason:
      `the PR is approved, but its checks have been ${pr.checks} for over an hour. It merges by itself once they pass, ` +
      "so look at why they haven't",
    issue: state.issue,
    pr: pr.number,
    ...handbackFields(about),
  };
}

// ---- The merge gate (ADR 0010) ----

/** How many times a refusal that passes by itself ("base branch was modified") is tried again for one head (#114, ADR 0010). */
export const MAX_MERGE_RETRIES = 3;

/**
 * Whether a merge of this head counts as tried (ADR 0010). A `merge` record that ended anything but `cancelled` does, so an
 * outcome this code doesn't know fails closed. A `cancelled` one is a quiet retry (#114): it counts only once more than
 * `MAX_MERGE_RETRIES` of them are on record, which is when the usual hand-back has been posted.
 */
function mergeTried(runs: readonly RunRecord[], headSha: string): boolean {
  const merges = runs.filter((run) => run.command === "merge" && run.headSha === headSha);
  return merges.some((run) => run.outcome !== "cancelled") || merges.length > MAX_MERGE_RETRIES;
}

/** `handback` is true for a failure a person has to settle; false for one that may pass by itself or needs nothing said. */
export type MergeGate = { ok: true } | { ok: false; reason: string; handback: boolean };

/**
 * Every ADR 0010 condition, for the PR's current head in `state`. The launcher calls this again on a fresh read just
 * before it merges. Anything it can't establish is a failure, never a pass.
 */
export function checkMerge(repo: string, state: TicketState, history: History, config: DecideConfig): MergeGate {
  return mergeGate(state, history.filter((run) => run.repo === repo && run.issue === state.issue), config);
}

/**
 * `threads: false` leaves out condition 3 only (#85), to ask whether the PR would merge once its threads are dealt with,
 * `phoneCheck: false` leaves out the phone check (#100), to ask whether it is all that is left, and `holdPaths: false` the
 * hold on an auto-approved PR's paths (#177), likewise. Nothing that merges uses any of them: `checkMerge` and the decision
 * to merge always run the whole gate.
 */
function mergeGate(
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
  options: { threads?: boolean; lastingOnly?: boolean; phoneCheck?: boolean; holdPaths?: boolean } = {},
): MergeGate {
  const wait = (reason: string): MergeGate => ({ ok: false, reason, handback: false });
  const back = (reason: string): MergeGate => ({ ok: false, reason, handback: true });
  const pr = state.pr;
  if (pr === undefined || !pr.open) return wait("there's no open PR");
  // 1. The latest trusted verdict for this head approves.
  const latest = latestVerdict(pr, runs, config);
  if (latest?.value !== "approve") return wait("the latest trusted verdict for the current head isn't an approval");
  // A conflicting PR can't merge, and GitHub doesn't run its checks. `unknown` waits for the next look, never merges (#66).
  // `lastingOnly` (a resume or a /retry of the extra fix, #85) skips this and the checks: `unknown` and `pending` pass by themselves.
  if (options.lastingOnly !== true && pr.conflict !== "none") {
    return wait(pr.conflict === "conflicting" ? "approved, but the PR conflicts with its base branch" : "approved, but GitHub hasn't said whether the PR conflicts with its base branch");
  }
  // 2. The checks pass.
  if (options.lastingOnly !== true && pr.checks !== "green") return wait(`approved, but the checks are ${pr.checks}`);
  // 5. Not stopped, and the trigger label is still on.
  const halted = haltReason(state, runs, config);
  if (halted !== undefined) return wait(halted);
  if (mergeTried(runs, pr.headSha)) return wait("a merge of this head was already tried");
  if (runs.some((run) => run.command === "ready" && run.headSha === pr.headSha)) {
    return wait("this head was handed to the human for review before the launcher merged, so it stays with them");
  }
  // 3. No unresolved thread.
  if (options.threads !== false) {
    if (pr.unresolvedThreads === undefined) return back("its review threads couldn't all be read");
    if (pr.unresolvedThreads > 0) {
      return back(`${pr.unresolvedThreads} review thread${pr.unresolvedThreads === 1 ? " is" : "s are"} unresolved`);
    }
  }
  // 4. Within the review budget; an approve from the last allowed review counts.
  const rounds = trustedVerdicts(pr, runs, config).length;
  if (rounds > config.limits.maxPrRounds) return back(`${rounds} agent reviews were used (limit ${config.limits.maxPrRounds})`);
  // 6. The build followed the latest launcher plan, approved by a person or by the label, and the issue body hasn't changed
  // since. A label that couldn't be read passes by itself, so `lastingOnly` skips it.
  const plan = planProblem(state, runs, config);
  if (plan !== undefined && !(plan.wait === true && options.lastingOnly === true)) return plan.wait === true ? wait(plan.reason) : back(plan.reason);
  // The paths a person has to look at on an auto-approved PR (#177). `lastingOnly` skips it, as for the phone check.
  if (options.lastingOnly !== true && options.holdPaths !== false) {
    const hold = pathHold(state, runs, config, pr).kind;
    if (hold !== "none") return wait(hold === "held" ? "approved, but it changes paths a person has to approve" : "approved, but its changed files couldn't be read yet");
  }
  // The phone check, where the project holds for one (#100). Last, so anything else wrong is said first. `lastingOnly` skips
  // it: a fix pushes a new head, which needs its own check.
  if (options.lastingOnly !== true && options.phoneCheck !== false && phoneCheckHold(state, runs, config, pr) !== "none") {
    return wait("approved, but the phone check isn't confirmed");
  }
  return { ok: true };
}

function latestVerdict(pr: PrState, runs: readonly RunRecord[], config: DecideConfig): Verdict | undefined {
  return trustedVerdicts(pr, runs, config)
    .filter((verdict) => verdict.sha === pr.headSha)
    .at(-1);
}

function latestBuild(runs: readonly RunRecord[]): RunRecord | undefined {
  return runs.filter((run) => run.command === "build" && run.outcome === "done").at(-1);
}

/**
 * Why no further step may start (ADR 0010, Stopping), or `undefined`. The ticket is stopped by its trigger label being
 * gone, or by a person's `/stop` posted after comment index `after`. For a PR step (`review`, `fix`, `merge`) that is
 * the `/approve` the latest build ran on (with no build on record, any `/stop` counts); for a plan step (`build` on
 * `/approve`, `pickup` on `/changes`) it is the latest plan. Adding the label again starts a new plan, which a `/stop`
 * before it doesn't block: that is how a stopped ticket is restarted.
 */
function haltReason(
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
  after: number = approvalIndex(state, runs),
): string | undefined {
  const wanted = config.triggerLabel.toLowerCase();
  if (!state.labels.some((label) => label.toLowerCase() === wanted)) return "the trigger label is no longer on the issue";
  const launcher = postedByLauncher(runs);
  const stop = state.comments
    .slice(after + 1)
    .some((comment) => isHumanCommand(comment, launcher, config) && parseCommand(comment.body)?.name === "stop");
  return stop ? "the ticket was stopped with /stop" : undefined;
}

/**
 * Where the approval the latest build ran on sits in the comments, or -1 when there's no build or it's gone (so any
 * `/stop` counts). For a `/approve` that is the comment itself. A 👍 has no place among the comments, so it is the plan
 * comment it was given on: a `/stop` after that plan stops the ticket, as for a build started by a `/approve`.
 */
function approvalIndex(state: TicketState, runs: readonly RunRecord[]): number {
  const build = latestBuild(runs);
  // The label (#177) approved what the plan step had read, so any `/stop` after that counts.
  if (build?.approvedBy === "label") {
    const pickup = runs.filter((run) => run.command === "pickup" && run.outcome === "done" && run.planId === build.planId).at(-1);
    return state.comments.findIndex((comment) => comment.id === pickup?.seenCommentId);
  }
  if (build?.triggerReactionId !== undefined) {
    return build.planId === undefined ? -1 : planIndexOf(state, runs, build.planId);
  }
  const approval = build?.triggerCommentId;
  return approval === undefined ? -1 : state.comments.findIndex((comment) => comment.id === approval);
}

/** Condition 6, as the reason it fails, or `undefined` when it holds. */
function planProblem(state: TicketState, runs: readonly RunRecord[], config: DecideConfig): LabelProblem | undefined {
  const build = latestBuild(runs);
  if (build === undefined) return { reason: "no launcher build is recorded for this ticket" };
  const plan = latestPlan(state, runs);
  if (plan === undefined || build.planId !== plan.id) return { reason: "the build didn't follow the latest plan" };
  // A build the label approved (#177) stands only while the label does. There is no comment or 👍 to read.
  if (build.approvedBy === "label") return labelProblem(plan.id, state, runs, config);
  // A build a 👍 approved stands on what the ledger recorded: the launcher checked the reaction (a `+1` from an
  // allowlisted ID on this plan) before it started the build, and removing it afterwards takes nothing back (ADR 0010
  // condition 6, amended 2026-12-08). A `/approve` is read again, so deleting or editing it still stops the merge.
  if (build.triggerReactionId === undefined) {
    const approval = state.comments.find((comment) => comment.id === build.triggerCommentId);
    const command = approval === undefined ? undefined : parseCommand(approval.body);
    if (
      approval === undefined ||
      !isHumanCommand(approval, postedByLauncher(runs), config) ||
      command?.name !== "approve" ||
      (command.planId !== undefined && command.planId !== plan.id)
    ) {
      return { reason: "the approval the build ran on is gone or isn't a person's /approve" };
    }
  }
  const body = planBodyProblem(plan.id, state, runs);
  return body === undefined ? undefined : { reason: body };
}

/**
 * The part of condition 6 about the issue body, as the reason it fails, or `undefined` when it holds (#106): the `pickup`
 * run that wrote plan `planId` recorded the body's hash, and the body is still that one. Shared by the merge gate and by
 * `approveLatestPlan()`, so an edit is found when the plan is approved and not only after the whole build.
 */
function planBodyProblem(planId: string, state: TicketState, runs: readonly RunRecord[]): string | undefined {
  const pickup = runs.filter((run) => run.command === "pickup" && run.outcome === "done" && run.planId === planId).at(-1);
  if (pickup?.bodyHash === undefined) return NO_BODY_HASH;
  if (pickup.bodyHash !== state.bodyHash) return "the issue body was edited after the plan was written";
  return undefined;
}

const NO_BODY_HASH = "the issue body the plan was written from wasn't recorded";
