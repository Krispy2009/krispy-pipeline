import { randomUUID } from "node:crypto";
import { requeue, type ActiveStore } from "./active.js";
import type { Project } from "./config.js";
import { mayPassOnRetry } from "./auto-retry.js";
import { checkAutoRetry, checkResume, decide, interruptedReason, runFinishedEvent, type Decision } from "./decide.js";
import { handedBack, runHandbackFields } from "./handback.js";
import type { Ledger } from "./ledger.js";
import type { Logger } from "./log.js";
import { readTicket } from "./read-ticket.js";
import type { LeftoverResult, Runner } from "./runner.js";
import type { Claim, RunRecord, TicketState } from "./state.js";
import type { Tracker } from "./tracker.js";

/**
 * Going through the claims a launcher left behind (#64): the steps it had taken on and never recorded, because it was
 * stopped, crashed or lost power. For each one, in the order it was claimed:
 *
 * 1. the ledger already holds the run's record (the launcher died between its two writes): the claim is dropped, unless
 *    the record is a failure that may pass (#110). Such a claim is the second try still owed: it is queued, dropped
 *    without a word on a stopped ticket or one that has moved on (a later step, a new PR head), or dropped with the usual
 *    hand-back;
 * 2. a step that had started: the Claude process it left, if any, is stopped first, and a `cancelled` record is written;
 * 3. the ticket is read again and the step checked against it (`checkResume`): if it no longer makes sense, it is dropped,
 *    and if the auto-approval label couldn't be checked, the claim stays on file and is looked at again (#177);
 * 4. a person is told, once, when the step was cut off a second time, when its Claude process couldn't be settled, or when
 *    a build had already opened its PR, or a build was cut off cleanly and the issue was edited since (a queued build of an
 *    edited issue is dropped instead: the sweep answers that approval);
 * 5. otherwise it is kept, and handed back to the launcher to queue again.
 *
 * Every write is safe to do twice, so a launcher that dies in the middle of this finds the claim again and finishes the
 * job. Nothing here reads a comment's text: the checks go through `decide.ts`.
 */

export interface RecoverDeps {
  active: ActiveStore;
  ledger: Ledger;
  tracker: Tracker;
  runner: Runner;
  log: Logger;
  iso: () => string;
  newId?: () => string;
  project: (repo: string) => Project | undefined;
  /** The launcher's own hand-back: posts the comment, then records it. */
  handback: (project: Project, decision: Decision, state: TicketState) => Promise<void>;
}

/** A claim to run again, with what the launcher needs to queue it. */
export interface Resumed {
  claim: Claim;
  project: Project;
  state: TicketState;
  decision: Decision;
}

export interface Recovery {
  resumed: Resumed[];
  /** Claims that couldn't be dealt with yet (the ticket couldn't be read, a write failed). They stay on file. */
  unread: Claim[];
}

/** The record of a step that was cut off. It carries no trigger comment or reaction, so the approval isn't used up. */
function cancelledRecord(claim: Claim): RunRecord {
  return {
    repo: claim.repo,
    issue: claim.issue,
    command: claim.command,
    outcome: "cancelled",
    runId: claim.runId,
    commentIds: [],
    // No `finishedAt`: nobody knows when it ended, and the time the machine was off isn't run time.
    ...(claim.startedAt === undefined ? {} : { startedAt: claim.startedAt }),
    ...(claim.command === "pickup" && claim.seenCommentId !== undefined ? { seenCommentId: claim.seenCommentId } : {}),
    ...(claim.answerCommentIds === undefined || claim.answerCommentIds.length === 0 ? {} : { answerCommentIds: [...claim.answerCommentIds] }),
    ...(claim.command === "build" && claim.planId !== undefined ? { planId: claim.planId } : {}),
    ...(claim.command === "build" && claim.approvedBy !== undefined ? { approvedBy: claim.approvedBy } : {}),
    ...(claim.headSha === undefined ? {} : { headSha: claim.headSha }),
    ...(claim.command !== "sync" || claim.baseSha === undefined ? {} : { baseSha: claim.baseSha }),
    ...(claim.autoRetry === true ? { autoRetry: true as const } : {}),
  };
}

export async function recoverClaims(deps: RecoverDeps, claims: readonly Claim[]): Promise<Recovery> {
  const { log } = deps;
  const resumed: Resumed[] = [];
  const unread: Claim[] = [];
  for (const claim of claims) {
    try {
      const again = await recoverOne(deps, claim);
      if (again === "later") unread.push(claim);
      else if (again !== "done") resumed.push(again);
    } catch (error) {
      // Whatever it was, the claim is still on file, and every step above can be done again.
      log.error("couldn't deal with a claim left behind; it stays on file and is looked at again", {
        repo: claim.repo,
        issue: claim.issue,
        command: claim.command,
        error,
      });
      unread.push(claim);
    }
  }
  return { resumed, unread };
}

