import type { Project } from "./config.js";
import { decide, type Decision, type RunFinished } from "./decide.js";
import { createDeduper } from "./dedupe.js";
import { DeliveryAbandonedError, type EventSource, type LauncherEvent } from "./events.js";
import type { Ledger } from "./ledger.js";
import type { Logger } from "./log.js";
import { createQueue } from "./queue.js";
import { sessionToResume, type RunBranch, type Runner, type RunnerCommand, type RunRequest, type RunResult } from "./runner.js";
import type { RunRecord, TicketState } from "./state.js";
import type { Tracker } from "./tracker.js";

/**
 * The launcher's main loop (ADR 0008). Events from every source pass one dedupe step, then for each one the launcher
 * re-reads the ticket through the `Tracker`, loads the ledger and asks `decide()` for the next step, then acts on it:
 * a run goes on a one-slot queue for the `Runner`, a handback or a request for review is a comment. It imports only
 * interfaces; `main.ts` chooses the implementations.
 *
 * An event is a doorbell, not the truth: nothing here reads an event's payload except to find the ticket it is about.
 * Nothing here merges, closes an issue or marks a PR ready yet. `ready` posts a comment and a label asking the human to
 * review. ADR 0010 replaces that with a merge step in this file (#37); until it lands, this is how a ticket ends.
 */

/** The label `ready` adds to the PR. GitHub won't let the PR's author, who is the human in BYO-token mode, be asked to review it. */
export const READY_LABEL = "agent:ready";

export interface LauncherDeps {
  sources: readonly EventSource[];
  tracker: Tracker;
  runner: Runner;
  ledger: Ledger;
  projects: readonly Project[];
  log: Logger;
  /** Milliseconds since the epoch; injectable for tests. */
  now?: () => number;
}

export interface Launcher {
  /** Starts every source. */
  start(): Promise<void>;
  /** Stops every source, cancels the run in flight and resolves once its ledger entry is written. */
  stop(): Promise<void>;
  /** Handles one event. Rejects if it couldn't be handled, so the source delivers it again (at-least-once). */
  handle(event: LauncherEvent): Promise<void>;
  /** For a source's `onError`. A `DeliveryAbandonedError` is a lost doorbell and is logged loudly. */
  reportSourceError(repo: string, error: unknown): void;
}

