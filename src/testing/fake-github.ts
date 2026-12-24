import type { z } from "zod";
import type { GetResult, GitHubClient } from "../github/client.js";
import { GitHubApiError, RateLimitedError } from "../github/errors.js";

/** GitHub-shaped objects for one invented repo. Logins are included so tests can show they're never used. */
export interface FakeRepo {
  issueEvents: unknown[];
  issues: unknown[];
  comments: { updated_at: string; [key: string]: unknown }[];
  pulls: unknown[];
  checkSuites: Record<string, unknown[]>;
  /** PR number to its reviews. */
  reviews: Record<number, unknown[]>;
  /** Head SHA to its combined status. */
  statuses: Record<string, unknown>;
  /**
   * PR number to its review threads, as GraphQL `reviewThreads` nodes. `id`, `commentId` and `reviewId` are filled in when
   * a test leaves them out; with no `reviewId` the thread is nobody's review (a person's standalone comment).
   */
  threads: Record<number, FakeThread[]>;
  /** PR number to the refusal its next merge gets, as GitHub would send it. */
  mergeRefusals: Record<number, { status: number; message: string }>;
  /** Comment ID to its reactions, as `GET /issues/comments/{id}/reactions` lists them. A comment not in `comments` is a 404. */
  reactions: Record<number, unknown[]>;
  /** Branch name to its tip, as `GET /branches/{name}` gives it (#66). A branch not listed is a 404. */
  branches: Record<string, string>;
  /** Commit SHA to the PRs `GET /commits/{sha}/pulls` gives for it (#175). A SHA not listed is a 404. */
  commitPulls?: Record<string, unknown[]>;
  /** Issue number to when its body was last edited (#177). Not listed is never edited. */
  editedAts?: Record<number, string>;
  /** PR number to what `GET /pulls/{n}/files` lists (#177). Its `changed_files` is a field of the pull itself. */
  pullFiles?: Record<number, unknown[]>;
}

/** A review thread as a test lists it (#85). */
export interface FakeThread {
  isResolved: boolean;
  id?: string;
  commentId?: number;
  reviewId?: number;
  /** The first comment's text (#176). Left out, the answer has none. */
  body?: string;
}

/** Which write the next call of that kind fails with (#85): `issue-lost` creates the issue and then loses the answer. */
export type FakeFailure = "issue" | "issue-lost" | "reply" | "resolve" | "resolve-silent";

/** One write the code under test made. Tests assert the whole list, so an unexpected write shows up. */
export interface FakeWrite {
  /** Absent for POST, so the many existing comment writes read as before. */
  method?: "PUT" | "PATCH";
  path: string;
  body: unknown;
}

/** The merge commit the fake reports for a merge that went through. */
export const FAKE_MERGE_SHA = "e".repeat(40);

/** The numeric ID comments made through `post` are attributed to (the token's owner in BYO-token mode). */
export const FAKE_SELF_ID = 1001;

const ROUTE = /^\/repos\/([^/]+\/[^/?]+)(\/[^?]*)?(?:\?(.*))?$/;

/**
 * An in-memory GitHub for `GitHubClient`'s `get`. Like the real client's ETag cache, it reports `unchanged: true`
 * when a path returns the same body as last time. Bodies go through the caller's schema, as the real client does.
 */
export class FakeGitHub implements GitHubClient {
  readonly repos = new Map<string, FakeRepo>();
  /** Repos whose every request fails with an HTTP 500. */
  readonly failing = new Set<string>();
  /** When set, the next request for this repo fails with a rate limit until `resetAt`. */
  rateLimit: { repo: string; resetAt: Date } | undefined;
  readonly calls: string[] = [];
  /** Every POST, in order. */
  readonly writes: FakeWrite[] = [];
  /** The ID the next comment made through `post` gets. */
  nextCommentId = 9001;
  /** The number the next issue made through `post` gets. */
  nextIssueNumber = 900;
  /** Each entry fails the next write of its kind, once (#85). */
  readonly failOnce: FakeFailure[] = [];
  /** The `unchanged` flag each successful request returned, in the same order as `calls` (failed requests have none). */
  readonly unchangedLog: { path: string; unchanged: boolean }[] = [];
  private readonly last = new Map<string, string>();

