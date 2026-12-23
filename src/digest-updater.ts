import type { ActiveStore } from "./active.js";
import { DIGEST_TITLE, planDigest, renderDigest, whatThisDoes, type DigestPlan, type TicketFacts } from "./digest.js";
import type { Ledger } from "./ledger.js";
import type { Logger } from "./log.js";
import { rateLimitResetOf, type Tracker } from "./tracker.js";

/**
 * Keeps one digest issue per project up to date (#175, ADR 0019). `touch()` only says something may have changed: it
 * returns at once, and the update runs on its own, outside the launcher's event chain and job queue, so it can't hold up
 * or stop a step. One update per project runs at a time, at most once every `DIGEST_INTERVAL_MS`, and the issue is
 * written only when the page differs from what is there. A failure is logged and left until the next `touch()`. `stop()`
 * ends an update before its next tracker call.
 */

export const DIGEST_INTERVAL_MS = 5 * 60_000;

export interface DigestUpdaterDeps {
  tracker: Tracker;
  ledger: Ledger;
  active: ActiveStore;
  log: Logger;
  /** Milliseconds since the epoch. */
  now: () => number;
}

export interface DigestUpdater {
  /** `repo` is lowercased, as in the ledger. */
  touch(repo: string): void;
  /** Clears the timers and resolves once the tracker calls in flight are over. No further one is made. */
  stop(): Promise<void>;
}

interface Project {
  /** Something was touched since the last update began. */
  dirty: boolean;
  running?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  /** The earliest time the next update may start. */
  notBefore: number;
  /** The digest issue and its body as last read or written. */
  found?: { issue: number; body: string };
  /** Title and PR text of merged tickets, by merge commit: neither changes what was merged. */
  merged: Map<string, { title: string; summary: string }>;
}

const sameText = (a: string, b: string): boolean => a.replace(/\r\n/g, "\n").trimEnd() === b.replace(/\r\n/g, "\n").trimEnd();

/** The issue is gone, so the next update looks for it again. */
const isGone = (error: unknown): boolean => {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 404 || status === 410;
};

/** Thrown to end an update early once `stop()` was called. It isn't a failure. */
const STOPPED = Symbol("stopped");

export function createDigestUpdater(deps: DigestUpdaterDeps): DigestUpdater {
  const { tracker, ledger, active, log, now } = deps;
  const projects = new Map<string, Project>();
  let stopped = false;

  function endIfStopped(): void {
    if (stopped) throw STOPPED;
  }

  function schedule(repo: string, project: Project): void {
    if (stopped || project.running !== undefined || project.timer !== undefined) return;
    const wait = project.notBefore - now();
    if (wait <= 0) return run(repo, project);
    project.timer = setTimeout(() => {
      delete project.timer;
      run(repo, project);
    }, wait);
    project.timer.unref();
  }

  function run(repo: string, project: Project): void {
    if (stopped) return;
    project.dirty = false;
    project.notBefore = now() + DIGEST_INTERVAL_MS;
    project.running = update(repo, project)
      .catch((error: unknown) => {
        if (error === STOPPED) return;
        const reset = rateLimitResetOf(error);
        if (reset !== undefined) project.notBefore = Math.max(project.notBefore, reset.getTime());
        log.warn("couldn't update the digest issue; it is tried again when something else happens", { repo, error });
      })
      .finally(() => {
        delete project.running;
        if (project.dirty) schedule(repo, project);
      });
  }

  /** A title or PR text that can't be read is left out. A rate limit or `stop()` ends the update. */
  async function optional<T>(read: () => Promise<T>): Promise<T | undefined> {
    endIfStopped();
    try {
      return await read();
    } catch (error) {
      if (rateLimitResetOf(error) !== undefined) throw error;
      return undefined;
    }
  }

  async function gather(repo: string, project: Project, plan: DigestPlan): Promise<string> {
    const tickets = new Map<number, TicketFacts>();
    const summaries = new Map<string, string>();
    const known = async (issue: number): Promise<void> => {
      if (tickets.has(issue)) return;
      tickets.set(issue, (await optional(() => tracker.issueSummary(repo, issue))) ?? {});
    };
    for (const merge of plan.merged) {
      const { issue, commitSha } = merge;
      if (commitSha === undefined) continue;
      const kept = project.merged.get(commitSha);
      if (kept === undefined) {
        await known(issue);
        const title = tickets.get(issue)?.title;
        const pull = await optional(() => tracker.mergedPull(repo, issue, commitSha));
        const summary = pull === undefined ? "" : (whatThisDoes(pull.body) ?? "");
        // Kept only when both were read, so a failed read is tried again next time.
        if (title !== undefined && pull !== undefined) project.merged.set(commitSha, { title, summary });
        summaries.set(commitSha, summary);
        continue;
      }
      if (!tickets.has(issue)) tickets.set(issue, { title: kept.title });
      summaries.set(commitSha, kept.summary);
    }
    // Open tickets are read every time, whatever was kept: whether they are closed can change.
    for (const ticket of plan.tickets) {
      tickets.delete(ticket.issue);
      await known(ticket.issue);
    }
    for (const item of [...plan.merged, ...plan.failed, ...plan.moved]) await known(item.issue);
    return renderDigest(plan, { tickets, summaries });
  }

  async function update(repo: string, project: Project): Promise<void> {
    // The claims first, as `pnpm status` reads them: a run's record is written before its claim goes.
    const claims = await active.list();
    const runs = await ledger.load();
    const body = await gather(repo, project, planDigest(repo, runs, claims, new Date(now())));
    endIfStopped();
    project.found ??= await tracker.findDigest(repo);
    endIfStopped();
    // Nothing was found, so it is created. After an answer that got lost, the next update looks before creating again.
    if (project.found === undefined) {
      const issue = await tracker.openIssue(repo, DIGEST_TITLE, body);
      project.found = { issue, body };
      log.info(`digest issue #${issue} created`, { repo, issue });
      return;
    }
    const { issue } = project.found;
    if (sameText(project.found.body, body)) return;
    try {
      await tracker.editIssueBody(repo, issue, body);
    } catch (error) {
      if (isGone(error)) delete project.found;
      throw error;
    }
    project.found = { issue, body };
  }

  return {
    touch(repo) {
      if (stopped) return;
      let project = projects.get(repo);
      if (project === undefined) {
        project = { dirty: false, notBefore: 0, merged: new Map() };
        projects.set(repo, project);
      }
      project.dirty = true;
      schedule(repo, project);
    },
    async stop() {
      stopped = true;
      for (const project of projects.values()) clearTimeout(project.timer);
      await Promise.all([...projects.values()].map((project) => project.running));
    },
  };
}