export function createLauncher(deps: LauncherDeps): Launcher {
  const { sources, tracker, runner, ledger, log } = deps;
  const now = deps.now ?? Date.now;
  const projects = new Map(deps.projects.map((project) => [project.repo.toLowerCase(), project]));
  const deduper = createDeduper();
  const abort = new AbortController();
  const queue = createQueue((error, job) => log.error("a queued job crashed", { job: job.key, error }));
  let stopping: Promise<void> | undefined;
  // Events are handled one at a time, so the same event from two sources is seen as a duplicate, not raced.
  let chain: Promise<void> = Promise.resolve();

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
      log.info("duplicate event dropped", { repo: event.repo, event: event.id });
      return;
    }
    const issue = await tracker.ticketFor(event.repo, event);
    if (issue === undefined) {
      log.info("event isn't about a pipeline ticket", { repo: event.repo, event: event.id });
      deduper.record(event);
      return;
    }
    // The doorbell rang; what is true now comes from the tracker and the ledger, never from the event.
    const state = await tracker.read(event.repo, issue);
    const history = await ledger.load();
    const decision = decide(event, state, history, project);
    log.info(`${decision.action}: ${decision.reason}`, { repo: event.repo, issue, event: event.id });
    await act(project, decision, state);
    deduper.record(event);
  }

  async function act(project: Project, decision: Decision, state: TicketState): Promise<void> {
    switch (decision.action) {
      case "ignore":
        return;
      case "handback":
        return handback(project, decision, state);
      case "ready":
        return ready(project, decision, state);
      case "pickup":
      case "build":
      case "review":
      case "fix": {
        const command = decision.action;
        const issue = decision.issue ?? state.issue;
        const key = [project.repo.toLowerCase(), issue, command, decision.sha ?? decision.planId ?? ""].join(":");
        if (!queue.add({ key, run: () => runJob(project, command, decision, state) })) {
          log.info("already queued or running, or the launcher is stopping", { key });
        }
        return;
      }
    }
  }

  async function runJob(project: Project, command: RunnerCommand, decision: Decision, state: TicketState): Promise<void> {
    const repo = project.repo.toLowerCase();
    const issue = decision.issue ?? state.issue;
    const history = await ledger.load();
    let branch: RunBranch = { kind: "new" };
    if (command === "fix") {
      const ref = state.pr?.headRef;
      if (ref === undefined) {
        log.error("fix has no PR head branch to work on", { repo, issue });
        return;
      }
      branch = { kind: "existing", name: ref };
    }
    const resume = sessionToResume(history, repo, issue, command);
    const request: RunRequest = {
      project,
      ticket: issue,
      command,
      branch,
      ...(decision.pr === undefined ? {} : { pr: decision.pr }),
      ...(resume === undefined ? {} : { resumeSessionId: resume }),
    };

    const startedAt = iso();
    log.info(`run started: ${command}`, { repo, issue, pr: decision.pr });
    let result: RunResult | undefined;
    try {
      result = await runner.run(request, abort.signal);
    } catch (error) {
      log.error("the runner couldn't run the step", { repo, issue, command, error });
    }
    const outcome = result?.outcome ?? "failed";
    const planId = command === "build" ? decision.planId : result?.marker?.kind === "plan" ? result.marker.id : undefined;
    const record: RunRecord = {
      repo,
      issue,
      command,
      outcome,
      commentIds: result?.commentIds ?? [],
      startedAt,
      finishedAt: iso(),
      // A run that never got going (the launcher cut it short, or the runner threw before starting: a locked keyring, a
      // bad workdir) hasn't acted on its command, so the same `/approve` may start it again once that is fixed.
      ...(decision.triggerCommentId === undefined || outcome === "cancelled" || result === undefined
        ? {}
        : { triggerCommentId: decision.triggerCommentId }),
      ...(result?.sessionId == null ? {} : { sessionId: result.sessionId }),
      ...(planId === undefined ? {} : { planId }),
      ...(decision.sha === undefined ? {} : { headSha: decision.sha }),
    };
    await ledger.append(record);
    log.info(`run finished: ${command} ${outcome}`, { repo, issue, comments: record.commentIds.length, ms: result?.durationMs });
    if (stopping !== undefined) return;

    const finished: RunFinished = {
      type: "run-finished",
      repo,
      id: `run-finished:${repo}:${issue}:${command}:${record.finishedAt ?? ""}`,
      issue,
      command,
      outcome,
    };
    try {
      const after = await tracker.read(repo, issue);
      const next = decide(finished, after, await ledger.load(), project);
      log.info(`${next.action}: ${next.reason}`, { repo, issue, event: finished.id });
      await act(project, next, after);
    } catch (error) {
      log.error("could not decide the step after a run", { repo, issue, command, error });
    }
  }

  async function handback(project: Project, decision: Decision, state: TicketState): Promise<void> {
    const repo = project.repo.toLowerCase();
    const issue = decision.issue ?? state.issue;
    const startedAt = iso();
    const id = await tracker.comment(repo, decision.pr ?? issue, `Handing this back to you: ${decision.reason}.`);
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
    });
  }

  /** Asks the human to review. The only things it writes are a comment and a label. */
  async function ready(project: Project, decision: Decision, state: TicketState): Promise<void> {
    const repo = project.repo.toLowerCase();
    const issue = decision.issue ?? state.issue;
    if (decision.pr === undefined || decision.sha === undefined) throw new Error("a ready decision needs a PR and a head");
    const startedAt = iso();
    const id = await tracker.comment(
      repo,
      decision.pr,
      `Ready for your review: the agent review approved \`${decision.sha.slice(0, 7)}\` and its checks are green. Nothing has been merged.`,
    );
    // Recorded before the label, so a failure on the label can't make the next doorbell post a second comment.
    await ledger.append({
      repo,
      issue,
      command: "ready",
      outcome: "done",
      commentIds: [id],
      headSha: decision.sha,
      startedAt,
      finishedAt: iso(),
    });
    try {
      await tracker.addLabel(repo, decision.pr, READY_LABEL);
    } catch (error) {
      log.warn("could not add the ready label; the comment was posted", { repo, pr: decision.pr, error });
    }
  }

  function reportSourceError(repo: string, error: unknown): void {
    if (error instanceof DeliveryAbandonedError) {
      log.error("LOST DOORBELL: gave up on an event, so nothing rings again for it until something else happens on that ticket", {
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
    await Promise.allSettled(sources.map((source) => source.stop()));
    queue.close();
    abort.abort();
    await queue.idle();
    await chain;
  }

  const launcher: Launcher = {
    async start() {
      try {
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
