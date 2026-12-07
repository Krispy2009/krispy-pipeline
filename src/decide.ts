import { parseCommand } from "./commands.js";
import type { Project } from "./config.js";
import type { LauncherEvent } from "./events.js";
import { lastMarker, parseMarkers } from "./markers.js";
import type { History, PrState, RunCommand, RunOutcome, RunRecord, TicketState } from "./state.js";

/**
 * The launcher's brain (ADR 0008): given an event, the ticket's current state and the run ledger, choose the one next
 * step. Pure: no I/O, no `Tracker`, no GitHub client, no clock. Anything this needs comes in as an argument.
 *
 * An event is a doorbell, not the truth. It says what changed, so every check here (who wrote a comment, what it says,
 * which commit is the head, whether a verdict counts) runs against `state`, never the event's payload. Commands count
 * by numeric user ID, verdicts by the run ledger, and each command comment counts once (ADR 0003).
 *
 * `ready` means "request the human's review". Nothing here, and nothing a caller does with a `Decision`, marks a PR
 * ready or merges it yet. ADR 0010 makes the launcher merge an approved, green PR instead; #37 replaces `ready` with that.
 */

export type Action = "pickup" | "build" | "review" | "fix" | "ready" | "handback" | "ignore";

export interface Decision {
  action: Action;
  /** One plain sentence for the log and, for `handback`, the comment to the human. */
  reason: string;
  issue?: number;
  /** `build`: the plan the approval names. */
  planId?: string;
  /** `review`, `fix` and `ready`: the PR and the head the step is for. */
  pr?: number;
  sha?: string;
  /** The command comment this decision acts on. The ledger records it so an edited copy never fires again. */
  triggerCommentId?: number;
}

/** A run ended. Not a source event: the main loop feeds it in so a finished review can lead to `fix` or `ready`. */
export interface RunFinished {
  type: "run-finished";
  repo: string;
  id: string;
  issue: number;
  command: RunCommand;
  outcome: RunOutcome;
}

export type DecideEvent = LauncherEvent | RunFinished;

export type DecideConfig = Pick<Project, "auth" | "commandUserIds" | "reviewerBotUserId" | "limits" | "triggerLabel">;

type Comment = TicketState["comments"][number];

const ignore = (reason: string): Decision => ({ action: "ignore", reason });

export function decide(
  event: DecideEvent,
  state: TicketState,
  history: History,
  config: DecideConfig,
): Decision {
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
      return onVerdict(state, runs, config, { allowFix: false });
    case "run-finished":
      return onRunFinished(event, state, runs, config);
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
    if (runs.some((run) => run.command === "handback" && run.headSha === undefined)) {
      return ignore("the ticket was already handed back after the plan rounds ran out");
    }
    return {
      action: "handback",
      reason: `${rounds} plan rounds are used (limit ${max}); the ticket goes back to the human`,
      issue: state.issue,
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
  if (event.issue !== state.issue) return ignore("the comment is on another ticket");
  const index = state.comments.findIndex((comment) => comment.id === event.commentId);
  const comment = state.comments[index];
  if (comment === undefined) return ignore("the comment no longer exists");
  if (postedByLauncher(runs).has(comment.id)) return ignore("the comment was posted by a launcher run, so it isn't a human command");
  if (runs.some((run) => run.triggerCommentId === comment.id)) return ignore("the command in this comment was already acted on");
  if (!isAllowlisted(config, comment.authorId)) return ignore("the comment's author isn't allowlisted");
  if (!state.open) return ignore("the issue is closed");
  const command = parseCommand(comment.body);
  if (command === undefined) return ignore("the comment holds no command");
  if (command.name === "approve") return onApprove(command.planId, comment, index, state, runs, config);
  if (command.name === "changes") return onChanges(comment, index, state, runs, config);
  return ignore(`/${command.name} isn't handled yet`);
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
  const launcher = postedByLauncher(runs);
  const revising = state.comments
    .slice(plan.index + 1)
    .some((later) => isHumanCommand(later, launcher, config) && parseCommand(later.body)?.name === "changes");
  if (revising) return ignore("changes were requested on the latest plan, so it needs revising first");
  if (state.pr?.open) return ignore("a PR is already open for this ticket");
  if (runs.some((run) => run.command === "build" && run.planId === plan.id && run.outcome === "done")) {
    return ignore(`plan ${plan.id} was already built`);
  }
  return { action: "build", reason: `plan ${plan.id} was approved`, issue: state.issue, planId: plan.id, triggerCommentId: comment.id };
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
  if (!pr.open) return ignore("the PR is closed");
  // The head in `state` wins: a late event for an older commit still means "look at the PR as it is now".
  if (runs.some((run) => run.command === "review" && run.headSha === pr.headSha && run.outcome === "done")) {
    return ignore("the current head was already reviewed");
  }
  const rounds = trustedVerdicts(pr, runs, config).length;
  const max = config.limits.maxPrRounds;
  if (rounds >= max) {
    // Once per ticket: a push after the hand-over shouldn't post the same handback again.
    if (runs.some((run) => run.command === "handback" && run.headSha !== undefined)) {
      return ignore("the PR was already handed back after the agent reviews ran out");
    }
    return {
      action: "handback",
      reason: `${rounds} agent reviews are used (limit ${max}); the PR goes to the human (ADR 0009)`,
      issue: state.issue,
      pr: pr.number,
      sha: pr.headSha,
    };
  }
  return { action: "review", reason: "the PR head changed", issue: state.issue, pr: pr.number, sha: pr.headSha };
}

function onRunFinished(
  event: RunFinished,
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
): Decision {
  if (event.issue !== state.issue) return ignore("the event is for another ticket");
  if (event.command !== "review" || event.outcome !== "done") return ignore("this run doesn't lead to a next step");
  return onVerdict(state, runs, config, { allowFix: true });
}

/** `changes` → `fix`; `approve` with green checks → `ready`. Only the latest trusted verdict for the current head counts. */
function onVerdict(
  state: TicketState,
  runs: readonly RunRecord[],
  config: DecideConfig,
  options: { allowFix: boolean },
): Decision {
  const pr = state.pr;
  if (pr === undefined || !pr.open) return ignore("there's no open PR");
  const latest = trustedVerdicts(pr, runs, config)
    .filter((verdict) => verdict.sha === pr.headSha)
    .at(-1);
  if (latest === undefined) return ignore("no trusted verdict for the current head");
  const target = { issue: state.issue, pr: pr.number, sha: pr.headSha };
  if (latest.value === "changes") {
    if (!options.allowFix) return ignore("the latest verdict asks for changes");
    if (runs.some((run) => run.command === "fix" && run.headSha === pr.headSha)) return ignore("this head was already fixed");
    return { action: "fix", reason: "the latest verdict for the current head asks for changes", ...target };
  }
  if (pr.checks !== "green") return ignore(`approved, but the checks are ${pr.checks}`);
  if (runs.some((run) => run.command === "ready" && run.headSha === pr.headSha)) return ignore("the human's review was already requested for this head");
  return { action: "ready", reason: "approved for the current head and the checks are green; request the human's review", ...target };
}