  repo(name: string): FakeRepo {
    let repo = this.repos.get(name);
    if (repo === undefined) {
      repo = {
        issueEvents: [],
        issues: [],
        comments: [],
        pulls: [],
        checkSuites: {},
        reviews: {},
        statuses: {},
        threads: {},
        mergeRefusals: {},
        reactions: {},
        branches: { main: BASE_SHA },
      };
      this.repos.set(name, repo);
    }
    return repo;
  }

  async get<T>(path: string, schema: z.ZodType<T>): Promise<GetResult<T>> {
    this.calls.push(path);
    // The token's own user (#85).
    if (path === "/user") return { data: schema.parse(ghUser(FAKE_SELF_ID)), unchanged: false };
    const match = ROUTE.exec(path);
    if (match === null) throw new Error(`fake GitHub: unexpected path ${path}`);
    const [, name = "", rest = "", query = ""] = match;
    const request = { method: "GET", path };
    if (this.failing.has(name)) throw new GitHubApiError("HTTP 500", request, 500);
    if (this.rateLimit?.repo === name) {
      const { resetAt } = this.rateLimit;
      this.rateLimit = undefined;
      throw new RateLimitedError(request, 403, resetAt);
    }
    const body = this.body(this.repo(name), rest, new URLSearchParams(query));
    const json = JSON.stringify(body);
    const unchanged = this.last.get(path) === json;
    this.last.set(path, json);
    this.unchangedLog.push({ path, unchanged });
    return { data: schema.parse(body), unchanged };
  }

