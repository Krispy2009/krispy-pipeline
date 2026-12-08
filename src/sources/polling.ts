import { z } from "zod";
import {
  bodyHash,
  checksCompletedEventId,
  commentEventId,
  DeliveryAbandonedError,
  headEventId,
  issueEditedEventId,
  LauncherEvent,
  labelledEventId,
  reactionEventId,
  type EventSource,
} from "../events.js";
import type { GitHubClient } from "../github/client.js";
import { GitHubApiError, RateLimitedError } from "../github/errors.js";
import { cursorPath, loadCursor, saveCursor, type Cursor, type RepoCursor } from "./cursor.js";

// Lives in events.ts so every source and the launcher share one class; re-exported for existing importers.
export { DeliveryAbandonedError };

export const DEFAULT_INTERVAL_MS = 45_000;
/** ADR 0008 keeps 0001's 30–60 s polling interval. */
export const MIN_INTERVAL_MS = 30_000;
export const MAX_INTERVAL_MS = 60_000;
/** How many times one event is delivered to a rejecting handler before the source gives up on it. */
export const DEFAULT_MAX_DELIVERY_ATTEMPTS = 5;
/** How far back the first comment poll of a repo looks, to absorb clock skew against GitHub. */
const BASELINE_MARGIN_MS = 5 * 60_000;
const PER_PAGE = 100;

const repoName = z
  .string()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "must look like owner/name")
  .refine((r) => r.split("/").every((part) => part !== "." && part !== ".."), "must not be . or ..")
  .transform((r) => r.toLowerCase());

const optionsSchema = z.object({
  repos: z.array(repoName).min(1),
  intervalMs: z.number().int().min(MIN_INTERVAL_MS).max(MAX_INTERVAL_MS).default(DEFAULT_INTERVAL_MS),
  triggerLabel: z.string().min(1).default("agent:build"),
  headPrefix: z.string().min(1).default("krispy/"),
  maxDeliveryAttempts: z.number().int().min(1).default(DEFAULT_MAX_DELIVERY_ATTEMPTS),
});

export interface PollingSourceOptions {
  client: GitHubClient;
  /** `owner/name` of each repo to poll. */
  repos: readonly string[];
  /** Milliseconds between the end of one poll and the start of the next. 30–60 s, default 45 s. */
  intervalMs?: number;
  /** Label whose addition is a `labelled` event, and whose open issues are watched for body edits. */
  triggerLabel?: string;
  /** Branch prefix of the pipeline's PRs. */
  headPrefix?: string;
  /**
   * How many times one event is handed to a rejecting handler before it is skipped and reported to `onError` as a
   * `DeliveryAbandonedError`. Without a cap, one bad event would hold up every later event on its repo. An abandoned
   * event is skipped for good: the cursor moves past it, so it is a lost doorbell (ADR 0008). The count is kept in
   * memory, so after a restart only events still under the cap are retried. Default 5.
   */
  maxDeliveryAttempts?: number;
  /**
   * The plan comments waiting for approval in `repo`: one per ticket whose latest launcher plan has no build yet (#50).
   * A reaction doesn't touch a comment's `updated_at` and isn't an issue event, so the only way to see a 👍 is to look
   * at these comments, one extra request each per poll. Without it no reaction is read. The source learns nothing
   * from the answer except where to look: `decide()` checks every reaction it is told about.
   */
  awaitingApproval?: (repo: string) => Promise<readonly AwaitingPlan[]>;
  /** Where the cursor lives. Defaults to `$XDG_STATE_HOME/krispy-pipeline/cursor.json`. */
  cursorFile?: string;
  /** Called when one repo's poll fails; the other repos carry on. Defaults to a line on stderr. */
  onError?: (repo: string, error: unknown) => void;
  /** Called after every poll of all repos, whether or not it emitted anything or failed. */
  onPollEnd?: () => void;
  /** Milliseconds since the epoch; injectable for tests. */
  now?: () => number;
}

/** A launcher plan comment no build has followed yet. */
export interface AwaitingPlan {
  issue: number;
  commentId: number;
}

// ---- GitHub response shapes: only the fields used. Everything else is ignored. ----

const user = z.object({ id: z.number().int().positive() });
const timestamp = z.iso.datetime();

const issueEventsSchema = z.array(
  z.object({
    id: z.number().int().positive(),
    event: z.string(),
    actor: user.nullable().optional(),
    created_at: timestamp,
    label: z.object({ name: z.string() }).nullable().optional(),
    issue: z
      .object({ number: z.number().int().positive(), pull_request: z.unknown().optional() })
      .nullable()
      .optional(),
  }),
);

