import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { requeue, type ActiveStore } from "./active.js";
import { parseCommand } from "./commands.js";
import type { Project } from "./config.js";
import { checkMerge, commentById, decide, type DecideEvent, type Decision, type RunFinished } from "./decide.js";
import { createDeduper } from "./dedupe.js";
import { DeliveryAbandonedError, type EventSource, type LauncherEvent } from "./events.js";
import type { Ledger } from "./ledger.js";
import type { Logger } from "./log.js";
import { createQueue } from "./queue.js";
import { recoverClaims } from "./recover.js";
import {
  failureCodeOf,
  FailureCodeSchema,
  sessionToResume,
  type RunBranch,
  type Runner,
  type RunnerCommand,
  type RunRequest,
  type RunResult,
} from "./runner.js";
import type { Claim, FailureCode, RunRecord, TicketState } from "./state.js";
import type { MergeResult, Tracker } from "./tracker.js";

/**
 * The launcher's main loop (ADR 0008). Events from every source pass one dedupe step, then for each one the launcher
 * re-reads the ticket through the `Tracker`, loads the ledger and asks `decide()` for the next step, then acts on it:
 * a run goes on a one-slot queue for the `Runner`, a handback is a comment, and a merge is the launcher's own merge
 * step. It imports only interfaces; `main.ts` chooses the implementations.
 *
 * An event is a doorbell, not the truth: nothing here reads an event's payload except to find the ticket it is about.
 * `merge()` is the only automated merge (ADR 0010): it re-reads the ticket, checks every condition again and merges the
 * approved head with the SHA pinned. It never closes an issue; `Closes #N` on the merge does that.
 *
 * A step is claimed in the active store before it is queued and removed once its ledger record is written (#64), so a
 * launcher that is stopped, crashes or loses power leaves a trace of what it was doing. `start()` goes through those
 * claims before any source starts: see `recover.ts`.
 */

export interface LauncherDeps {
  sources: readonly EventSource[];
  tracker: Tracker;
  runner: Runner;
  ledger: Ledger;
  /** The steps taken on and not yet recorded (#64). */
  active: ActiveStore;
  projects: readonly Project[];
  log: Logger;
  /** Milliseconds since the epoch; injectable for tests. */
  now?: () => number;
  /** Written into each claim. Defaults to this machine's host name. */
  machine?: string;
  /** Makes the ID of a run; injectable for tests. */
  newId?: () => string;
  /** How long to wait before looking again at claims whose ticket couldn't be read at start. Default 60 s. */
  recoveryRetryMs?: number;
}

export interface Launcher {
  /** Goes through the claims a launcher left behind, then starts every source. */
  start(): Promise<void>;
  /** Stops every source, stops the run in flight and resolves once its ledger entry is written. Its claim is kept. */
  stop(): Promise<void>;
  /** Handles one event. Rejects if it couldn't be handled, so the source delivers it again (at-least-once). */
  handle(event: LauncherEvent): Promise<void>;
  /** For a source's `onError`. A `DeliveryAbandonedError` is a lost doorbell and is logged loudly. */
  reportSourceError(repo: string, error: unknown): void;
}