  async post<T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
    this.writes.push({ path, body });
    const match = ROUTE.exec(path);
    const [, name = "", rest = ""] = match ?? [];
    if (rest === "/issues") {
      const repo = this.repo(name);
      const failure = this.take("issue", "issue-lost");
      if (failure === "issue") throw new GitHubApiError("HTTP 422", { method: "POST", path }, 422);
      const number = this.nextIssueNumber++;
      const given = typeof body === "object" && body !== null ? (body as { title?: unknown; body?: unknown; labels?: unknown }) : {};
      repo.issues.push({
        number,
        title: String(given.title ?? ""),
        body: String(given.body ?? ""),
        state: "open",
        user: ghUser(FAKE_SELF_ID),
        labels: Array.isArray(given.labels) ? given.labels.map((label) => ({ name: String(label) })) : [],
      });
      if (failure === "issue-lost") throw new GitHubApiError("request timed out after 30000 ms", { method: "POST", path });
      return schema.parse({ id: number + 100_000, number });
    }
    if (/^\/pulls\/\d+\/comments\/\d+\/replies$/.test(rest)) {
      if (this.take("reply") === "reply") throw new GitHubApiError("HTTP 500", { method: "POST", path }, 500);
      return schema.parse({ id: this.nextCommentId++ });
    }
    const comment = /^\/issues\/(\d+)\/comments$/.exec(rest);
    if (comment !== null) {
      const repo = this.repo(name);
      const id = this.nextCommentId++;
      const text = typeof body === "object" && body !== null && "body" in body ? String(body.body) : "";
      const now = new Date().toISOString();
      repo.comments.push({
        id,
        issue_url: `https://api.github.com/repos/${name}/issues/${comment[1]}`,
        body: text,
        user: ghUser(FAKE_SELF_ID),
        created_at: now,
        updated_at: now,
      });
      return schema.parse({ id });
    }
    if (/^\/issues\/\d+\/labels$/.test(rest)) return schema.parse([]);
    // Anything else (a close, a REST ready-for-review) is a bug in the code under test.
    throw new Error(`fake GitHub: unexpected write to ${path}`);
  }

  /** Only an issue's body (#175): anything else is a bug in the code under test. */
  async patch<T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
    this.writes.push({ method: "PATCH", path, body });
    const [, name = "", rest = ""] = ROUTE.exec(path) ?? [];
    const match = /^\/issues\/(\d+)$/.exec(rest);
    const given = typeof body === "object" && body !== null ? Object.keys(body) : [];
    if (match === null || given.length !== 1 || given[0] !== "body") throw new Error(`fake GitHub: unexpected write to ${path}`);
    const issue = this.repo(name).issues.find((i) => (i as { number: number }).number === Number(match[1])) as { body?: string } | undefined;
    if (issue === undefined) throw new GitHubApiError("HTTP 404 (Not Found)", { method: "PATCH", path }, 404);
    issue.body = String((body as { body: unknown }).body);
    return schema.parse(issue);
  }

  /** Only the merge endpoint,modelled on GitHub's answers: 405 for a draft or a refusal, 409 for a moved head. */
  async put<T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
    this.writes.push({ method: "PUT", path, body });
    const request = { method: "PUT", path };
    const [, name = "", rest = ""] = ROUTE.exec(path) ?? [];
    const merge = /^\/pulls\/(\d+)\/merge$/.exec(rest);
    if (merge === null) throw new Error(`fake GitHub: unexpected write to ${path}`);
    if (this.failing.has(name)) throw new GitHubApiError("HTTP 500", request, 500);
    const repo = this.repo(name);
    const number = Number(merge[1]);
    const pull = repo.pulls.find((p) => (p as FakePull).number === number) as FakePull | undefined;
    if (pull === undefined) throw new GitHubApiError("HTTP 404 (Not Found)", request, 404);
    const refusal = repo.mergeRefusals[number];
    if (refusal !== undefined) throw new GitHubApiError(`HTTP ${refusal.status} (${refusal.message})`, request, refusal.status);
    if (pull.state !== "open") throw new GitHubApiError("HTTP 405 (Pull Request is not mergeable)", request, 405);
    if (pull.draft === true) throw new GitHubApiError("HTTP 405 (Pull Request is still a draft)", request, 405);
    const wanted = typeof body === "object" && body !== null && "sha" in body ? body.sha : undefined;
    if (wanted !== undefined && wanted !== pull.head.sha) {
      throw new GitHubApiError("HTTP 409 (Head branch was modified. Review and try the merge again.)", request, 409);
    }
    pull.state = "closed";
    pull.merged = true;
    pull.merge_commit_sha = FAKE_MERGE_SHA;
    return schema.parse({ sha: FAKE_MERGE_SHA, merged: true, message: "Pull Request successfully merged" });
  }

  /**
   * The two GraphQL operations the tracker uses: reading a PR's review threads, and marking a draft ready. Mutations are
   * recorded in `writes` under `/graphql`; queries are recorded in `calls`.
   */
  async graphql<T>(query: string, variables: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> {
    const owner = String(variables.owner ?? "");
    const name = `${owner}/${String(variables.name ?? "")}`;
    if (/^\s*mutation/.test(query)) {
      this.writes.push({ path: "/graphql", body: { query, variables } });
      if (query.includes("resolveReviewThread")) {
        const failure = this.take("resolve", "resolve-silent");
        if (failure === "resolve") throw new GitHubApiError("HTTP 500", { method: "POST", path: "/graphql" }, 500);
        for (const repo of this.repos.values()) {
          for (const threads of Object.values(repo.threads)) {
            const thread = threads.find((t, index) => (t.id ?? `PRRT_fake${index}`) === variables.id);
            if (thread === undefined) continue;
            // `resolve-silent`: GitHub answers, but the thread is not resolved.
            if (failure !== "resolve-silent") thread.isResolved = true;
            return schema.parse({ resolveReviewThread: { thread: { isResolved: thread.isResolved } } });
          }
        }
        throw new GitHubApiError("HTTP 404", { method: "POST", path: "/graphql" }, 404);
      }
      if (!query.includes("markPullRequestReadyForReview")) throw new Error("fake GitHub: unexpected GraphQL mutation");
      for (const repo of this.repos.values()) {
        const pull = repo.pulls.find((p) => (p as FakePull).node_id === variables.id) as FakePull | undefined;
        if (pull !== undefined) {
          pull.draft = false;
          return schema.parse({ markPullRequestReadyForReview: { pullRequest: { isDraft: false } } });
        }
      }
      throw new GitHubApiError("HTTP 404", { method: "POST", path: "/graphql" }, 404);
    }
    this.calls.push(`graphql:${name}#${String(variables.number)}`);
    if (this.failing.has(name)) throw new GitHubApiError("HTTP 500", { method: "POST", path: "/graphql" }, 500);
    if (query.includes("lastEditedAt")) {
      return schema.parse({ repository: { issue: { lastEditedAt: this.repo(name).editedAts?.[Number(variables.number)] ?? null } } });
    }
    if (!query.includes("reviewThreads")) throw new Error("fake GitHub: unexpected GraphQL query");
    const all = this.repo(name).threads[Number(variables.number)] ?? [];
    const start = variables.after === null || variables.after === undefined ? 0 : Number(variables.after);
    const nodes = all.slice(start, start + 100).map((thread, offset) => ({
      id: thread.id ?? `PRRT_fake${start + offset}`,
      isResolved: thread.isResolved,
      comments: {
        nodes: [
          {
            databaseId: thread.commentId ?? 8000 + start + offset,
            ...(thread.body === undefined ? {} : { body: thread.body }),
            pullRequestReview: thread.reviewId === undefined ? null : { databaseId: thread.reviewId },
          },
        ],
      },
    }));
    const next = start + nodes.length;
    return schema.parse({
      repository: {
        pullRequest: {
          reviewThreads: { nodes, pageInfo: { hasNextPage: next < all.length, endCursor: next < all.length ? String(next) : null } },
        },
      },
    });
  }

  /** Removes and returns the first queued failure among `kinds`, if one is there. */
  private take(...kinds: FakeFailure[]): FakeFailure | undefined {
    const index = this.failOnce.findIndex((kind) => kinds.includes(kind));
    if (index === -1) return undefined;
    return this.failOnce.splice(index, 1)[0];
  }

  private body(repo: FakeRepo, rest: string, query: URLSearchParams): unknown {
    if (rest === "/issues/events") return [...repo.issueEvents].reverse();
    if (rest === "/issues") {
      // GitHub filters by label; an issue with none (a follow-up ticket, #85) isn't listed for one.
      const label = query.get("labels")?.toLowerCase();
      const state = query.get("state") ?? "open";
      const inState = repo.issues.filter((i) => state === "all" || ((i as { state?: string }).state ?? "open") === state);
      const wanted =
        label === undefined
          ? inState
          : inState.filter((i) => ((i as { labels?: { name: string }[] }).labels ?? []).some((l) => l.name.toLowerCase() === label));
      return page(wanted, query);
    }
    if (rest === "/issues/comments") {
      // GitHub's `since` is treated as inclusive here, so boundary dedupe is exercised.
      const since = Date.parse(query.get("since") ?? "1970-01-01T00:00:00Z");
      return repo.comments
        .filter((c) => Date.parse(c.updated_at) >= since)
        .sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at))
        .slice(0, Number(query.get("per_page") ?? 30));
    }
    if (rest === "/pulls") {
      const state = query.get("state") ?? "open";
      return repo.pulls.filter((pull) => state === "all" || (pull as { state?: string }).state === state);
    }
    const pull = /^\/pulls\/(\d+)$/.exec(rest);
    if (pull !== null) {
      const found = repo.pulls.find((p) => (p as { number: number }).number === Number(pull[1]));
      if (found === undefined) throw new GitHubApiError("HTTP 404", { method: "GET", path: rest }, 404);
      return found;
    }
    const files = /^\/pulls\/(\d+)\/files$/.exec(rest);
    if (files !== null) return page(repo.pullFiles?.[Number(files[1])] ?? [], query);
    const commitPulls = /^\/commits\/([0-9a-f]+)\/pulls$/.exec(rest);
    if (commitPulls !== null) {
      const found = repo.commitPulls?.[commitPulls[1] ?? ""];
      if (found === undefined) throw new GitHubApiError("HTTP 404", { method: "GET", path: rest }, 404);
      return found;
    }
    const branch = /^\/branches\/(.+)$/.exec(rest);
    if (branch !== null) {
      const name = decodeURIComponent(branch[1] ?? "");
      const tip = repo.branches[name];
      if (tip === undefined) throw new GitHubApiError("HTTP 404", { method: "GET", path: rest }, 404);
      return { name, commit: { sha: tip } };
    }
    const reviews = /^\/pulls\/(\d+)\/reviews$/.exec(rest);
    if (reviews !== null) return page(repo.reviews[Number(reviews[1])] ?? [], query);
    // One issue's own events, oldest first, as GitHub lists them (the repo-wide list above is newest first).
    const ofIssue = /^\/issues\/(\d+)\/events$/.exec(rest);
    if (ofIssue !== null) {
      const mine = repo.issueEvents.filter((e) => (e as { issue?: { number?: number } }).issue?.number === Number(ofIssue[1]));
      return page(mine, query);
    }
    const issue = /^\/issues\/(\d+)$/.exec(rest);
    if (issue !== null) {
      const found = repo.issues.find((i) => (i as { number: number }).number === Number(issue[1]));
      if (found === undefined) throw new GitHubApiError("HTTP 404", { method: "GET", path: rest }, 404);
      return found;
    }
    const reactions = /^\/issues\/comments\/(\d+)\/reactions$/.exec(rest);
    if (reactions !== null) {
      const commentId = Number(reactions[1]);
      if (!repo.comments.some((c) => c.id === commentId)) throw new GitHubApiError("HTTP 404", { method: "GET", path: rest }, 404);
      const content = query.get("content");
      const all = (repo.reactions[commentId] ?? []).filter((r) => content === null || (r as { content?: string }).content === content);
      return page(all, query);
    }
    const issueComments = /^\/issues\/(\d+)\/comments$/.exec(rest);
    if (issueComments !== null) {
      const mine = repo.comments
        .filter((c) => String(c.issue_url).endsWith(`/issues/${issueComments[1]}`))
        .sort((a, b) => Number(a.id) - Number(b.id));
      return page(mine, query);
    }
    const status = /^\/commits\/([0-9a-f]+)\/status$/.exec(rest);
    if (status !== null) return repo.statuses[status[1] ?? ""] ?? { state: "pending", total_count: 0, statuses: [] };
    const suites = /^\/commits\/([0-9a-f]+)\/check-suites$/.exec(rest);
    if (suites !== null) {
      const list = repo.checkSuites[suites[1] ?? ""] ?? [];
      return { total_count: list.length, check_suites: list };
    }
    throw new Error(`fake GitHub: unexpected path ${rest}`);
  }
}