const issuesSchema = z.array(
  z.object({
    number: z.number().int().positive(),
    body: z.string().nullable().optional(),
    user: user.nullable(),
    pull_request: z.unknown().optional(),
  }),
);

const commentsSchema = z.array(
  z.object({
    id: z.number().int().positive(),
    issue_url: z.string(),
    body: z.string().nullable().optional(),
    user: user.nullable(),
    updated_at: timestamp,
  }),
);

const reactionsSchema = z.array(
  z.object({
    id: z.number().int().positive(),
    user: user.nullable(),
    content: z.string(),
    created_at: timestamp,
  }),
);

const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

const pullsSchema = z.array(
  z.object({
    number: z.number().int().positive(),
    user: user.nullable(),
    head: z.object({
      ref: z.string(),
      sha,
      repo: z.object({ full_name: z.string() }).nullable(),
    }),
  }),
);

const checkSuitesSchema = z.object({
  check_suites: z.array(
    z.object({
      id: z.number().int().positive(),
      status: z.string().nullable(),
      conclusion: z.string().nullable(),
      updated_at: timestamp,
      app: z.object({ id: z.number().int().positive() }).nullable(),
    }),
  ),
});

const ISSUE_URL_NUMBER = /\/issues\/(\d+)$/;

/**
 * Polls each repo through the GitHub client (which sends conditional requests, so quiet polls are 304s) and emits
 * `LauncherEvent`s. Delivery is at-least-once: the cursor advances only after a repo's events were all delivered.
 */