async function recoverOne(deps: RecoverDeps, claim: Claim): Promise<Resumed | "done" | "later"> {
  const { active, ledger, tracker, runner, log } = deps;
  const where = { repo: claim.repo, issue: claim.issue, command: claim.command, attempt: claim.attempt };
  const project = deps.project(claim.repo);
  if (project === undefined) {
    log.warn("a claim left behind is for a repo with no project; it is dropped", where);
    await active.finish(claim.runId);
    return "done";
  }

  const history = [...(await ledger.load())];
  const own = history.filter((run) => run.runId === claim.runId);
  // 1. The launcher died after the record was written and before the claim was removed. A `cancelled` one doesn't end
  // it: the record of a step cut off is written before the step is looked at again.
  const ended = own.find((run) => run.outcome !== "cancelled");
  if (ended !== undefined) {
    if (ended.outcome === "failed" && mayPassOnRetry(ended.failureCode)) return retryOne(deps, claim, project, history, ended);
    log.info("a claim left behind is already in the ledger; it is dropped", { mark: "ignore", ...where });
    await active.finish(claim.runId);
    return "done";
  }
  if (handedBack(history, { kind: "interrupted", runId: claim.runId })) {
    log.info("a claim left behind was already handed back; it is dropped", { mark: "ignore", ...where });
    await active.finish(claim.runId);
    return "done";
  }

  // 2. A step that had started may have left Claude running, and may have done part of its work.
  const interrupted = claim.state === "running";
  let leftover: LeftoverResult = "gone";
  if (interrupted) {
    if (claim.process !== undefined) {
      try {
        leftover = runner.stopLeftover === undefined ? "unknown" : await runner.stopLeftover(claim.process);
      } catch (error) {
        log.error("couldn't settle the process an interrupted run left behind", { ...where, error });
        leftover = "unknown";
      }
      log.warn(`the process an interrupted run left behind: ${leftover}`, where);
    }
    if (own.length === 0) {
      const record = cancelledRecord(claim);
      await ledger.append(record);
      history.push(record);
      log.warn("a run was cut off; recorded as cancelled", { mark: "cancelled", ...where });
    }
  }

  // 3. What was true when the step was decided may not be true now.
  let state: TicketState;
  try {
    state = await readTicket(tracker, claim.repo, claim.issue, project);
  } catch (error) {
    log.warn("couldn't read the ticket of a claim left behind; it is looked at again later", { ...where, error });
    return "later";
  }
  const verdict = checkResume(claim, state, history, project);
  if (verdict.action === "drop") {
    log.info(`a claim left behind is dropped: ${verdict.reason}`, { mark: "ignore", ...where });
    await active.finish(claim.runId);
    return "done";
  }
  if (verdict.action === "later") {
    log.warn(`a claim left behind is looked at again later: ${verdict.reason}`, where);
    return "later";
  }

  // 4. A person is told once, and the claim goes with it. The record names the run, so a crash in between can't tell
  // them twice. It has no head SHA, so it isn't taken for the hand-back of a PR whose reviews ran out.
  const why =
    verdict.action !== "run"
      ? verdict.reason
      : leftover === "unknown"
        ? interruptedReason(claim.command, "process")
        : interrupted && claim.attempt >= 2
          ? interruptedReason(claim.command, "twice")
          : undefined;
  if (verdict.action !== "run" || why !== undefined) {
    const reason = why ?? "";
    const onPr = (claim.command === "review" || claim.command === "fix" || claim.command === "sync") && state.pr?.open === true;
    log.warn(`a claim left behind goes back to a person: ${reason}`, { mark: "handback", ...where });
    await deps.handback(
      project,
      {
        action: "handback",
        reason,
        issue: claim.issue,
        ...runHandbackFields({ kind: "interrupted", ...(onPr && state.pr !== undefined ? { pr: state.pr.number } : {}) }, claim.runId),
        ...(onPr && state.pr !== undefined ? { pr: state.pr.number } : {}),
      },
      state,
    );
    await active.finish(claim.runId);
    return "done";
  }

  // 5. Run it again. An attempt that was cut off is used up and the next one is a new run; a step that never started, or
  // was stopped cleanly, is the same attempt.
  const next = requeue(claim, {
    runId: interrupted ? (deps.newId ?? randomUUID)() : claim.runId,
    attempt: interrupted ? claim.attempt + 1 : claim.attempt,
    ...(interrupted ? { resumed: true } : {}),
    answerCommentIds: verdict.answerCommentIds.length > 0 ? verdict.answerCommentIds : undefined,
    // The approval that stands now replaces the claim's, whichever kind each is.
    ...(verdict.triggerCommentId === undefined ? {} : { triggerCommentId: verdict.triggerCommentId, triggerReactionId: undefined, approvedBy: undefined }),
    ...(verdict.triggerReactionId === undefined ? {} : { triggerReactionId: verdict.triggerReactionId, triggerCommentId: undefined, approvedBy: undefined }),
    ...(verdict.approvedBy === undefined ? {} : { approvedBy: verdict.approvedBy, triggerCommentId: undefined, triggerReactionId: undefined }),
  });
  await active.replace(claim.runId, next);
  log.info("a claim left behind is queued again", { mark: claim.command, ...where, attempt: next.attempt });
  return { claim: next, project, state, decision: decisionOf(next, "the step was cut off and is started again") };
}