export function createLauncher(deps: LauncherDeps): Launcher {
  const { sources, tracker, runner, ledger, active, log } = deps;
  const now = deps.now ?? Date.now;
  const machine = deps.machine ?? hostname();
  const newId = deps.newId ?? randomUUID;
  const recoveryRetryMs = deps.recoveryRetryMs ?? 60_000;
  const projects = new Map(deps.projects.map((project) => [project.repo.toLowerCase(), project]));
  const deduper = createDeduper();
  const abort = new AbortController();
  const queue = createQueue((error, job) => log.error("a queued job crashed", { job: job.key, error }));
  // Merges in flight, by repo:issue:sha. A run's follow-up and an event can both decide `merge` for the same head.
  const merging = new Set<string>();
  // Tickets (repo:issue) with a `pickup` queued or running. Its own plan comment can be polled before its ledger record
  // is written, so a plan comment seen meanwhile is held here and decided again once the record is in (#57).
  const picking = new Set<string>();
  const held = new Map<string, { project: Project; event: LauncherEvent }[]>();
  // Tickets (repo:issue) with a step queued or running, counted (#63). Until that step is recorded the ledger's latest
  // record is the one before it, and a comment the run posted itself can't yet be told from a person's: in BYO-token
  // mode both carry the human's ID. So a `/retry` seen meanwhile is dropped, and an `/answer` is held and decided again
  // once the step is recorded. A person answering a question that the run only just posted is the case that matters.
  const busy = new Map<string, number>();
  const heldAnswers = new Map<string, { project: Project; event: LauncherEvent }[]>();
  let stopping: Promise<void> | undefined;
  // Events are handled one at a time, so the same event from two sources is seen as a duplicate, not raced.
  let chain: Promise<void> = Promise.resolve();
  // Claims left behind whose ticket couldn't be read yet (#64). They stay on file; they are looked at again every
  // `recoveryRetryMs`, and before any event on their ticket is handled.
  let unsettled: Claim[] = [];
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const iso = (): string => new Date(now()).toISOString();

  function handle(event: LauncherEvent): Promise<void> {
    const work = chain.then(() => handleOne(event));
    chain = work.catch(() => undefined);
    return work;
  }

  async function handleOne(event: LauncherEvent): Promise<void> {
    if (stopping !== undefined) return;
    const project = projects.get(event.repo);
    if (project === undefined) {
      log.warn("event for a repo with no project", { repo: event.repo, event: event.id });
      return;
    }
    if (deduper.isDuplicate(event)) {
      log.info("duplicate event dropped", { mark: "ignore", repo: event.repo, event: event.id });
      return;
    }
    const issue = await tracker.ticketFor(event.repo, event);
    if (issue === undefined) {
      log.info("event isn't about a pipeline ticket", { mark: "ignore", repo: event.repo, event: event.id });
      deduper.record(event);
      return;
    }
    // A claim left behind on this ticket that couldn't be settled at start is settled first, so the ticket isn't decided
    // again while a step of it is still owed.
    const owed = unsettled.filter((claim) => claim.repo === event.repo && claim.issue === issue);
    if (owed.length > 0) await recover(owed);
    await decideAndAct(project, event, issue);
    deduper.record(event);
  }

  /** The doorbell rang; what is true now comes from the tracker and the ledger, never from the event. */
  async function decideAndAct(project: Project, event: LauncherEvent, issue: number): Promise<void> {
    const state = await tracker.read(event.repo, issue);
    // A replayed `/answer` is checked too: the first of several held answers queues a step and marks the ticket busy, so
    // the next one is held again for that step instead of being decided against a ledger that doesn't have it yet.
    if (event.type === "comment" && holdWhileBusy(project, event, issue, state)) return;
    const history = await ledger.load();
    const decision = decide(event, state, history, project);
    log.info(`${decision.action}: ${decision.reason}`, { mark: decision.action, repo: event.repo, issue, event: event.id });
    await act(project, decision, state, event);
  }

  /** Decides a held event again, on the event chain so it is handled one at a time like any other. Dedupe is skipped. */
  function replay(project: Project, event: LauncherEvent, issue: number): void {
    const work = chain.then(async () => {
      if (stopping !== undefined) {
        // The source delivered this event already and won't send it again, so say it is gone.
        log.error("the launcher is stopping, so a held event is dropped; if it was an /answer, type it again", {
          repo: event.repo,
          issue,
          event: event.id,
        });
        return;
      }
      await decideAndAct(project, event, issue);
    });
    chain = work.catch((error: unknown) => {
      log.error("couldn't decide a held event again after the plan run; it is dropped", { repo: event.repo, issue, event: event.id, error });
    });
  }

  async function act(project: Project, decision: Decision, state: TicketState, event?: DecideEvent): Promise<void> {
    switch (decision.action) {
      case "ignore":
        return;
      case "handback":
        return handback(project, decision, state);
      case "remind":
        return remind(project, decision, state, event);
      case "reply":
        return reply(project, decision, state);
      case "merge":
        return merge(project, decision);
      case "pickup":
      case "build":
      case "review":
      case "fix": {
        const command = decision.action;
        const issue = decision.issue ?? state.issue;
        return schedule(project, newClaim(project, command, decision, state, issue), decision, state, false);
      }
    }
  }

  /**
   * The claim for a step the launcher has just decided on (#64). A restart names its `/retry` or `/answer` comment, so it
   * is a different job from the step it restarts, which may still be finishing when an answer held for it is decided
   * again, and a repeated doorbell for the same comment is still one job (#63).
   */
  function newClaim(project: Project, command: RunnerCommand, decision: Decision, state: TicketState, issue: number): Claim {
    const repo = project.repo.toLowerCase();
    const seen = command === "pickup" ? state.comments.at(-1)?.id : undefined;
    return {
      runId: newId(),
      key: [repo, issue, command, decision.sha ?? decision.planId ?? "", decision.retryCommentId ?? ""].join(":"),
      repo,
      issue,
      command,
      state: "queued",
      attempt: 1,
      machine,
      queuedAt: iso(),
      ...(decision.triggerCommentId === undefined ? {} : { triggerCommentId: decision.triggerCommentId }),
      ...(decision.triggerReactionId === undefined ? {} : { triggerReactionId: decision.triggerReactionId }),
      ...(decision.retryCommentId === undefined ? {} : { retryCommentId: decision.retryCommentId }),
      ...(decision.answerCommentIds === undefined || decision.answerCommentIds.length === 0 || command === "review"
        ? {}
        : { answerCommentIds: [...decision.answerCommentIds] }),
      ...(seen === undefined ? {} : { seenCommentId: seen }),
      ...(decision.planId === undefined ? {} : { planId: decision.planId }),
      ...(decision.pr === undefined ? {} : { pr: decision.pr }),
      ...(decision.sha === undefined ? {} : { headSha: decision.sha }),
    };
  }

  /**
   * Takes a step on and queues it. The claim is written first (`taken` says it already is, as for one found at start):
   * if it can't be, nothing starts, and the event is rejected so the source delivers it again. The ticket is busy from
   * the moment the step is queued, so an `/answer` can't slip in between.
   */
  async function schedule(project: Project, claim: Claim, decision: Decision, state: TicketState, taken: boolean): Promise<void> {
    const { command, issue, key } = claim;
    const ticket = `${claim.repo}:${issue}`;
    busy.set(ticket, (busy.get(ticket) ?? 0) + 1);
    let freed = false;
    const free = (decideAgain: boolean): void => {
      if (freed) return;
      freed = true;
      const left = (busy.get(ticket) ?? 1) - 1;
      if (left > 0) {
        // Another step is still queued for the ticket: what is held waits for that one too.
        busy.set(ticket, left);
        return;
      }
      busy.delete(ticket);
      if (decideAgain) releaseAnswers(project, issue);
      else dropAnswers(project, issue);
    };
    if (!taken) {
      let claimed: boolean;
      try {
        claimed = await active.claim(claim);
      } catch (error) {
        free(false);
        throw error;
      }
      if (!claimed) {
        free(false);
        log.info("already claimed", { mark: "ignore", key });
        return;
      }
    }
    const run = async (): Promise<void> => {
      try {
        await runJob(project, command, decision, state, claim, () => free(true));
      } finally {
        // Whichever way the job ended, the ticket is no longer being picked. A success has replayed its held events
        // already; after a failure the ticket is cleared and what is still held is dropped, not decided again.
        free(false);
        if (command === "pickup") dropHeld(project, issue);
      }
    };
    if (!queue.add({ key, run })) {
      free(false);
      // A launcher that is stopping keeps the claim: that step is picked up at the next start.
      if (!taken && stopping === undefined) await release(claim, "a step that was never queued");
      log.info("already queued or running, or the launcher is stopping", { mark: "ignore", key });
    } else if (command === "pickup") {
      picking.add(ticket);
    }
  }

  /** Removes a claim for a step that never ran. A failure is logged: the claim is then dropped at the next start. */
  async function release(claim: Claim, what: string): Promise<void> {
    try {
      await active.finish(claim.runId);
    } catch (error) {
      log.error(`couldn't remove the claim of ${what}; it is looked at again at the next start`, { repo: claim.repo, issue: claim.issue, error });
    }
  }

  /**
   * Goes through claims a launcher left behind (#64) and queues the ones that still make sense. A claim whose ticket
   * couldn't be read stays on file and is looked at again later.
   */
  async function recover(claims: readonly Claim[]): Promise<void> {
    if (claims.length === 0) return;
    const { resumed, unread } = await recoverClaims(
      { active, ledger, tracker, runner, log, iso, newId, project: (repo) => projects.get(repo), handback },
      claims,
    );
    const looked = new Set(claims.map((claim) => claim.runId));
    unsettled = [...unsettled.filter((claim) => !looked.has(claim.runId)), ...unread];
    for (const item of resumed) await schedule(item.project, item.claim, item.decision, item.state, true);
    armRecoveryRetry();
  }

  function armRecoveryRetry(): void {
    if (retryTimer !== undefined || unsettled.length === 0 || stopping !== undefined) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      const work = chain.then(async () => {
        if (stopping === undefined && unsettled.length > 0) await recover([...unsettled]);
      });
      chain = work.catch((error: unknown) => log.error("couldn't look again at the claims left behind", { error }));
      void chain.then(armRecoveryRetry);
    }, recoveryRetryMs);
    retryTimer.unref();
  }

  /**
   * An `/answer` or `/retry` seen while a step is queued or running on the ticket (#63). Read from the ticket as it is
   * now, not from the event, like everything else. True means this event is dealt with here: a `/retry` is dropped (the
   * step that is running is the one to wait for; type it again if it fails), an `/answer` is held until the step is
   * recorded and decided again then, by which time the ledger can say whether the run posted it.
   */
  function holdWhileBusy(project: Project, event: Extract<LauncherEvent, { type: "comment" }>, issue: number, state: TicketState): boolean {
    const ticket = `${project.repo.toLowerCase()}:${issue}`;
    if ((busy.get(ticket) ?? 0) === 0) return false;
    const found = commentById(state, event.commentId);
    const name = found === undefined ? undefined : parseCommand(found.body)?.name;
    if (name === "retry") {
      log.info("a /retry while a step is running on this ticket is dropped; type it again if the step fails", {
        mark: "ignore",
        repo: event.repo,
        issue,
        event: event.id,
      });
      return true;
    }
    if (name === "answer") {
      const list = heldAnswers.get(ticket) ?? [];
      list.push({ project, event });
      heldAnswers.set(ticket, list);
      log.info("holding the /answer until the step running on this ticket is recorded", { repo: event.repo, issue, event: event.id });
      return true;
    }
    return false;
  }

  /** The step on the ticket is recorded: decide again the `/answer` comments held for it. */
  function releaseAnswers(project: Project, issue: number): void {
    const ticket = `${project.repo.toLowerCase()}:${issue}`;
    const events = heldAnswers.get(ticket) ?? [];
    heldAnswers.delete(ticket);
    for (const entry of events) replay(entry.project, entry.event, issue);
  }

  /** The step ended without its record, so the ledger can't tell its comments from a person's: what was held is dropped. */
  function dropAnswers(project: Project, issue: number): void {
    const ticket = `${project.repo.toLowerCase()}:${issue}`;
    const events = heldAnswers.get(ticket) ?? [];
    heldAnswers.delete(ticket);
    if (events.length > 0) {
      log.error("the step isn't recorded, so the /answer comments held for it are dropped; type the answer again", {
        repo: project.repo.toLowerCase(),
        issue,
        events: events.map((entry) => entry.event.id),
      });
    }
  }

  async function runJob(
    project: Project,
    command: RunnerCommand,
    decision: Decision,
    state: TicketState,
    claim: Claim,
    recorded: () => void,
  ): Promise<void> {
    const repo = project.repo.toLowerCase();
    const issue = decision.issue ?? state.issue;
    let history: Awaited<ReturnType<Ledger["load"]>>;
    try {
      history = await ledger.load();
    } catch (error) {
      // Nothing was started, so there is nothing for the next start to find.
      await release(claim, "a step that couldn't start");
      throw error;
    }
    let branch: RunBranch = { kind: "new" };
    if (command === "fix") {
      const ref = state.pr?.headRef;
      if (ref === undefined) {
        log.error("fix has no PR head branch to work on", { repo, issue });
        await release(claim, "a step that couldn't start");
        return;
      }
      branch = { kind: "existing", name: ref };
    }
    const resume = sessionToResume(history, repo, issue, command);
    // The IDs of the `/answer` comments to read, never their text (#63). A review reads none.
    const answers = command === "review" ? [] : (decision.answerCommentIds ?? []);
    const request: RunRequest = {
      project,
      ticket: issue,
      command,
      branch,
      ...(decision.pr === undefined ? {} : { pr: decision.pr }),
      ...(resume === undefined ? {} : { resumeSessionId: resume }),
      ...(answers.length === 0 ? {} : { answerCommentIds: answers }),
    };

    const startedAt = iso();
    log.info(`run started: ${command}`, { mark: command, repo, issue, pr: decision.pr });
    let result: RunResult | undefined;
    // What a runner that threw says about why (#74): a code on the error, never its message.
    let thrown: unknown;
    try {
      // Written before Claude starts: if it can't be, the step doesn't start, and it is recorded as failed below. From
      // here a launcher that dies leaves a claim that says the step may have done something (#64).
      const running: Claim = { ...claim, state: "running", startedAt };
      await active.replace(claim.runId, running);
      result = await runner.run(request, abort.signal, {
        onProcess: (process) => active.replace(claim.runId, { ...running, process }),
      });
    } catch (error) {
      thrown = error;
      log.error("the runner couldn't run the step", { repo, issue, command, error });
    }
    // A run that ends `failed` while the launcher is stopping was most likely killed by the same stop (systemd signals the
    // whole unit, Claude and `git` included), so it is recorded as interrupted and requeued, never as a failed attempt.
    const ended = result?.outcome ?? "failed";
    const outcome = stopping !== undefined && ended === "failed" ? "cancelled" : ended;
    const failureCode = failureCodeFor(outcome, result, thrown, { repo, issue, command });
    const writtenFrom = command === "pickup" && outcome === "done" ? await sameBody(repo, issue, state.bodyHash) : undefined;
    const planId = command === "build" ? decision.planId : result?.marker?.kind === "plan" ? result.marker.id : undefined;
    // On a `pickup`: the newest issue comment the run was decided with, so a later `/retry` knows which `/stop` is new.
    const seenCommentId = command === "pickup" ? state.comments.at(-1)?.id : undefined;
    const record: RunRecord = {
      repo,
      issue,
      command,
      outcome,
      runId: claim.runId,
      commentIds: result?.commentIds ?? [],
      startedAt,
      finishedAt: iso(),
      // A run that never got going (the launcher cut it short, or the runner threw before starting: a locked keyring, a
      // bad workdir) hasn't acted on its command, so the same `/approve` may start it again once that is fixed.
      ...(decision.triggerCommentId === undefined || outcome === "cancelled" || result === undefined
        ? {}
        : { triggerCommentId: decision.triggerCommentId }),
      // The same rule for a 👍: a build that never got going leaves the reaction free to start it again.
      ...(decision.triggerReactionId === undefined || outcome === "cancelled" || result === undefined
        ? {}
        : { triggerReactionId: decision.triggerReactionId }),
      // A `/retry` or `/answer` is used up the same way: a run that never got going leaves it free to start the step.
      // For a build this is not where the approval lives: that stays in `triggerCommentId` or `triggerReactionId` above.
      ...(decision.retryCommentId === undefined || outcome === "cancelled" || result === undefined
        ? {}
        : { retryCommentId: decision.retryCommentId }),
      // Always kept, even for a run cut short, so the next restart hands the step every answer so far.
      ...(answers.length === 0 ? {} : { answerCommentIds: [...answers] }),
      ...(seenCommentId === undefined ? {} : { seenCommentId }),
      ...(result?.sessionId == null ? {} : { sessionId: result.sessionId }),
      ...(planId === undefined ? {} : { planId }),
      ...(decision.sha === undefined ? {} : { headSha: decision.sha }),
      ...(failureCode === undefined ? {} : { failureCode }),
      ...(writtenFrom === undefined ? {} : { bodyHash: writtenFrom }),
      // What the run reported about its cost, only when it reported it: absent means unknown, never zero (#39).
      ...(result?.costUsd === undefined ? {} : { costUsd: result.costUsd }),
      ...(result?.numTurns === undefined ? {} : { numTurns: result.numTurns }),
      ...(result?.tokens === undefined ? {} : { tokens: result.tokens }),
    };
    await ledger.append(record);
    await settleClaim(claim, outcome);
    // Now the ledger lists this run's comments, so an `/answer` held meanwhile can be told from the run's own.
    recorded();
    // Only a recorded run can tell its own plan comment from a stranger's. If the record can't be written, the held
    // events are dropped by the caller instead: deciding them without it would remind about the launcher's own plan.
    if (command === "pickup") releaseHeld(project, issue);
    log.info(`run finished: ${command} ${outcome}`, {
      mark: outcome,
      repo,
      issue,
      comments: record.commentIds.length,
      ms: result?.durationMs,
      failureCode,
    });
    if (stopping !== undefined) return;

    const finished: RunFinished = {
      type: "run-finished",
      repo,
      id: `run-finished:${repo}:${issue}:${command}:${record.finishedAt ?? ""}`,
      issue,
      command,
      outcome,
      commentIds: record.commentIds,
      startedAt,
      ...(failureCode === undefined ? {} : { failureCode }),
    };
    try {
      const after = await tracker.read(repo, issue);
      const next = decide(finished, after, await ledger.load(), project);
      log.info(`${next.action}: ${next.reason}`, { mark: next.action, repo, issue, event: finished.id });
      await act(project, next, after);
    } catch (error) {
      log.error("could not decide the step after a run", { repo, issue, command, error });
    }
  }

  /**
   * Why a run ended `failed` (#74): the code on its result, or on the error the runner threw. Kept only for a run recorded
   * `failed`, so a stop recorded as `cancelled` has none. A value outside the closed list is dropped and logged, because
   * the strict ledger would refuse the whole record for it.
   */
  function failureCodeFor(
    outcome: RunResult["outcome"],
    result: RunResult | undefined,
    thrown: unknown,
    where: { repo: string; issue: number; command: RunnerCommand },
  ): FailureCode | undefined {
    if (outcome !== "failed") return undefined;
    const given: unknown = result === undefined ? failureCodeOf(thrown) : result.failureCode;
    if (given === undefined) return undefined;
    const parsed = FailureCodeSchema.safeParse(given);
    if (parsed.success) return parsed.data;
    log.warn("the runner gave a failure code that isn't on the list; it is left out", where);
    return undefined;
  }

  /**
   * The run's record is on disk, so its claim goes (#64). On a clean stop the work isn't finished, so the claim stays as a
   * new one for the same step, waiting: it runs again at the next start, with no new approval, and the stop isn't counted
   * as a failed attempt. If this can't be written, the claim stays as it is, and the next start finds the record and sorts
   * it out.
   */
  async function settleClaim(claim: Claim, outcome: RunResult["outcome"]): Promise<void> {
    try {
      if (stopping !== undefined && outcome === "cancelled") {
        await active.replace(claim.runId, requeue(claim, { runId: newId(), resumed: true }));
      } else {
        await active.finish(claim.runId);
      }
    } catch (error) {
      log.error("couldn't update the claim after the run was recorded; the next start sorts it out", {
        repo: claim.repo,
        issue: claim.issue,
        command: claim.command,
        error,
      });
    }
  }

  async function handback(project: Project, decision: Decision, state: TicketState): Promise<void> {
    const repo = project.repo.toLowerCase();
    const issue = decision.issue ?? state.issue;
    const startedAt = iso();
    // A failed run brings its own comment (#74), written in fixed words; every other hand-back is one sentence in a wrapper.
    const body = decision.comment ?? `🙋 **Handing this back to you:** ${decision.reason}.`;
    const id = await tracker.comment(repo, decision.pr ?? issue, body);
    await ledger.append({
      repo,
      issue,
      command: "handback",
      outcome: "done",
      commentIds: [id],
      startedAt,
      finishedAt: iso(),
      ...(decision.triggerCommentId === undefined ? {} : { triggerCommentId: decision.triggerCommentId }),
      ...(decision.sha === undefined ? {} : { headSha: decision.sha }),
      ...(decision.failedRunId === undefined ? {} : { failedRunId: decision.failedRunId }),
    });
  }

  /**
   * The answer to a `/retry` or `/answer` that started nothing (#63): fixed words from `decide()`, posted on the issue or
   * on the PR it was typed on, then recorded against that comment so an edit to it isn't answered twice. Posted first
   * and recorded after, as the reminder is: a failed post rejects the event, so the source delivers it again.
   */
  async function reply(project: Project, decision: Decision, state: TicketState): Promise<void> {
    const repo = project.repo.toLowerCase();
    const issue = decision.issue ?? state.issue;
    const startedAt = iso();
    const id = await tracker.comment(repo, decision.pr ?? issue, `💬 ${decision.reason}.`);
    await ledger.append({
      repo,
      issue,
      command: "reply",
      outcome: "done",
      commentIds: [id],
      startedAt,
      finishedAt: iso(),
      ...(decision.retryCommentId === undefined ? {} : { retryCommentId: decision.retryCommentId }),
    });
  }

  /**
   * The one-time reminder (#57) that a plan wasn't posted by a launcher run. While a `pickup` is queued or running on
   * the ticket the decision is held, because the plan comment may be that run's own. Otherwise the ticket and the ledger
   * are read again and decided again just before posting, so a run that finished since the first read is seen. The
   * comment is posted first and recorded after, so a failure can't lose the reminder; the cost is a second one if the
   * record can't be written. A failed post rejects the event, so the source delivers it again.
   */
  async function remind(project: Project, decision: Decision, state: TicketState, event: DecideEvent | undefined): Promise<void> {
    const repo = project.repo.toLowerCase();
    const issue = decision.issue ?? state.issue;
    if (event === undefined || event.type === "run-finished") {
      log.warn("a reminder needs the event it answers; none was given", { repo, issue });
      return;
    }
    if (picking.has(`${repo}:${issue}`)) {
      const list = held.get(`${repo}:${issue}`) ?? [];
      list.push({ project, event });
      held.set(`${repo}:${issue}`, list);
      log.info("holding the reminder until the plan run is recorded", { repo, issue, event: event.id });
      return;
    }
    const fresh = await tracker.read(repo, issue);
    const again = decide(event, fresh, await ledger.load(), project);
    if (again.action !== "remind") {
      log.info(`not reminding: ${again.reason}`, { repo, issue, event: event.id });
      return;
    }
    const startedAt = iso();
    const id = await tracker.comment(repo, issue, again.reason);
    await ledger.append({
      repo,
      issue,
      command: "remind",
      outcome: "done",
      commentIds: [id],
      startedAt,
      finishedAt: iso(),
      ...(again.triggerCommentId === undefined ? {} : { triggerCommentId: again.triggerCommentId }),
    });
  }

  /** A `pickup` on the ticket is recorded: decide again the events held for it. */
  function releaseHeld(project: Project, issue: number): void {
    const key = `${project.repo.toLowerCase()}:${issue}`;
    picking.delete(key);
    const events = held.get(key) ?? [];
    held.delete(key);
    for (const entry of events) replay(entry.project, entry.event, issue);
  }

  /** A `pickup` on the ticket ended without its record: the ticket is free again, and what was held for it is dropped. */
  function dropHeld(project: Project, issue: number): void {
    const key = `${project.repo.toLowerCase()}:${issue}`;
    picking.delete(key);
    const events = held.get(key) ?? [];
    held.delete(key);
    if (events.length > 0) {
      log.error("the plan run isn't recorded, so the reminders held for it are dropped", {
        repo: project.repo.toLowerCase(),
        issue,
        events: events.map((entry) => entry.event.id),
      });
    }
  }

  /**
   * The issue body a plan was written from: its hash, if the body read before the run (`before`) is still the body
   * after it. Otherwise `undefined`, and the merge gate fails closed on that plan (ADR 0010 condition 6).
   */
  async function sameBody(repo: string, issue: number, before: string): Promise<string | undefined> {
    try {
      const after = await tracker.read(repo, issue);
      return after.bodyHash === before ? before : undefined;
    } catch (error) {
      log.warn("couldn't re-read the issue after the plan; its body isn't recorded, so this plan can't lead to a merge", {
        repo,
        issue,
        error,
      });
      return undefined;
    }
  }

  /**
   * The launcher's merge step (ADR 0010). Re-reads the ticket, runs the merge gate again on what it reads and the ledger
   * as it is now, and merges only the head the decision was for. A refusal is recorded first, so a redelivered event
   * can't try again, then said in one comment. Never retries.
   */
  async function merge(project: Project, decision: Decision): Promise<void> {
    const repo = project.repo.toLowerCase();
    const { issue, pr, sha } = decision;
    if (issue === undefined || pr === undefined || sha === undefined) throw new Error("a merge decision needs an issue, a PR and a head");
    const key = `${repo}:${issue}:${sha}`;
    if (merging.has(key)) {
      log.info("a merge of this head is already in progress", { mark: "ignore", repo, issue, pr });
      return;
    }
    merging.add(key);
    try {
      const state = await tracker.read(repo, issue);
      if (state.pr?.number !== pr || state.pr.headSha !== sha) {
        log.info("not merging: the PR or its head changed since the decision", { mark: "ignore", repo, issue, pr });
        return;
      }
      const gate = checkMerge(repo, state, await ledger.load(), project);
      if (!gate.ok) {
        log.info(`not merging: ${gate.reason}`, { mark: "ignore", repo, issue, pr });
        return;
      }
      const startedAt = iso();
      let result: MergeResult;
      try {
        result = await tracker.merge(repo, pr, { sha, method: project.mergeMethod });
      } catch (error) {
        // A tracker should answer with a refusal, not throw. If one does, it is still not merged and never retried.
        log.error("the merge step threw", { repo, issue, pr, error });
        result = { merged: false, reason: "the merge step failed unexpectedly" };
      }
      const record: RunRecord = {
        repo,
        issue,
        command: "merge",
        outcome: result.merged ? "done" : "failed",
        commentIds: [],
        headSha: sha,
        startedAt,
        finishedAt: iso(),
        ...(result.merged ? { mergeCommitSha: result.commitSha } : {}),
      };
      await ledger.append(record);
      if (result.merged) {
        log.info("merged", { mark: "merged", repo, issue, pr, commit: result.commitSha });
        return;
      }
      log.warn("the merge was refused; handing the PR back", { mark: "handback", repo, issue, pr, reason: result.reason });
      try {
        await tracker.comment(repo, pr, `⚠️ **Couldn't merge** \`${sha.slice(0, 7)}\`: ${result.reason}. Handing this back to you.`);
      } catch (error) {
        log.error("couldn't post the refused-merge comment; the refusal is in the ledger", { repo, issue, pr, error });
      }
    } finally {
      merging.delete(key);
    }
  }

  function reportSourceError(repo: string, error: unknown): void {
    if (error instanceof DeliveryAbandonedError) {
      log.error("LOST DOORBELL: gave up on an event, so nothing rings again for it until something else happens on that ticket", {
        mark: "alarm",
        repo,
        event: error.eventId,
        attempts: error.attempts,
        cause: error.cause,
      });
      return;
    }
    log.warn("a poll failed", { repo, error });
  }

  async function stop(): Promise<void> {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    // Closed before the abort, so when the run in flight ends, no waiting step is started and recorded as a run that never
    // was. Their claims stay as they are, for the next start.
    queue.close();
    // Before waiting for the sources, so a run in flight is cut short by the launcher before a stop signal to the unit can
    // end it as a failure.
    abort.abort();
    await Promise.allSettled(sources.map((source) => source.stop()));
    await queue.idle();
    await chain;
  }

  const launcher: Launcher = {
    async start() {
      try {
        // First, and before any event can arrive: an unreadable store stops the start, and what was owed is queued before
        // the first poll can decide the same steps again.
        const claims = await active.list();
        await ledger.load(); // an unreadable ledger stops the start too, not only an unreadable store
        await recover(claims);
        await Promise.all(sources.map((source) => source.start((event) => handle(event))));
      } catch (error) {
        await launcher.stop();
        throw error;
      }
    },
    stop() {
      stopping ??= stop();
      return stopping;
    },
    handle,
    reportSourceError,
  };
  return launcher;
}