export function createPollingSource(options: PollingSourceOptions): EventSource {
  const parsed = optionsSchema.parse({
    repos: options.repos,
    intervalMs: options.intervalMs,
    triggerLabel: options.triggerLabel,
    headPrefix: options.headPrefix,
    maxDeliveryAttempts: options.maxDeliveryAttempts,
  });
  const repos = [...new Set(parsed.repos)];
  const { client } = options;
  const file = options.cursorFile ?? cursorPath();
  const now = options.now ?? Date.now;
  const reportError = options.onError ?? defaultOnError;
  // A faulty caller callback must not stop polling: an `onError` throw would skip the remaining repos, and a throw
  // out of `pollAll()` would be an unhandled rejection.
  const onError = (repo: string, err: unknown): void => {
    try {
      reportError(repo, err);
    } catch {
      // Ignored on purpose.
    }
  };

  let cursor: Cursor | undefined;
  let onEvent: ((event: LauncherEvent) => void | Promise<void>) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  let started = false;
  let stopped = false;
  let pausedUntil = 0;
  /** Per repo: how many times each event ID has been rejected by the handler since the repo's cursor last moved. */
  const failures = new Map<string, Map<string, number>>();

  async function pollAll(): Promise<void> {
    try {
      await pollRepos();
    } finally {
      try {
        options.onPollEnd?.();
      } catch (err) {
        // Not a repo failure, so it doesn't go through `onError`, which is keyed by repo.
        const message = err instanceof Error ? err.message : "unknown error";
        process.stderr.write(`krispy-pipeline: onPollEnd threw: ${message}\n`);
      }
    }
  }

  async function pollRepos(): Promise<void> {
    for (const repo of repos) {
      if (stopped) return;
      // One token serves every repo, so a rate limit on one applies to all.
      if (now() < pausedUntil) return;
      try {
        await pollRepo(repo);
      } catch (err) {
        if (err instanceof RateLimitedError) pausedUntil = err.resetAt.getTime();
        onError(repo, err);
      }
    }
  }

  async function pollRepo(repo: string): Promise<void> {
    if (cursor === undefined || onEvent === undefined) return;
    const previous = cursor.repos[repo];
    const { next, events } = await observe(repo, previous);
    // A repo seen for the first time is a silent baseline: nothing in its history is replayed.
    if (previous !== undefined) {
      const rejected = failures.get(repo) ?? new Map<string, number>();
      failures.set(repo, rejected);
      for (const event of events) {
        if (stopped) return;
        // One malformed object must not stall the repo: report it and move on, as for an abandoned delivery.
        const checked = LauncherEvent.safeParse(event);
        if (!checked.success) {
          onError(repo, new Error(`dropped an observed event that is not a valid LauncherEvent: ${checked.error.message}`));
          continue;
        }
        const valid = checked.data;
        const attempts = rejected.get(valid.id) ?? 0;
        if (attempts >= parsed.maxDeliveryAttempts) continue;
        try {
          await onEvent(valid);
        } catch (err) {
          rejected.set(valid.id, attempts + 1);
          if (attempts + 1 < parsed.maxDeliveryAttempts) throw err;
          onError(repo, new DeliveryAbandonedError(valid.id, attempts + 1, { cause: err }));
        }
      }
    }
    cursor.repos[repo] = next;
    await saveCursor(file, cursor);
    failures.delete(repo);
  }

  /** Reads every endpoint for `repo` and works out the events since `previous`, without emitting anything. */
  async function observe(
    repo: string,
    previous: RepoCursor | undefined,
  ): Promise<{ next: RepoCursor; events: LauncherEvent[] }> {
    const base = `/repos/${repo}`;
    const events: LauncherEvent[] = [];
    const label = parsed.triggerLabel;

    // 1. Label additions. Newest first from GitHub; reported oldest first.
    const issueEvents = (await client.get(`${base}/issues/events?per_page=${PER_PAGE}`, issueEventsSchema)).data;
    const lastSeen = previous?.lastIssueEventId ?? 0;
    let lastIssueEventId = lastSeen;
    for (const e of [...issueEvents].sort((a, b) => a.id - b.id)) {
      lastIssueEventId = Math.max(lastIssueEventId, e.id);
      // GitHub matches label names case-insensitively (the `labels=` filter below does too). The event carries the
      // name as GitHub reports it, so its ID names the GitHub object.
      const name = e.label?.name;
      if (e.id <= lastSeen || e.event !== "labeled" || name?.toLowerCase() !== label.toLowerCase()) continue;
      if (name === undefined || e.actor == null || e.issue == null || e.issue.pull_request !== undefined) continue;
      events.push({
        type: "labelled",
        repo,
        id: labelledEventId(e.issue.number, name, e.created_at),
        issue: e.issue.number,
        label: name,
        actorId: e.actor.id,
        labelledAt: e.created_at,
      });
    }

    // 2. Body edits of open trigger-labelled issues. An issue seen for the first time is recorded, not reported:
    // its `labelled` event is the doorbell.
    const issuesPath = `${base}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=${PER_PAGE}`;
    const issues = (await client.get(issuesPath, issuesSchema)).data;
    const bodyHashes: Record<string, string> = {};
    for (const issue of issues) {
      if (issue.pull_request !== undefined || issue.user === null) continue;
      const key = String(issue.number);
      const hash = bodyHash(issue.body);
      bodyHashes[key] = hash;
      const before = previous?.bodyHashes[key];
      if (before === undefined || before === hash) continue;
      events.push({
        type: "issue-edited",
        repo,
        id: issueEditedEventId(issue.number, hash),
        issue: issue.number,
        authorId: issue.user.id,
        bodyHash: hash,
      });
    }

    // 3. Comments on issues and PRs, created or edited since the last poll. Ascending by update time, so a full page
    // is picked up where it left off on the next poll.
    // The first-poll baseline starts a few minutes back, in case this machine's clock runs ahead of GitHub's. The
    // baseline emits nothing, and `commentsSince` then moves on to GitHub's own timestamps.
    const since = previous?.commentsSince ?? new Date(now() - BASELINE_MARGIN_MS).toISOString();
    const seenAtSince = new Set(previous?.commentsAtSince ?? []);
    const commentsPath =
      `${base}/issues/comments?sort=updated&direction=asc&per_page=${PER_PAGE}&since=${encodeURIComponent(since)}`;
    const comments = (await client.get(commentsPath, commentsSchema)).data;
    let commentsSince = since;
    let commentsAtSince = [...seenAtSince];
    const sinceMs = Date.parse(since);
    for (const c of comments) {
      const updatedMs = Date.parse(c.updated_at);
      if (updatedMs < sinceMs || (updatedMs === sinceMs && seenAtSince.has(c.id))) continue;
      const updatedAt = new Date(updatedMs).toISOString();
      if (updatedMs > Date.parse(commentsSince)) {
        commentsSince = updatedAt;
        commentsAtSince = [];
      }
      if (updatedMs === Date.parse(commentsSince)) commentsAtSince.push(c.id);
      const issue = ISSUE_URL_NUMBER.exec(c.issue_url)?.[1];
      if (issue === undefined || c.user === null) continue;
      events.push({
        type: "comment",
        repo,
        id: commentEventId(c.id, c.updated_at),
        issue: Number(issue),
        commentId: c.id,
        authorId: c.user.id,
        body: c.body ?? "",
        updatedAt: c.updated_at,
      });
    }

    // 4. Head SHAs of open pipeline PRs. Only branches in this repo: a fork can name a branch `krispy/…` too.
    const pulls = (await client.get(`${base}/pulls?state=open&per_page=${PER_PAGE}`, pullsSchema)).data;
    const heads: Record<string, string> = {};
    for (const pr of pulls) {
      if (!pr.head.ref.startsWith(parsed.headPrefix)) continue;
      if (pr.head.repo === null || pr.head.repo.full_name.toLowerCase() !== repo || pr.user === null) continue;
      const key = String(pr.number);
      heads[key] = pr.head.sha;
      if (previous?.heads[key] === pr.head.sha) continue;
      events.push({
        type: "pr-head-changed",
        repo,
        id: headEventId(pr.number, pr.head.sha),
        pr: pr.number,
        sha: pr.head.sha,
        authorId: pr.user.id,
      });
    }

    // 5. Completed check suites on those heads.
    const checkSuites: Record<string, string[]> = {};
    for (const head of new Set(Object.values(heads))) {
      const suitesPath = `${base}/commits/${head}/check-suites?per_page=${PER_PAGE}`;
      const suites = (await client.get(suitesPath, checkSuitesSchema)).data.check_suites;
      const seen = new Set(previous?.checkSuites[head] ?? []);
      const keys: string[] = [];
      for (const suite of suites) {
        if (suite.status !== "completed" || suite.app === null) continue;
        const key = `${suite.id}:${suite.updated_at}`;
        keys.push(key);
        if (seen.has(key)) continue;
        events.push({
          type: "checks-completed",
          repo,
          id: checksCompletedEventId(head, suite.id, suite.updated_at),
          sha: head,
          checkSuiteId: suite.id,
          appId: suite.app.id,
          conclusion: suite.conclusion,
          updatedAt: suite.updated_at,
        });
      }
      checkSuites[head] = keys;
    }

    // 6. 👍 on the plan comments waiting for approval. Only a `+1` from a known user is reported, and each reaction ID
    // once: removing and re-adding a 👍 gives a new ID, so it is reported again and `decide()` judges it.
    const reactions: Record<string, number[]> = {};
    for (const waiting of (await options.awaitingApproval?.(repo)) ?? []) {
      const key = String(waiting.commentId);
      let list: z.output<typeof reactionsSchema>;
      try {
        list = (await client.get(`${base}/issues/comments/${waiting.commentId}/reactions?content=%2B1&per_page=${PER_PAGE}`, reactionsSchema)).data;
      } catch (err) {
        // A deleted comment has no reactions. Anything else fails the poll, so the cursor stays and the next poll retries.
        if (err instanceof GitHubApiError && err.status === 404) continue;
        throw err;
      }
      const seen = new Set(previous?.reactions?.[key] ?? []);
      const ids: number[] = [];
      for (const reaction of list) {
        if (reaction.user === null || reaction.content !== "+1") continue;
        ids.push(reaction.id);
        if (seen.has(reaction.id)) continue;
        events.push({
          type: "reaction",
          repo,
          id: reactionEventId(waiting.commentId, reaction.id),
          issue: waiting.issue,
          commentId: waiting.commentId,
          reactionId: reaction.id,
          userId: reaction.user.id,
          content: reaction.content,
          createdAt: reaction.created_at,
        });
      }
      reactions[key] = ids;
    }

    return {
      next: { lastIssueEventId, commentsSince, commentsAtSince, bodyHashes, heads, checkSuites, reactions },
      events,
    };
  }

  function schedule(): void {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      inFlight = pollAll().finally(() => {
        inFlight = undefined;
        schedule();
      });
    }, parsed.intervalMs);
  }

  return {
    async start(handler) {
      if (started) throw new Error("PollingSource already started");
      started = true;
      try {
        cursor = await loadCursor(file);
      } catch (err) {
        // Let the caller fix the file and start this instance again.
        started = false;
        throw err;
      }
      onEvent = handler;
      inFlight = pollAll().finally(() => {
        inFlight = undefined;
      });
      await inFlight;
      schedule();
    },

    async stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      await inFlight;
    },
  };
}

function defaultOnError(repo: string, error: unknown): void {
  // Client errors never carry the token (src/github/errors.ts), so the message is safe to print.
  const message = error instanceof Error ? error.message : "unknown error";
  process.stderr.write(`krispy-pipeline: polling ${repo} failed: ${message}\n`);
}