/** The decision a claim stands for, so it can be queued again. */
function decisionOf(next: Claim, reason: string): Decision {
  return {
    action: next.command,
    reason,
    issue: next.issue,
    ...(next.planId === undefined ? {} : { planId: next.planId }),
    ...(next.pr === undefined ? {} : { pr: next.pr }),
    ...(next.headSha === undefined ? {} : { sha: next.headSha }),
    ...(next.baseSha === undefined ? {} : { baseSha: next.baseSha }),
    ...(next.triggerCommentId === undefined ? {} : { triggerCommentId: next.triggerCommentId }),
    ...(next.triggerReactionId === undefined ? {} : { triggerReactionId: next.triggerReactionId }),
    ...(next.approvedBy === undefined ? {} : { approvedBy: next.approvedBy }),
    ...(next.retryCommentId === undefined ? {} : { retryCommentId: next.retryCommentId }),
    ...(next.answerCommentIds === undefined ? {} : { answerCommentIds: next.answerCommentIds }),
    ...(next.unblocked === true && next.command === "pickup" ? { unblocked: true as const } : {}),
    ...(next.reason === "checks" && next.command === "fix" ? { fixReason: "checks" as const } : {}),
  };
}

/**
 * The claim of a run that failed in a way that may pass (#110). The claim is what says a second try is still owed, so it is
 * swapped for the new one in a single write: a launcher that dies before it finds the old claim, one that dies after it
 * finds the new one, and there is one second try either way.
 */
async function retryOne(
  deps: RecoverDeps,
  claim: Claim,
  project: Project,
  history: readonly RunRecord[],
  ended: RunRecord,
): Promise<Resumed | "done" | "later"> {
  const { active, tracker, log } = deps;
  const where = { repo: claim.repo, issue: claim.issue, command: claim.command };
  let state: TicketState;
  try {
    state = await readTicket(tracker, claim.repo, claim.issue, project);
  } catch (error) {
    log.warn("couldn't read the ticket of a failed step; it is looked at again later", { ...where, error });
    return "later";
  }
  const again = checkAutoRetry(ended, state, history, project);
  if (again.action === "later") {
    log.warn(`a failed step is looked at again later: ${again.reason}`, where);
    return "later";
  }
  if (again.action === "retry") {
    const { decision } = again;
    const approved = decision.triggerCommentId !== undefined || decision.triggerReactionId !== undefined || decision.approvedBy !== undefined;
    const next = requeue(claim, {
      runId: (deps.newId ?? randomUUID)(),
      autoRetry: true,
      resumed: true,
      answerCommentIds: decision.answerCommentIds,
      ...(approved
        ? { triggerCommentId: decision.triggerCommentId, triggerReactionId: decision.triggerReactionId, approvedBy: decision.approvedBy }
        : {}),
      ...(decision.baseSha === undefined ? {} : { baseSha: decision.baseSha }),
    });
    await active.replace(claim.runId, next);
    log.info("the step failed in a way that may pass, so it is tried once more", { mark: claim.command, ...where });
    return { claim: next, project, state, decision: decisionOf(next, decision.reason) };
  }
  if (again.action === "no") {
    // Posted before the claim goes, so a failed post is tried again; `decide()` says nothing if it was already said.
    const told = decide(runFinishedEvent(ended), state, history, project);
    if (told.action === "handback") await deps.handback(project, told, state);
  }
  log.info(`a failed step isn't tried again: ${again.reason}`, { mark: "ignore", ...where });
  await active.finish(claim.runId);
  return "done";
}