interface FakePull {
  number: number;
  state: string;
  draft?: boolean;
  node_id?: string;
  merged?: boolean;
  merge_commit_sha?: string | null;
  head: { sha: string };
}

function page(items: unknown[], query: URLSearchParams): unknown[] {
  const size = Number(query.get("per_page") ?? 30);
  const index = Number(query.get("page") ?? 1) - 1;
  return items.slice(index * size, (index + 1) * size);
}

// ---- Builders for GitHub-shaped payloads ----

export const SHA_A = "a".repeat(40);
export const SHA_B = "b".repeat(40);
/** The tip of the fake's `main`. */
export const BASE_SHA = "9".repeat(40);

export function ghUser(id: number): { id: number; login: string } {
  return { id, login: `user${id}` };
}

export function labeledEvent(id: number, issue: number, label: string, actorId: number, createdAt: string): unknown {
  return { id, event: "labeled", actor: ghUser(actorId), created_at: createdAt, label: { name: label }, issue: { number: issue } };
}

export function ghIssue(number: number, body: string, authorId = 1): unknown {
  return { number, title: `Issue ${number}`, body, state: "open", user: ghUser(authorId), labels: [{ name: "agent:build" }] };
}

export function ghComment(
  id: number,
  repo: string,
  issue: number,
  authorId: number,
  body: string,
  updatedAt: string,
): FakeRepo["comments"][number] {
  return {
    id,
    issue_url: `https://api.github.com/repos/${repo}/issues/${issue}`,
    body,
    user: ghUser(authorId),
    created_at: updatedAt,
    updated_at: updatedAt,
  };
}

/** A reaction on a comment. `content` is GitHub's name for it: `+1` is 👍, `heart` is ❤️. */
export function ghReaction(id: number, userId: number, content: string, createdAt: string): unknown {
  return { id, user: ghUser(userId), content, created_at: createdAt };
}

export function ghPull(number: number, repo: string, ref: string, sha: string, authorId = 1, draft = false): unknown {
  return {
    number,
    node_id: `PR_node${number}`,
    state: "open",
    draft,
    merged: false,
    merge_commit_sha: null,
    user: ghUser(authorId),
    head: { ref, sha, repo: { full_name: repo } },
    // `GET /pulls/{n}` says whether it merges cleanly (#66). A test sets `mergeable` to `false` or `null` on the object.
    mergeable: true,
    base: { ref: "main", sha: BASE_SHA },
  };
}

export function ghSuite(id: number, appId: number, status: string, conclusion: string | null, updatedAt: string): unknown {
  return { id, status, conclusion, updated_at: updatedAt, app: { id: appId, slug: `app${appId}` } };
}
