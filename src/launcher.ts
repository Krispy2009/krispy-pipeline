import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { requeue, type ActiveStore, type UnknownClaim } from "./active.js";
import { AUTO_RETRY_WAIT_MS, mayPassOnRetry } from "./auto-retry.js";
import { nearMiss, parseCommand } from "./commands.js";
import type { Project } from "./config.js";
import {
  approvedPlanBody,
  approvedReviewIds,
  checkFollowUp,
  blockersToRead,
  checkMerge,
  checkResume,
  commentById,
  MAX_MERGE_RETRIES,
  decide,
  previewOwed,
  reviewBlocking,
  runFinishedId,
  usagePauseComment,
  type DecideEvent,
  type Decision,
  type RunFinished,
  type Sweep,
} from "./decide.js";
import { createDeduper } from "./dedupe.js";
import { createDigestUpdater } from "./digest-updater.js";
import { DeliveryAbandonedError, labelledEventId, type EventSource, type LauncherEvent } from "./events.js";
import { FINDINGS_TITLE, findingsListBody, movedComment, threadReply } from "./follow-up.js";
import { handbackFields } from "./handback.js";
import type { Ledger, UnknownRun } from "./ledger.js";
import type { Logger } from "./log.js";
import { pageUrl, type Notifier, type NotifyKind } from "./notify.js";
import { planScreens, type PlanScreens } from "./preview/plan-screens.js";
import type { Previewer } from "./preview/previewer.js";
import { createQueue } from "./queue.js";
import { readTicket } from "./read-ticket.js";
import { recoverClaims } from "./recover.js";
import {
  failureCodeOf,
  FailureCodeSchema,
  sessionToResume,
  type RunBranch,
  type Runner,
  LANES,
  type RunnerCommand,
  type RunRequest,
  type RunResult,
} from "./runner.js";
import type { BlockingCounts, Claim, FailureCode, FollowUpRecord, History, ReviewerThread, RunRecord, TicketState } from "./state.js";
import { rateLimitResetOf, type MergeResult, type Tracker } from "./tracker.js";
import { waitFor } from "./usage-pause.js";

/**
 * The launcher's main loop (ADR 0008). Events from every source pass one dedupe step, then for each one the launcher
 * re-reads the ticket through the `Tracker`, loads the ledger and asks `decide()` for the next step, then acts on it:
 * a run goes on a queue with lanes for the `Runner` (#174), a handback is a comment, and a merge is the launcher's own merge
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
  /** Builds a PR's screenshots and phone update (#96). Absent when no project has a `preview` block; a project that has one then records a failed preview. */
  previewer?: Previewer;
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
  /**
   * The sweep (#65): milliseconds from the end of one round to the start of the next. A round looks at every open ticket and
   * does the step it is owed. `0` or absent turns the timer off (`sweep()` still runs a round when asked).
   */
  sweepMs?: number;
  /** How many `pickup` and `review` steps run at once, across all projects (#174). Default 2. */
  readSlots?: number;
  /** Told when a ticket starts waiting for a person (#115). Absent: nothing is told. */
  notifier?: Notifier;
  /** Also tell the notifier when a ticket merges (#115). */
  notifyOnMerge?: boolean;
}

export interface Launcher {
  /** Goes through the claims a launcher left behind, then starts every source. */
  start(): Promise<void>;
  /** Stops every source, stops every run in flight and resolves once their ledger entries are written. Their claims are kept. */
  stop(): Promise<void>;
  /** Handles one event. Rejects if it couldn't be handled, so the source delivers it again (at-least-once). */
  handle(event: LauncherEvent): Promise<void>;
  /** Runs one round of the sweep now (#65) and resolves when it is over. A round never rejects. */
  sweep(): Promise<void>;
  /** For a source's `onError`. A `DeliveryAbandonedError` is a lost doorbell and is logged loudly. */
  reportSourceError(repo: string, error: unknown): void;
}

export function createLauncher(deps: LauncherDeps): Launcher {
  const { sources, tracker, runner, previewer, ledger, active, log, notifier } = deps;
  // Notifications on their way (#115). Nothing waits for one before going on; `stop()` waits for them all.
  const notifying = new Set<Promise<void>>();
  const now = deps.now ?? Date.now;
  const machine = deps.machine ?? hostname();
  const newId = deps.newId ?? randomUUID;
  const recoveryRetryMs = deps.recoveryRetryMs ?? 60_000;
  const sweepMs = deps.sweepMs ?? 0;
  const projects = new Map(deps.projects.map((project) => [project.repo.toLowerCase(), project]));
  const deduper = createDeduper();
  const abort = new AbortController();
  const queue = createQueue((error, job) => log.error("a queued job crashed", { job: job.key, error }), deps.readSlots);
  // Only for a project that asked for a digest issue (#175): without one no digest call is ever made.
  const digest = deps.projects.some((project) => project.digest === true)
    ? createDigestUpdater({ tracker, ledger, active, log, now: deps.now ?? Date.now })
    : undefined;
  // Merges in flight, by repo:issue:sha. A run's follow-up and an event can both decide `merge` for the same head.
  const merging = new Set<string>();
  // Findings being moved, by repo:pr (#85). A run's follow-up and an event can both decide `followup` for one PR.
  const ticketing = new Set<string>();
  // The rolling list of findings (#176) is found, made and commented on one PR at a time per repo, so two PRs that
  // finish together can't each open one. A link never rejects, so one failure doesn't stop the next.
  const listTurns = new Map<string, Promise<unknown>>();
  function inListTurn<T>(repo: string, work: () => Promise<T>): Promise<T> {
    const next = (listTurns.get(repo) ?? Promise.resolve()).then(work);
    listTurns.set(repo, next.catch(() => undefined));
    return next;
  }
  // Tickets (repo:issue) with a preview queued or running (#96). The sweep leaves them alone: the preview decides what follows.
  const previewing = new Set<string>();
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
  // The sweep (#65). A round runs on its own timer, counted from the end of the last one, and takes each ticket on `chain`.
  let sweepTimer: ReturnType<typeof setTimeout> | undefined;
  let sweeping: Promise<void> | undefined;
  // No round starts before this time (ms since the epoch): GitHub's rate limit applies to every repo.
  let pausedUntil = 0;
  // Tickets (repo:issue) whose run is recorded and whose follow-up decision isn't made yet. The claim is gone by then and
  // the ticket isn't busy, but the follow-up may still post the hand-back the sweep would post too.
  const following = new Set<string>();
  // Tickets whose comment was posted but whose ledger record couldn't be written. The ledger can't say it was posted, so the
  // sweep would post it again every round; it leaves them alone until the launcher is restarted.
  const muted = new Set<string>();
  // Tickets (repo:issue) with a ledger record or a claim this version doesn't know (#116). The record stays in the file and
  // is in no decision, so what it used up (an approval, a retry) can't be seen: nothing is decided or run for the ticket
  // until a launcher that knows the record is back. Set once, at start.
  const paused = new Set<string>();
  // The waits before a second try (#110), by the run ID of the claim that is waiting. In memory only: the claim is on
  // file, and a launcher that restarts makes the try without waiting.
  const retryWaits = new Map<string, ReturnType<typeof setTimeout>>();
  // The usage-limit pause (#109), in memory only: after a restart the requeued claims run, and the first to hit the limit
  // pauses again. `hits` is how many pauses in a row (it sets the next wait), `waiting` the requeued claims of the steps
  // that hit the limit, `told` the tickets already commented on in this run of pauses. While `timer` is set, a further hit
  // (another lane's run, #174) joins that pause and its `nextTry`.
  const usage = {
    hits: 0,
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
    nextTry: "",
    waiting: [] as Claim[],
    // The tickets marked busy while their step waits, one mark per pause.
    marks: [] as { project: Project; issue: number; ticket: string }[],
    told: new Set<string>(),
  };

  const iso = (): string => new Date(now()).toISOString();

  /** Says something about the project may have changed, for its digest issue (#175). Returns at once. */
  function touchDigest(project: Project): void {
    if (stopping === undefined && project.digest === true) digest?.touch(project.repo.toLowerCase());
  }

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
  async function decideAndAct(project: Project, event: LauncherEvent, issue: number, replayed = false): Promise<void> {
    if (paused.has(`${event.repo}:${issue}`)) {
      log.info("a ticket with a record this version doesn't know is left alone", { mark: "ignore", repo: event.repo, issue, event: event.id });
      return;
    }
    const state = await readTicket(tracker, event.repo, issue, project);
    // A replayed `/answer` is checked too: the first of several held answers queues a step and marks the ticket busy, so
    // the next one is held again for that step instead of being decided against a ledger that doesn't have it yet.
    if (event.type === "comment" && holdWhileBusy(project, event, issue, state, replayed)) return;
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
        log.error("the launcher is stopping, so a held event is dropped; if it was an /answer or a mistyped command, type it again", {
          repo: event.repo,
          issue,
          event: event.id,
        });
        return;
      }
      await decideAndAct(project, event, issue, true);
    });
    chain = work.catch((error: unknown) => {
      log.error("couldn't decide a held event again after the plan run; it is dropped", { repo: event.repo, issue, event: event.id, error });
    });
  }

  /**
   * Tells a person that ticket `issue` is waiting for them (#115), linking its PR when `pr` is given. It is started and
   * not awaited, so a slow or broken notifier holds up no step. Its error isn't logged: it can quote the command.
   */
  function notify(kind: NotifyKind, repo: string, issue: number, pr?: number): void {
    if (notifier === undefined) return;
    const url = pr === undefined ? pageUrl(repo, "issues", issue) : pageUrl(repo, "pull", pr);
    const failed = (): void => log.warn("a notification failed", { kind, repo, number: issue });
    try {
      const sent: Promise<void> = notifier
        .notify({ kind, repo, number: issue, url })
        .catch(failed)
        .finally(() => notifying.delete(sent));
      notifying.add(sent);
    } catch {
      failed();
    }
  }

  /** `posted` is called once a hand-back's comment is on the ticket, so the caller knows the person was told. */
  async function act(project: Project, decision: Decision, state: TicketState, event?: DecideEvent, posted?: () => void): Promise<void> {
    switch (decision.action) {
      case "ignore":
        return;
      case "handback":
        return handback(project, decision, state, posted);
      case "remind":
        return remind(project, decision, state, event);
      case "reply":
        return reply(project, decision, state);
      case "merge":
        return merge(project, decision);
      case "preview":
        return preview(project, decision);
      case "followup":
        return followUp(project, decision);
      case "pickup":
      case "build":
      case "review":
      case "fix":
      case "sync": {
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
      // A `sync` is named by its head and the base branch's tip too, so the same pair is one job (#66). Other keys are as they were.
      key: [
        repo,
        issue,
        command,
        decision.sha ?? decision.planId ?? "",
        decision.retryCommentId ?? "",
        ...(command === "sync" ? [decision.baseSha ?? ""] : []),
        // A fix for failing checks (#112) is a different job from a fix of the same head for a verdict or the threads.
        ...(command === "fix" && decision.fixReason === "checks" ? ["checks"] : []),
      ].join(":"),
      repo,
      issue,
      command,
      state: "queued",
      attempt: 1,
      machine,
      queuedAt: iso(),
      ...(decision.triggerCommentId === undefined ? {} : { triggerCommentId: decision.triggerCommentId }),
      ...(decision.triggerReactionId === undefined ? {} : { triggerReactionId: decision.triggerReactionId }),
      ...(decision.approvedBy === undefined ? {} : { approvedBy: decision.approvedBy }),
      ...(decision.retryCommentId === undefined ? {} : { retryCommentId: decision.retryCommentId }),
      ...(decision.answerCommentIds === undefined || decision.answerCommentIds.length === 0 || command === "review"
        ? {}
        : { answerCommentIds: [...decision.answerCommentIds] }),
      ...(seen === undefined ? {} : { seenCommentId: seen }),
      ...(command === "pickup" && decision.unblocked === true ? { unblocked: true as const } : {}),
      ...(command === "fix" && decision.fixReason === "checks" ? { reason: "checks" as const } : {}),
      ...(decision.planId === undefined ? {} : { planId: decision.planId }),
      ...(decision.pr === undefined ? {} : { pr: decision.pr }),
      ...(decision.sha === undefined ? {} : { headSha: decision.sha }),
      ...(command !== "sync" || decision.baseSha === undefined ? {} : { baseSha: decision.baseSha }),
    };
  }

  /**
   * Takes a step on and queues it. The claim is written first (`taken` says it already is, as for one found at start):
   * if it can't be, nothing starts, and the event is rejected so the source delivers it again. The ticket is busy from
   * the moment the step is queued, so an `/answer` can't slip in between.
   */
  async function schedule(
    project: Project,
    claim: Claim,
    decision: Decision,
    state: TicketState,
    taken: boolean,
    front = false,
  ): Promise<void> {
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
        touchDigest(project);
      }
    };
    // A step that runs Claude waits while the queue is paused for the usage limit (#109); a preview doesn't.
    const lane = LANES[command] === "read" ? ("read" as const) : { write: claim.repo };
    if (!queue.add({ key, ticket, lane, run, pausable: true }, { front })) {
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
  async function recover(all: readonly Claim[], front = false): Promise<void> {
    // A claim on a paused ticket stays on file as it is: recovery would read the ledger to settle it, and the ledger can't
    // say what the records it doesn't know did.
    const claims = all.filter((claim) => !paused.has(`${claim.repo}:${claim.issue}`));
    if (claims.length === 0) return;
    const { resumed, unread } = await recoverClaims(
      { active, ledger, tracker, runner, log, iso, newId, project: (repo) => projects.get(repo), handback },
      claims,
    );
    const looked = new Set(claims.map((claim) => claim.runId));
    unsettled = [...unsettled.filter((claim) => !looked.has(claim.runId)), ...unread];
    // Steps that waited out a usage-limit pause go first (#109), in the order they hit it.
    const ahead = front ? [...resumed].reverse() : resumed;
    for (const item of ahead) await schedule(item.project, item.claim, item.decision, item.state, true, front);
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
  function holdWhileBusy(
    project: Project,
    event: Extract<LauncherEvent, { type: "comment" }>,
    issue: number,
    state: TicketState,
    replayed: boolean,
  ): boolean {
    const ticket = `${project.repo.toLowerCase()}:${issue}`;
    if ((busy.get(ticket) ?? 0) === 0) return false;
    const found = commentById(state, event.commentId);
    const name = found === undefined ? undefined : parseCommand(found.body)?.name;
    // A comment that looks like a mistyped command (#87) is held like an `/answer`: while a step runs, the ledger can't yet
    // say whether the run posted it, and in BYO-token mode its comments carry the human's ID. Once decided again after the
    // step's record, it isn't held for the next step: the ledger already lists the comments of the step that was running
    // when it arrived, and a comment this old can't be one that a later step posted.
    if (found !== undefined && name === undefined && nearMiss(found.body) !== undefined) {
      if (replayed) return false;
      const list = heldAnswers.get(ticket) ?? [];
      list.push({ project, event });
      heldAnswers.set(ticket, list);
      log.info("holding the comment that looks like a mistyped command until the step running on this ticket is recorded", {
        repo: event.repo,
        issue,
        event: event.id,
      });
      return true;
    }
    if (name === "retry") {
      log.info("a /retry while a step is running on this ticket is dropped; type it again if the step fails", {
        mark: "ignore",
        repo: event.repo,
        issue,
        event: event.id,
      });
      return true;
    }
    // A `/checked` (#100) is held like an `/answer`: until the step is recorded, the ledger can't say the run didn't post it.
    // So is an `/approve` typed on the PR, where it releases a hold on the PR's paths (#177).
    const releases = name === "approve" && project.autoApprove !== undefined && event.issue === state.pr?.number;
    if (name === "answer" || releases || (name === "checked" && project.preview?.holdForPhoneCheck === true)) {
      const list = heldAnswers.get(ticket) ?? [];
      list.push({ project, event });
      heldAnswers.set(ticket, list);
      log.info(`holding the /${name} until the step running on this ticket is recorded`, { repo: event.repo, issue, event: event.id });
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
      log.error("the step isn't recorded, so the /answer comments held for it are dropped; type the answer again (a mistyped command held with them gets no reply)", {
        repo: project.repo.toLowerCase(),
        issue,
        events: events.map((entry) => entry.event.id),
      });
    }
  }

  /**
   * A build the auto-approval label approved (#177) is checked once more just before it starts: it may have waited in the
   * queue, and nobody read its plan. Returns what to run it with, the approval being whichever stands now (a person's
   * wins), `undefined` when it must not start, or `"later"` when that couldn't be checked and the claim is to be kept.
   */
  async function stillApproved(
    project: Project,
    claim: Claim,
    decision: Decision,
  ): Promise<{ claim: Claim; decision: Decision } | "later" | undefined> {
    const where = { repo: claim.repo, issue: claim.issue };
    let verdict: ReturnType<typeof checkResume>;
    try {
      const fresh = await readTicket(tracker, claim.repo, claim.issue, project);
      verdict = checkResume(claim, fresh, await ledger.load(), project);
    } catch (error) {
      log.warn("couldn't check an auto-approved build before starting it; it is looked at again later", { ...where, error });
      return "later";
    }
    if (verdict.action === "later") {
      log.warn(`an auto-approved build is looked at again later: ${verdict.reason}`, where);
      return "later";
    }
    if (verdict.action !== "run") {
      log.info(`an auto-approved build isn't started: ${verdict.reason}`, { mark: "ignore", ...where });
      return undefined;
    }
    if (verdict.approvedBy !== undefined) return { claim, decision };
    const theirs = {
      ...(verdict.triggerCommentId === undefined ? {} : { triggerCommentId: verdict.triggerCommentId }),
      ...(verdict.triggerReactionId === undefined ? {} : { triggerReactionId: verdict.triggerReactionId }),
    };
    const next: Claim = { ...claim, ...theirs };
    const resumed: Decision = { ...decision, ...theirs };
    delete next.approvedBy;
    delete resumed.approvedBy;
    return { claim: next, decision: resumed };
  }

  async function runJob(
    project: Project,
    command: RunnerCommand,
    taken: Decision,
    state: TicketState,
    held: Claim,
    recorded: () => void,
  ): Promise<void> {
    let decision = taken;
    let claim = held;
    if (command === "build" && claim.approvedBy === "label") {
      const checked = await stillApproved(project, claim, decision);
      if (checked === "later") {
        // The claim stays on file, and is looked at again as one whose ticket couldn't be read is.
        unsettled.push(claim);
        recorded();
        armRecoveryRetry();
        return;
      }
      if (checked === undefined) {
        await release(claim, "a build that is no longer approved");
        recorded();
        if (stopping === undefined) notify("plan", claim.repo, claim.issue);
        return;
      }
      ({ claim, decision } = checked);
    }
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
    if (command === "fix" || command === "sync") {
      const ref = state.pr?.headRef;
      if (ref === undefined) {
        log.error(`${command} has no PR head branch to work on`, { repo, issue });
        await release(claim, "a step that couldn't start");
        return;
      }
      branch = { kind: "existing", name: ref };
    }
    const resume = sessionToResume(history, repo, issue, command);
    // The IDs of the `/answer` comments to read, never their text (#63). A review reads none.
    const answers = command === "review" ? [] : (decision.answerCommentIds ?? []);
    // A `fix` of an approved head is told which verdict reviews are the reviewer's, by ledger ID (#85).
    // A fix for failing checks (#112) works the checks, not the reviews' threads, so it is told no review IDs.
    const checksFix = command === "fix" && claim.reason === "checks";
    const reviews = command === "fix" && !checksFix ? approvedReviewIds(state, history, repo, project) : [];
    // A review of a head that already has a finished review can only be the one read of a fix's replies (#113): the decision
    // refuses any other second review. The word is worked out here, so a restart or a /retry gets it again.
    const repliesOnly =
      command === "review" &&
      decision.sha !== undefined &&
      history.some((run) => run.repo === repo && run.issue === issue && run.command === "review" && run.headSha === decision.sha && run.outcome === "done");
    const request: RunRequest = {
      project,
      ticket: issue,
      command,
      branch,
      ...(repliesOnly ? { repliesOnly: true } : {}),
      ...(checksFix ? { checks: "failing" as const } : {}),
      ...(reviews.length === 0 ? {} : { reviewIds: reviews }),
      ...(command === "build" && claim.approvedBy === "label" ? { approvedBy: "label" as const } : {}),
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
    // A run that hit Claude Code's usage limit (#109) is a clean stop too, not a failed attempt: it is recorded `cancelled`
    // with its code kept, so it uses up no approval, and it is requeued and started again by itself after a pause. Only a
    // result can say so: an error the runner threw never starts a pause.
    const limited = stopping === undefined && result !== undefined && ended === "failed" && result.failureCode === "usage-limit";
    const outcome = (stopping !== undefined && ended === "failed") || limited ? "cancelled" : ended;
    const failureCode = limited ? "usage-limit" : failureCodeFor(outcome, result, thrown, { repo, issue, command });
    // The first run that didn't hit the limit starts the wait over (#109). A run that never got going says nothing, and
    // neither does one that ends during a pause: it was already going when another lane hit the limit (#174).
    if (!limited && result !== undefined && outcome !== "cancelled" && !queue.paused) {
      usage.hits = 0;
      usage.told.clear();
    }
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
      // The label (#177) has nothing to use up, and every record of the build says how it was approved.
      ...(command === "build" && claim.approvedBy === "label" ? { approvedBy: "label" as const } : {}),
      // A `/retry` or `/answer` is used up the same way: a run that never got going leaves it free to start the step.
      // For a build this is not where the approval lives: that stays in `triggerCommentId` or `triggerReactionId` above.
      ...(decision.retryCommentId === undefined || outcome === "cancelled" || result === undefined
        ? {}
        : { retryCommentId: decision.retryCommentId }),
      // Always kept, even for a run cut short, so the next restart hands the step every answer so far.
      ...(answers.length === 0 ? {} : { answerCommentIds: [...answers] }),
      ...(seenCommentId === undefined ? {} : { seenCommentId }),
      // Kept for a run cut short too, so a resumed one that ends blocked still counts as the one automatic plan (#107).
      ...(command === "pickup" && claim.unblocked === true ? { unblocked: true as const } : {}),
      // Kept for a run cut short too, so a restarted one is still the head's fix for its checks (#112).
      ...(checksFix ? { reason: "checks" as const } : {}),
      // Kept however the run ended, so a step never gets a second automatic try (#110).
      ...(claim.autoRetry === true ? { autoRetry: true as const } : {}),
      // Only for a run recorded as failed or timed out: a stop recorded as `cancelled` gets no hand-back (#124).
      ...(result?.editsKept === true && (outcome === "failed" || outcome === "timeout") ? { editsKept: true as const } : {}),
      ...(result?.sessionId == null ? {} : { sessionId: result.sessionId }),
      ...(planId === undefined ? {} : { planId }),
      ...(decision.sha === undefined ? {} : { headSha: decision.sha }),
      ...(command !== "sync" || decision.baseSha === undefined ? {} : { baseSha: decision.baseSha }),
      ...(failureCode === undefined ? {} : { failureCode }),
      ...(writtenFrom === undefined ? {} : { bodyHash: writtenFrom }),
      // What the run reported about its cost, only when it reported it: absent means unknown, never zero (#39).
      ...(result?.costUsd === undefined ? {} : { costUsd: result.costUsd }),
      ...(result?.numTurns === undefined ? {} : { numTurns: result.numTurns }),
      ...(result?.tokens === undefined ? {} : { tokens: result.tokens }),
      // The model the step ran on (#119), which `pnpm stats` splits by (#137). A run whose runner threw has none.
      ...(result?.model === undefined ? {} : { model: result.model }),
    };
    // Only a review waits here, so what follows any other step happens when it always did.
    const blocking = command === "review" ? await blockingOf(project, record) : undefined;
    // From the record until the follow-up has decided, the claim goes and the ticket isn't busy, but it still owes what that
    // decision says, so the sweep (#65) must not decide it a second time beside it.
    const ticketKey = `${repo}:${issue}`;
    following.add(ticketKey);
    try {
      await ledger.append(blocking === undefined ? record : { ...record, blocking });
      await afterRecord(project, command, claim, outcome, record, result?.durationMs, failureCode, recorded, limited);
    } finally {
      following.delete(ticketKey);
    }
  }

  /** What follows a run's record: its claim goes, what was held is decided again, and the next step is decided. */
  async function afterRecord(
    project: Project,
    command: RunnerCommand,
    claim: Claim,
    outcome: RunResult["outcome"],
    record: RunRecord,
    durationMs: number | undefined,
    failureCode: FailureCode | undefined,
    recorded: () => void,
    limited: boolean,
  ): Promise<void> {
    const { repo, issue, startedAt } = record;
    // A failure that may pass (#110) keeps its claim until the follow-up has decided whether it is tried again, so a
    // launcher that dies here still owes the try. The ticket stays busy meanwhile.
    const mayRetry = outcome === "failed" && mayPassOnRetry(failureCode);
    const again = mayRetry ? undefined : await settleClaim(claim, outcome, limited);
    if (mayRetry) mark(`${repo}:${issue}`);
    // Before `recorded()`, so the ticket stays busy while its step waits: a `/retry` typed meanwhile is dropped and an
    // `/answer` held, instead of starting a second copy of the step beside the one that is waiting (#109).
    const nextTry = limited && stopping === undefined ? holdForUsageLimit(project, claim, again) : undefined;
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
      ms: durationMs,
      failureCode,
    });
    // With `autoApprove` (#177) a new plan may be built without anybody, so the ping waits until the next step is known.
    let planned = command === "pickup" && outcome === "done";
    const notifyPlan = (): void => {
      if (!planned) return;
      planned = false;
      notify("plan", repo, issue);
    };
    if (project.autoApprove === undefined) notifyPlan();
    // A run that asked something is waiting for an answer. If its question never reached the ticket, the hand-back below
    // says so and is the one notification for that wait.
    let asked = outcome === "question" && command !== "review";
    const notifyQuestion = (): void => {
      if (!asked) return;
      asked = false;
      notify("question", repo, issue);
    };
    if (stopping !== undefined) {
      notifyPlan();
      notifyQuestion();
      return;
    }
    if (nextTry !== undefined) {
      // The step isn't over, so there is nothing to decide after it: it runs again when the wait ends.
      await tellUsagePause(repo, issue, command, nextTry);
      return;
    }

    const finished: RunFinished = {
      type: "run-finished",
      repo,
      id: runFinishedId(record),
      issue,
      command,
      outcome,
      commentIds: record.commentIds,
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(failureCode === undefined ? {} : { failureCode }),
      ...(mayRetry ? { mayRetry: true as const } : {}),
    };
    // True once the claim is waiting for its second try; the wait then owns the busy mark.
    let waiting = false;
    try {
      const after = await readTicket(tracker, repo, issue, project);
      const next = decide(finished, after, await ledger.load(), project);
      log.info(`${next.action}: ${next.reason}`, { mark: next.action, repo, issue, event: finished.id });
      if (next.action !== "build") notifyPlan();
      if (mayRetry && next.action !== "handback" && next.action !== "ignore") {
        waitToRetry(project, claim);
        waiting = true;
        return;
      }
      if (mayRetry) await release(claim, "a failed step");
      if (next.action !== "handback") notifyQuestion();
      await act(project, next, after, undefined, () => {
        asked = false;
      });
    } catch (error) {
      log.error("could not decide the step after a run", { repo, issue, command, error });
      notifyPlan();
      // The network may still be down. The claim is on file, so it is looked at again after the wait, as a retry is.
      if (mayRetry && (await holds(claim))) {
        waitToRetry(project, claim);
        waiting = true;
      }
    } finally {
      // Still owed when the next step couldn't be decided, or its hand-back couldn't be posted.
      notifyQuestion();
      if (mayRetry && !waiting) unmark(project, issue);
    }
  }

  /** Whether the claim is still on file. A store that can't be read counts as yes: recovery then settles it. */
  async function holds(claim: Claim): Promise<boolean> {
    try {
      return (await active.list()).some((held) => held.runId === claim.runId);
    } catch {
      return true;
    }
  }

  /** Marks a ticket as busy while one of its steps waits to run again, as a queued step does. */
  function mark(ticket: string): void {
    busy.set(ticket, (busy.get(ticket) ?? 0) + 1);
  }

  /** Takes one such mark off; the last one lets the held `/answer` comments be decided. */
  function unmark(project: Project, issue: number): void {
    const ticket = `${project.repo.toLowerCase()}:${issue}`;
    const left = (busy.get(ticket) ?? 1) - 1;
    if (left > 0) {
      busy.set(ticket, left);
    } else {
      busy.delete(ticket);
      releaseAnswers(project, issue);
    }
  }

  /**
   * The wait before a second try (#110). When it ends, the claim goes through recovery, the same path a restart takes, so
   * the ticket is read again and there is one try whichever comes first. The queue isn't paused: other tickets go on.
   */
  function waitToRetry(project: Project, claim: Claim): void {
    const timer = setTimeout(() => {
      retryWaits.delete(claim.runId);
      const work = chain.then(async () => {
        if (stopping !== undefined) return;
        try {
          await recover([claim]);
        } finally {
          unmark(project, claim.issue);
        }
      });
      chain = work.catch((error: unknown) => log.error("couldn't try a failed step again; its claim stays on file", { error }));
    }, AUTO_RETRY_WAIT_MS);
    timer.unref();
    retryWaits.set(claim.runId, timer);
    log.info("the step failed in a way that may pass; it is looked at again after a short wait", {
      repo: claim.repo,
      issue: claim.issue,
      command: claim.command,
      waitMinutes: AUTO_RETRY_WAIT_MS / 60_000,
    });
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
  async function settleClaim(claim: Claim, outcome: RunResult["outcome"], limited = false): Promise<Claim | undefined> {
    try {
      // A step that hit the usage limit (#109) is kept the same way, to run again when the pause ends.
      if ((stopping !== undefined || limited) && outcome === "cancelled") {
        const next = requeue(claim, { runId: newId(), resumed: true });
        await active.replace(claim.runId, next);
        return next;
      }
      await active.finish(claim.runId);
    } catch (error) {
      log.error("couldn't update the claim after the run was recorded; the next start sorts it out", {
        repo: claim.repo,
        issue: claim.issue,
        command: claim.command,
        error,
      });
    }
    return undefined;
  }

  // ---- The usage-limit pause (#109) ----

  /**
   * A step ended at Claude Code's usage limit. The queue stops starting Claude steps for a wait that doubles with every
   * limit hit in a row (`usage-pause.ts`), and the step's requeued claim waits for it. The ticket stays busy meanwhile, so a
   * `/retry` typed during the pause is dropped, as for a running step, and an `/answer` is held. Returns when the next try
   * is, for the log and the ticket's comment. The pause is in memory: a restart runs the claims, and the first to hit the
   * limit pauses again. The sweep needs nothing: it leaves a ticket with a claim alone, and it never retries a failure.
   */
  function holdForUsageLimit(project: Project, claim: Claim, again: Claim | undefined): string {
    const ticket = `${claim.repo}:${claim.issue}`;
    queue.pause();
    busy.set(ticket, (busy.get(ticket) ?? 0) + 1);
    usage.marks.push({ project, issue: claim.issue, ticket });
    if (again !== undefined) usage.waiting.push(again);
    // Runs that hit the limit together are one pause, not two doublings (#174).
    if (usage.timer === undefined) {
      const wait = waitFor(usage.hits);
      usage.hits++;
      usage.nextTry = new Date(now() + wait).toISOString();
      usage.timer = setTimeout(() => {
        usage.timer = undefined;
        const work = chain.then(endUsagePause);
        chain = work.catch((error: unknown) => log.error("couldn't end the usage-limit pause cleanly", { error }));
      }, wait);
      usage.timer.unref();
    }
    log.warn("Claude Code hit its usage limit; no Claude step starts until the wait is over", {
      mark: "cancelled",
      repo: claim.repo,
      issue: claim.issue,
      command: claim.command,
      waitMinutes: Math.round((Date.parse(usage.nextTry) - now()) / 60_000),
      nextTry: usage.nextTry,
      waiting: usage.waiting.length,
    });
    return usage.nextTry;
  }

  /** The wait is over: the steps that hit the limit are checked against their tickets again and go first, then the queue runs. */
  async function endUsagePause(): Promise<void> {
    if (stopping !== undefined) return;
    const claims = usage.waiting.splice(0);
    const marks = usage.marks.splice(0);
    log.info("the usage-limit wait is over; the steps that hit the limit are checked again and run first", { steps: claims.length });
    try {
      // A hit that joined the pause late may still be telling its ticket (#174). Until its job has left the queue, the
      // requeued claim, which has the same key, would be refused as a repeat and nothing would queue it again.
      await Promise.all(claims.map((claim) => queue.left(claim.key)));
      if (claims.length > 0) await recover(claims, true);
    } catch (error) {
      log.error("couldn't check the steps that waited out the usage limit; their claims stay on file", { error });
    } finally {
      // After `schedule` has marked each ticket again, so a ticket whose step is queued never looks free in between.
      for (const mark of marks) {
        const left = (busy.get(mark.ticket) ?? 1) - 1;
        if (left > 0) {
          busy.set(mark.ticket, left);
        } else {
          busy.delete(mark.ticket);
          releaseAnswers(mark.project, mark.issue);
        }
      }
      // A run that was still going may have hit the limit while the claims were checked: that new pause stays.
      if (usage.timer === undefined) queue.resume();
    }
  }

  /**
   * One comment for the ticket that hit the limit, in fixed words, on its PR for a `review`, `fix` or `sync`. Not for the
   * steps queued behind it, and not again for a ticket already told in this run of pauses. A failure is logged and doesn't
   * touch the pause.
   */
  async function tellUsagePause(repo: string, issue: number, command: RunnerCommand, nextTry: string): Promise<void> {
    const ticket = `${repo}:${issue}`;
    if (usage.told.has(ticket)) {
      log.info("this ticket was told about the usage-limit wait already", { mark: "ignore", repo, issue });
      return;
    }
    usage.told.add(ticket);
    try {
      const state = await tracker.read(repo, issue);
      const onPr = (command === "review" || command === "fix" || command === "sync") && state.pr?.open === true;
      const startedAt = iso();
      const id = await tracker.comment(repo, onPr && state.pr !== undefined ? state.pr.number : issue, usagePauseComment(command, nextTry));
      // Recorded as a `reply` with no trigger fields: it uses nothing up, and the ledger knows the comment is the launcher's.
      await recordPosted({ repo, issue, command: "reply", outcome: "done", commentIds: [id], startedAt, finishedAt: iso() });
    } catch (error) {
      log.error("couldn't tell the ticket about the usage-limit wait; the wait goes on", { repo, issue, error });
    }
  }

  /**
   * Records a comment the launcher has just posted. If the record can't be written, the ledger can't say the comment was
   * posted, and the sweep (#65) would post it again every round, so it leaves that ticket alone until a restart.
   */
  async function recordPosted(record: RunRecord): Promise<void> {
    try {
      await ledger.append(record);
    } catch (error) {
      muted.add(`${record.repo}:${record.issue}`);
      log.error("posted a comment but couldn't record it; the sweep leaves this ticket alone until the launcher restarts", {
        repo: record.repo,
        issue: record.issue,
        command: record.command,
        error,
      });
      throw error;
    }
  }

  async function handback(project: Project, decision: Decision, state: TicketState, posted?: () => void): Promise<void> {
    const repo = project.repo.toLowerCase();
    const issue = decision.issue ?? state.issue;
    const startedAt = iso();
    // A failed run brings its own comment (#74), written in fixed words; every other hand-back is one sentence in a wrapper.
    const body = decision.comment ?? `🙋 **Handing this back to you:** ${decision.reason}.`;
    const id = await tracker.comment(repo, decision.pr ?? issue, body);
    posted?.();
    notify("handback", repo, issue, decision.pr);
    await recordPosted({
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
      ...(decision.handback === undefined ? {} : { handback: decision.handback }),
    });
    touchDigest(project);
  }

  /**
   * The answer to a `/retry` or `/answer` that started nothing (#63): fixed words from `decide()`, posted on the issue or
   * on the PR it was typed on, then recorded against that comment so an edit to it isn't answered twice. Posted first
   * and recorded after, as the reminder is: a failed post rejects the event, so the source delivers it again. A reply to a
   * `/approve` or 👍 that wasn't built because the issue was edited (#106) is recorded against that approval instead, in
   * `triggerCommentId` or `triggerReactionId`, which is what stops a repeated event from answering it again. Only a `build`
   * record counts as an approval anywhere else, so this uses nothing up.
   */
  async function reply(project: Project, decision: Decision, state: TicketState): Promise<void> {
    const repo = project.repo.toLowerCase();
    const issue = decision.issue ?? state.issue;
    const startedAt = iso();
    const id = await tracker.comment(repo, decision.pr ?? issue, `💬 ${decision.reason}.`);
    notify("not-started", repo, issue, decision.pr);
    await recordPosted({
      repo,
      issue,
      command: "reply",
      outcome: "done",
      commentIds: [id],
      startedAt,
      finishedAt: iso(),
      ...(decision.retryCommentId === undefined ? {} : { retryCommentId: decision.retryCommentId }),
      ...(decision.triggerCommentId === undefined ? {} : { triggerCommentId: decision.triggerCommentId }),
      ...(decision.triggerReactionId === undefined ? {} : { triggerReactionId: decision.triggerReactionId }),
    });
    touchDigest(project);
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
    if (event === undefined || event.type === "run-finished" || event.type === "sweep") {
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
    const fresh = await readTicket(tracker, repo, issue, project);
    const again = decide(event, fresh, await ledger.load(), project);
    if (again.action !== "remind") {
      log.info(`not reminding: ${again.reason}`, { repo, issue, event: event.id });
      return;
    }
    const startedAt = iso();
    const id = await tracker.comment(repo, issue, again.reason);
    notify("not-started", repo, issue);
    await recordPosted({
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
   * What a finished review found blocking, per kind (#190), read from the verdict review it posted. A read that fails
   * only loses the counts: the record is written without them.
   */
  async function blockingOf(project: Project, record: RunRecord): Promise<BlockingCounts | undefined> {
    const { repo, issue, outcome, commentIds } = record;
    if (outcome === "cancelled" || commentIds.length === 0) return undefined;
    try {
      return reviewBlocking(await tracker.read(repo, issue), record, project);
    } catch (error) {
      log.warn("couldn't read the review's blocking counts; they are not recorded", { repo, issue, error });
      return undefined;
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
   * can't try again, then said in one comment. The one refusal that passes by itself (#114) is recorded `cancelled` with
   * no comment, up to `MAX_MERGE_RETRIES` times per head, and the gate then decides again; nothing is resent here.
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
      const state = await readTicket(tracker, repo, issue, project);
      if (state.pr?.number !== pr || state.pr.headSha !== sha) {
        log.info("not merging: the PR or its head changed since the decision", { mark: "ignore", repo, issue, pr });
        return;
      }
      const history = await ledger.load();
      const gate = checkMerge(repo, state, history, project);
      if (!gate.ok) {
        log.info(`not merging: ${gate.reason}`, { mark: "ignore", repo, issue, pr });
        return;
      }
      const quietTries = history.filter(
        (run) => run.repo === repo && run.issue === issue && run.command === "merge" && run.headSha === sha && run.outcome === "cancelled",
      ).length;
      const startedAt = iso();
      let result: MergeResult;
      try {
        result = await tracker.merge(repo, pr, { sha, method: project.mergeMethod });
      } catch (error) {
        // A tracker should answer with a refusal, not throw. If one does, it is still not merged and never retried.
        log.error("the merge step threw", { repo, issue, pr, error });
        result = { merged: false, reason: "the merge step failed unexpectedly" };
      }
      // A refusal that passes by itself (#114) is a quiet retry while some are left: recorded `cancelled`, no comment. The
      // gate decides `merge` again from a fresh read; nothing is scheduled here. The last try is a refusal like any other.
      const quiet = !result.merged && result.retryable === true && quietTries < MAX_MERGE_RETRIES;
      const record: RunRecord = {
        repo,
        issue,
        command: "merge",
        outcome: result.merged ? "done" : quiet ? "cancelled" : "failed",
        commentIds: [],
        headSha: sha,
        startedAt,
        finishedAt: iso(),
        ...(result.merged ? { mergeCommitSha: result.commitSha } : {}),
      };
      await ledger.append(record);
      touchDigest(project);
      if (result.merged) {
        log.info("merged", { mark: "merged", repo, issue, pr, commit: result.commitSha });
        if (deps.notifyOnMerge === true) notify("merged", repo, issue, pr);
        return;
      }
      if (quiet) {
        log.info("the merge was refused for a moment; it will be tried again", {
          mark: "merge",
          repo,
          issue,
          pr,
          attempt: quietTries + 1,
          reason: result.reason,
        });
        return;
      }
      log.warn("the merge was refused; handing the PR back", { mark: "handback", repo, issue, pr, reason: result.reason });
      try {
        await tracker.comment(repo, pr, `⚠️ **Couldn't merge** \`${sha.slice(0, 7)}\`: ${result.reason}. Handing this back to you.`);
      } catch (error) {
        log.error("couldn't post the refused-merge comment; the refusal is in the ledger", { repo, issue, pr, error });
      }
      notify("merge-refused", repo, issue, pr);
    } finally {
      merging.delete(key);
    }
  }

  // ---- The preview (#96) ----

  /**
   * A project's preview for an approved, green head. It goes in its repo's write lane like a run that writes (#174). One that
   * can publish to a phone runs `alone`, with no write job of any repo beside it, because the publish uses the Expo token
   * (ADR 0012); whether it will publish is only known partway through, so a `phone` block is enough. The queue's key names the head, so a repeated doorbell or a sweep round while it waits adds nothing. The job reads the
   * ticket again and decides again before it builds anything, and one attempt per head is recorded whatever happens, so a
   * failed preview never holds up the merge.
   */
  async function preview(project: Project, decision: Decision): Promise<void> {
    const repo = project.repo.toLowerCase();
    const { issue, pr, sha } = decision;
    if (issue === undefined || pr === undefined || sha === undefined) throw new Error("a preview decision needs an issue, a PR and a head");
    const ticket = `${repo}:${issue}`;
    const key = `${repo}:${issue}:preview:${sha}`;
    previewing.add(ticket);
    const added = queue.add({
      key,
      ticket,
      lane: { write: repo },
      ...(project.preview?.phone === undefined ? {} : { alone: true }),
      run: async () => {
        try {
          await runPreview(project, repo, issue, pr, sha);
        } finally {
          previewing.delete(ticket);
        }
      },
    });
    if (!added) {
      // Already queued or running (the flag is the other job's), or the launcher is stopping.
      if (stopping !== undefined) previewing.delete(ticket);
      log.info("a preview of this head is already queued or running, or the launcher is stopping", { mark: "ignore", repo, issue, pr });
    }
  }

  /** What the approved plan adds to a preview (#98), or `undefined` when it adds nothing. */
  function extraScreens(project: Project, state: TicketState, history: History, repo: string, pr: number): PlanScreens | undefined {
    if (project.preview === undefined) return undefined;
    const body = approvedPlanBody(state, history, project, repo);
    if (body === undefined) {
      log.info("no approved plan to read screens from; previewing the configured ones", { repo, issue: state.issue, pr });
      return undefined;
    }
    const found = planScreens(body, project.preview.web.screens);
    return found.screens.length > 0 || found.malformed || found.overLimit ? found : undefined;
  }

  async function runPreview(project: Project, repo: string, issue: number, pr: number, sha: string): Promise<void> {
    if (stopping !== undefined) return;
    const state = await readTicket(tracker, repo, issue, project);
    const history = await ledger.load();
    if (state.pr?.number !== pr || state.pr.headSha !== sha || !previewOwed(state, history, project, repo)) {
      log.info("not previewing: the PR or its head changed since the decision, or the preview is no longer owed", { mark: "ignore", repo, issue, pr });
      return;
    }
    const startedAt = iso();
    log.info("preview started", { mark: "preview", repo, issue, pr });
    let comment: string | undefined;
    let phoneCheck: boolean | undefined;
    if (previewer === undefined) {
      log.warn("the project has a preview block but this launcher has no previewer; the preview is recorded as failed", { repo, issue, pr });
    } else {
      try {
        const extra = extraScreens(project, state, history, repo, pr);
        const request = { project, repo, issue, pr, headSha: sha, ...(extra === undefined ? {} : { planScreens: extra }) };
        const result = await previewer.preview(request, abort.signal);
        // Not recorded: the sweep decides it again after a restart.
        if (result.outcome === "cancelled" || stopping !== undefined) return;
        if (result.outcome === "done") ({ comment, phoneCheck } = result);
      } catch (error) {
        log.error("the previewer threw; the preview is recorded as failed", { repo, issue, pr, error });
      }
    }
    let commentIds: number[] = [];
    if (comment !== undefined) {
      try {
        commentIds = [await tracker.comment(repo, pr, comment)];
      } catch (error) {
        log.error("couldn't post the preview comment; the preview is recorded as failed", { repo, issue, pr, error });
      }
    }
    const record: RunRecord = {
      repo,
      issue,
      command: "preview",
      outcome: commentIds.length > 0 ? "done" : "failed",
      commentIds,
      headSha: sha,
      startedAt,
      finishedAt: iso(),
      // Only when the comment is on the PR: without it nobody was asked, and the answer stays unknown (#100).
      ...(commentIds.length === 0 || phoneCheck === undefined ? {} : { phoneCheck }),
    };
    await recordPosted(record);
    log.info(`preview finished: ${record.outcome}`, { mark: record.outcome, repo, issue, pr });
    if (stopping !== undefined) return;
    // The head is decided as it was: the merge no longer waits for the preview.
    const finished: RunFinished = {
      type: "run-finished",
      repo,
      id: runFinishedId(record),
      issue,
      command: "preview",
      outcome: record.outcome,
      commentIds,
      ...(record.startedAt === undefined ? {} : { startedAt: record.startedAt }),
    };
    try {
      const after = await readTicket(tracker, repo, issue, project);
      const next = decide(finished, after, await ledger.load(), project);
      log.info(`${next.action}: ${next.reason}`, { mark: next.action, repo, issue, event: finished.id });
      await act(project, next, after);
    } catch (error) {
      log.error("could not decide the step after a preview", { repo, issue, error });
    }
  }

  // ---- Left-over review findings (#85, #176) ----

  /**
   * Adds one comment for `pr` to the repo's rolling list, opening the list when there is no open one. Run one PR at a time
   * (`inListTurn`). `pending` says an earlier try got as far as "about to move", so the comment may be there already; after
   * an answer that was lost it is looked for too. A step that can't be done or checked comes back as fixed words.
   */
  async function addToList(
    repo: string,
    issue: number,
    pr: number,
    threads: readonly ReviewerThread[],
    pending: boolean,
  ): Promise<{ list: number; commentId: number } | { failed: string }> {
    const unsure =
      "the launcher couldn't look at the list of left-over review findings, so it can't tell whether this PR's are on it. Check the list, then settle the open threads yourself";
    const attempt = async <T>(what: string, work: () => Promise<T>): Promise<{ value: T } | undefined> => {
      try {
        return { value: await work() };
      } catch (error) {
        log.warn(`couldn't ${what}`, { repo, issue, pr, error });
        return undefined;
      }
    };

    const found = await attempt("look for the findings list", () => tracker.findFindingsList(repo));
    if (found === undefined) return { failed: unsure };
    let list = found.value;
    if (list === undefined) {
      const opened = await attempt("be sure the findings list was created", () => tracker.openIssue(repo, FINDINGS_TITLE, findingsListBody()));
      if (opened !== undefined) list = opened.value;
      else {
        const again = await attempt("look for the findings list", () => tracker.findFindingsList(repo));
        if (again === undefined) return { failed: unsure };
        list = again.value;
      }
    }
    if (list === undefined) return { failed: "the list of left-over review findings couldn't be created, and none was found. Settle the open threads yourself" };

    const target = list;
    const look = () => attempt("look for this PR's comment on the findings list", () => tracker.findMovedComment(repo, target, pr));
    if (pending) {
      const there = await look();
      if (there === undefined) return { failed: unsure };
      if (there.value !== undefined) return { list, commentId: there.value };
    }
    const posted = await attempt("be sure the findings were added to the list", () => tracker.comment(repo, target, movedComment(repo, pr, threads)));
    if (posted !== undefined) return { list, commentId: posted.value };
    const there = await look();
    if (there === undefined) return { failed: unsure };
    if (there.value !== undefined) return { list, commentId: there.value };
    return { failed: `this PR's review findings couldn't be added to the list, #${list}. Settle the open threads yourself` };
  }

  /**
   * The launcher's step for an approved PR whose reviewer threads are still open after the one extra fix (or with no fix
   * owed): one comment for the PR on the project's rolling list, a reply with the list's link in each thread, and each
   * thread resolved, then the merge gate as it was. Everything is read again before it writes anything, and decided again,
   * so a `/stop`, a removed label or a push that came meanwhile starts nothing.
   *
   * Never twice. "About to move" is recorded before anything is posted and "moved" after, and with only the first on
   * record, or after an answer that was lost, the PR's comment is looked for (by its marker and the token's own user ID)
   * before one is posted. A record from the one-ticket-per-PR flow finishes with its ticket. If the list can't be found or
   * written, or a thread can't be replied to or resolved, a person is told once and the PR doesn't merge. Nothing from a
   * finding is copied anywhere: the list and its comments are fixed words (ADR 0003).
   */
  async function followUp(project: Project, decision: Decision): Promise<void> {
    const repo = project.repo.toLowerCase();
    const { issue, pr, sha } = decision;
    if (issue === undefined || pr === undefined || sha === undefined) throw new Error("a follow-up decision needs an issue, a PR and a head");
    const key = `${repo}:${pr}`;
    if (ticketing.has(key)) {
      log.info("this PR's findings are already being moved", { mark: "ignore", repo, issue, pr });
      return;
    }
    ticketing.add(key);
    try {
      const state = await readTicket(tracker, repo, issue, project);
      if (state.pr?.number !== pr || state.pr.headSha !== sha) {
        log.info("not moving the findings: the PR or its head changed since the decision", { mark: "ignore", repo, issue, pr });
        return;
      }
      const history = await ledger.load();
      const again = checkFollowUp(repo, state, history, project);
      if (again.action !== "followup" || again.threads === undefined) {
        log.info(`not moving the findings: ${again.reason}`, { mark: "ignore", repo, issue, pr });
        return;
      }
      const threads = again.threads;
      const told = async (reason: string): Promise<void> => {
        log.warn(`the findings couldn't be moved; handing the PR back: ${reason}`, { mark: "handback", repo, issue, pr });
        await handback(project, { action: "handback", reason, issue, pr, ...handbackFields({ kind: "followup-failed", pr }) }, state);
      };
      const write = (followUp: FollowUpRecord, commentIds: number[] = []): RunRecord => ({
        repo,
        issue,
        command: "followup",
        outcome: "done",
        commentIds,
        startedAt: iso(),
        finishedAt: iso(),
        followUp,
      });
      const ids = threads.map((thread) => thread.id);

      let ticket = again.followUpIssue;
      if (ticket === undefined) {
        const last = history
          .filter((run) => run.command === "followup" && run.repo === repo && run.issue === issue && run.followUp?.pr === pr)
          .at(-1)?.followUp;
        // Cut off in the one-ticket-per-PR flow (#85): if its ticket was made, finish with it.
        if (last !== undefined && last.list !== true) {
          try {
            ticket = await tracker.findOpenedIssue(repo, pr);
          } catch (error) {
            log.error("couldn't look for the follow-up ticket", { repo, issue, pr, error });
            await told(
              "the launcher couldn't look for the follow-up ticket for the open review findings, so it can't tell whether one was made. Check whether the PR already has one, then settle the open threads yourself",
            );
            return;
          }
          if (ticket !== undefined) await ledger.append(write({ pr, threads: ids, issue: ticket }));
        }
        if (ticket === undefined) {
          // A lookup that fails is handed back at once, not retried: with the sweep off nothing would look again.
          const pending = last?.list === true;
          if (!pending) await ledger.append(write({ pr, threads: ids, list: true }));
          const moved = await inListTurn(repo, () => addToList(repo, issue, pr, threads, pending));
          if ("failed" in moved) {
            await told(moved.failed);
            return;
          }
          ticket = moved.list;
          await ledger.append(write({ pr, threads: ids, issue: ticket, list: true }, [moved.commentId]));
        }
        log.info(`the open review findings are moved to #${ticket}`, { mark: "followup", repo, issue, pr });
        touchDigest(project);
      }

      for (const thread of threads) {
        try {
          await tracker.replyToThread(repo, pr, thread.commentId, threadReply(ticket));
          await tracker.resolveThread(repo, thread.id);
        } catch (error) {
          log.error("couldn't settle a moved review thread", { repo, issue, pr, error });
          await told(`a review thread couldn't be moved to #${ticket}, so the PR isn't merged automatically`);
          return;
        }
      }

      // The gate as it was: the PR merges now, or a person's own thread is what is left, and that is told once.
      const fresh = await readTicket(tracker, repo, issue, project);
      const next = checkFollowUp(repo, fresh, await ledger.load(), project);
      log.info(`${next.action}: ${next.reason}`, { mark: next.action, repo, issue, pr });
      if (next.action === "merge" || next.action === "handback") await act(project, next, fresh);
    } finally {
      ticketing.delete(key);
    }
  }

  // ---- The sweep (#65) ----

  /**
   * One round: every open ticket of every project, one at a time. Each ticket is a link on the event chain, so a real event
   * is handled between two tickets and never beside one, and dedupe is skipped (a sweep isn't an event). What a ticket is
   * owed is decided by `decide()` from the ticket as it is now, and done through the same `act()` an event goes through.
   * A round never rejects, and a second call while one is running joins it.
   */
  function sweep(): Promise<void> {
    if (sweeping !== undefined) return sweeping;
    const round: Promise<void> = sweepRound()
      .catch((error: unknown) => log.error("a sweep round crashed", { error }))
      .finally(() => {
        if (sweeping === round) sweeping = undefined;
      });
    sweeping = round;
    return round;
  }

  async function sweepRound(): Promise<void> {
    if (stopping !== undefined || now() < pausedUntil) return;
    let looked = 0;
    let rescued = 0;
    for (const project of projects.values()) {
      const repo = project.repo.toLowerCase();
      let tickets: number[];
      try {
        tickets = await tracker.openTickets(repo, project.triggerLabel);
      } catch (error) {
        if (pauseForLimit(error)) return;
        // One repo failing doesn't stop the others.
        log.warn("the sweep couldn't list the open tickets of a repo; the other repos are still looked at", { repo, error });
        continue;
      }
      for (const issue of tickets) {
        if (stopping !== undefined) return;
        try {
          looked++;
          if (await sweepTicket(project, issue)) rescued++;
        } catch (error) {
          if (pauseForLimit(error)) return;
          log.warn("the sweep couldn't look at a ticket; it is looked at again next round", { repo, issue, error });
        }
      }
    }
    // Also what changed without a step, such as an issue a person closed.
    for (const project of projects.values()) touchDigest(project);
    if (stopping === undefined) log.info(`sweep: looked at ${looked} open ticket${looked === 1 ? "" : "s"}, rescued ${rescued}`, { mark: "ignore" });
  }

  /** A rate limit ends the round without a failure, and no round starts before it is over. True when `error` is one. */
  function pauseForLimit(error: unknown): boolean {
    const until = rateLimitResetOf(error);
    if (until === undefined) return false;
    pausedUntil = Math.max(pausedUntil, until.getTime());
    log.info(`sweep: GitHub's rate limit ends this round early; the next one starts after ${until.toISOString()}`, { mark: "ignore" });
    return true;
  }

  function sweepTicket(project: Project, issue: number): Promise<boolean> {
    const work = chain.then(() => sweepOne(project, issue));
    chain = work.then(
      () => undefined,
      () => undefined,
    );
    return work;
  }

  /** True when the ticket was owed a step and the launcher took it. */
  async function sweepOne(project: Project, issue: number): Promise<boolean> {
    if (stopping !== undefined) return false;
    const repo = project.repo.toLowerCase();
    const ticket = `${repo}:${issue}`;
    const occupied = (): boolean => busy.has(ticket) || picking.has(ticket) || following.has(ticket) || muted.has(ticket) || previewing.has(ticket);
    // A ticket with a step queued or running, or one whose run is being followed up, is being worked on.
    if (occupied() || paused.has(ticket)) return false;
    if ((await active.list()).some((claim) => claim.repo === repo && claim.issue === issue)) return false;

    const state = await readTicket(tracker, repo, issue, project);
    // `labels` has names only. Who added the label is read from the issue's events, and only for a ticket that has no PR:
    // that is the only case the label can start anything. Not being able to read it starts nothing, but only for the label.
    let label: Sweep["label"];
    if (state.open && state.pr?.open !== true) {
      try {
        label = await tracker.labelledBy(repo, issue, project.triggerLabel);
      } catch (error) {
        if (rateLimitResetOf(error) !== undefined) throw error;
        log.warn("the sweep couldn't read who added the label, so no plan starts from it", { repo, issue, error });
      }
    }
    const history = await ledger.load();
    // A plan that stopped on blockers is started again once they have all closed (#107). Only the numbers `decide()` names
    // are read, one at a time, and a blocker that can't be read leaves the others unread: the sweep then starts nothing.
    let blockers: Record<number, boolean> | undefined;
    const toRead = label === undefined ? undefined : blockersToRead(repo, state, history, project);
    if (toRead !== undefined) {
      blockers = {};
      for (const number of toRead) {
        try {
          blockers[number] = await tracker.issueOpen(repo, number);
        } catch (error) {
          if (rateLimitResetOf(error) !== undefined) throw error;
          log.warn("the sweep couldn't read a blocker, so no plan starts from the blocked run", { repo, issue, blocker: number, error });
          blockers = undefined;
          break;
        }
      }
    }
    const at = now();
    const event: Sweep = {
      type: "sweep",
      repo,
      id: `sweep:${repo}:${issue}:${at}`,
      issue,
      now: at,
      ...(label === undefined ? {} : { label }),
      ...(blockers === undefined ? {} : { blockers }),
    };
    const decision = decide(event, state, history, project);
    if (decision.action === "ignore") return false;
    // What was read may be a moment old: a run that finished meanwhile is followed up by its own decision.
    if (occupied()) return false;
    log.warn(`sweep rescue: ${decision.action}: ${decision.reason}`, {
      mark: decision.action,
      repo,
      issue,
      step: decision.action,
      idleMs: decision.idleMs,
    });
    await act(project, decision, state, event);
    // A plan started from the label has answered that label's doorbell, so one that rings late starts no second plan. This
    // only saves a read: the deduper is in memory, and after a restart `decide()` holds the same line from the ledger (#82).
    if (decision.action === "pickup" && decision.triggerCommentId === undefined && decision.unblocked !== true && label !== undefined) {
      deduper.record({
        type: "labelled",
        repo,
        id: labelledEventId(issue, label.name, label.at),
        issue,
        label: label.name,
        actorId: label.actorId,
        labelledAt: label.at,
      });
    }
    return true;
  }

  function armSweep(delayMs: number): void {
    if (sweepMs <= 0 || stopping !== undefined || sweepTimer !== undefined) return;
    sweepTimer = setTimeout(() => {
      sweepTimer = undefined;
      // Counted from the end of this round, so a slow one never overlaps the next.
      void sweep().then(() => armSweep(sweepMs));
    }, delayMs);
    sweepTimer.unref();
  }

  function reportSourceError(repo: string, error: unknown): void {
    if (error instanceof DeliveryAbandonedError) {
      const next =
        sweepMs > 0
          ? `the sweep looks at every open ticket every ${sweepMs / 60_000} minutes and should pick that ticket up`
          : "the sweep is off, so nothing rings again for it until something else happens on that ticket";
      log.error(`LOST DOORBELL: gave up on an event; ${next}`, {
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

  /** Pauses the tickets of the records and claims this version doesn't know, and says so once. Counts and ticket IDs only. */
  function pause(runs: readonly UnknownRun[], claims: readonly UnknownClaim[]): void {
    paused.clear();
    for (const item of [...runs, ...claims]) paused.add(`${item.repo}:${item.issue}`);
    if (paused.size === 0) return;
    const tickets = [...paused].sort();
    log.warn(
      "run records and claims this version doesn't know are kept on file and left out of every decision; their tickets are left alone until a launcher that knows them runs",
      { records: runs.length, claims: claims.length, ticketCount: tickets.length, tickets: tickets.slice(0, 20) },
    );
  }

  async function stop(): Promise<void> {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    clearTimeout(sweepTimer);
    sweepTimer = undefined;
    // A step waiting for its second try keeps its claim too, and is tried at the next start.
    for (const timer of retryWaits.values()) clearTimeout(timer);
    retryWaits.clear();
    // A step waiting out a usage limit keeps its claim, and runs at the next start.
    clearTimeout(usage.timer);
    usage.timer = undefined;
    // Closed before the abort, so when a run in flight ends, no waiting step is started and recorded as a run that never
    // was. Their claims stay as they are, for the next start.
    queue.close();
    // Before waiting for the sources, so a run in flight is cut short by the launcher before a stop signal to the unit can
    // end it as a failure.
    abort.abort();
    await Promise.allSettled(sources.map((source) => source.stop()));
    await queue.idle();
    // A round in flight stops at its next ticket; it is waited for so nothing it started is left running.
    await sweeping;
    await chain;
    // Each one settles within the notifier's own time limit.
    await Promise.all(notifying);
    // Last: every step is recorded by now. Each of its calls to GitHub has its own time limit.
    await digest?.stop();
  }

  const launcher: Launcher = {
    async start() {
      try {
        // First, and before any event can arrive: an unreadable store stops the start, and what was owed is queued before
        // the first poll can decide the same steps again.
        const { claims, unknown: unknownClaims } = await active.listAll();
        const { unknown: unknownRuns } = await ledger.loadAll(); // an unreadable ledger stops the start too, not only an unreadable store
        pause(unknownRuns, unknownClaims);
        await recover(claims);
        await Promise.all(sources.map((source) => source.start((event) => handle(event))));
        // After the claims are settled and the sources have had their first look, so what a poll would have started is
        // started by the poll, and the sweep only finds what is still owed.
        armSweep(0);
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
    sweep,
    reportSourceError,
  };
  return launcher;
}
