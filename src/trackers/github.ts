import { z } from "zod";
import { isDigestBody } from "../digest-marker.js";
import { bodyHash, type LauncherEvent } from "../events.js";
import type { GitHubClient } from "../github/client.js";
import { GitHubApiError, GitHubGraphQLError, RateLimitedError, stripControl } from "../github/errors.js";
import { followUpMarker, isFindingsList, movedMarker } from "../follow-up.js";
import { isOutOfScope, lastMarker } from "../markers.js";
import type { ChecksState, CommentState, OpenThread, PrState, ReactionState, ReviewState, TicketState } from "../state.js";
import type { DigestIssue, LabelledBy, MergeOptions, MergeResult, Tracker } from "../tracker.js";

/** GitHub's REST pages hold at most 100. A ticket with more pages than this fails closed rather than reading half. */
const PER_PAGE = 100;
const MAX_PAGES = 30;
/** Review threads are read 100 at a time; a PR with more than this many pages counts as unreadable (never as none). */
const MAX_THREAD_PAGES = 10;
/** GitHub's answers that mean "this merge won't happen as asked": no permission, not mergeable, head moved, invalid. */
const REFUSED = new Set([403, 405, 409, 422]);
/**
 * The one refusal that passes by itself (#114): another PR merged a moment ago. GitHub's docs don't list the message; it is
 * reported with status 405 in GitHub community discussion 24462. Only the status and this phrase together count.
 */
const BASE_MODIFIED = /base\s+branch\s+was\s+modified/i;
const MAX_REASON_LENGTH = 200;

const id = z.number().int().positive();
const user = z.object({ id }).nullable();
const sha = z.string().regex(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/);

const issueSchema = z.object({
  number: id,
  body: z.string().nullable().optional(),
  state: z.enum(["open", "closed"]),
  labels: z.array(z.union([z.string(), z.object({ name: z.string() })])),
});
const commentSchema = z.object({
  id,
  body: z.string().nullable(),
  user,
  // Only the sweep reads it (#65). A value that isn't a time is left out, never trusted.
  created_at: z.string().optional(),
  // The rollup GitHub puts on a comment. Only its `+1` count is used, to skip a request for a plan nobody 👍'd.
  reactions: z.object({ "+1": z.number().int().nonnegative().optional() }).optional(),
});
const reactionSchema = z.object({ id, user, content: z.string() });
const listedIssueSchema = z.object({ number: id, pull_request: z.unknown().optional() });
const issueEventSchema = z.object({
  id,
  event: z.string(),
  actor: user.optional(),
  created_at: z.string(),
  label: z.object({ name: z.string() }).nullable().optional(),
});
const pullSchema = z.object({
  number: id,
  node_id: z.string().optional(),
  state: z.enum(["open", "closed"]),
  draft: z.boolean().optional(),
  merged: z.boolean().optional(),
  merge_commit_sha: sha.nullable().optional(),
  head: z.object({ ref: z.string(), sha, repo: z.object({ full_name: z.string() }).nullable() }),
  // Only `GET /pulls/{n}` has `mergeable`, and it is `null` while GitHub works it out (#66). The list leaves it out.
  mergeable: z.boolean().nullable().optional(),
  base: z.object({ ref: z.string() }).optional(),
});
const branchSchema = z.object({ commit: z.object({ sha }) });
const reviewSchema = z.object({ id, user, commit_id: z.string().nullable(), body: z.string().nullable() });
const suitesSchema = z.object({
  total_count: z.number().int().nonnegative(),
  check_suites: z.array(
    z.object({
      status: z.string(),
      conclusion: z.string().nullable(),
      latest_check_runs_count: z.number().int().nonnegative().optional(),
    }),
  ),
});
const statusSchema = z.object({
  state: z.string(),
  total_count: z.number().int().nonnegative().optional(),
});
const createdSchema = z.object({ id });
const mergedSchema = z.object({ sha, merged: z.boolean() });
const threadsSchema = z.object({
  repository: z
    .object({
      pullRequest: z
        .object({
          reviewThreads: z.object({
            nodes: z.array(
              z
                .object({
                  id: z.string(),
                  isResolved: z.boolean(),
                  comments: z.object({
                    nodes: z.array(
                      z
                        .object({
                          databaseId: z.number().int().positive().nullable(),
                          // Read only for the scope marker (#176). Missing is "in scope", so the fix runs.
                          body: z.string().nullable().optional(),
                          pullRequestReview: z.object({ databaseId: z.number().int().positive().nullable() }).nullable(),
                        })
                        .nullable(),
                    ),
                  }),
                })
                .nullable(),
            ),
            pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
          }),
        })
        .nullable(),
    })
    .nullable(),
});
const readySchema = z.object({ markPullRequestReadyForReview: z.unknown() });
const resolvedSchema = z.object({ resolveReviewThread: z.object({ thread: z.object({ isResolved: z.boolean() }).nullable() }).nullable() });
const createdIssueSchema = z.object({ number: id });
const userSelfSchema = z.object({ id });
const listedWithBodySchema = z.object({
  number: id,
  body: z.string().nullable().optional(),
  user,
  pull_request: z.unknown().optional(),
});

/** How many pages of the repo's newest issues `findOpenedIssue` reads: the ticket it looks for was made a moment ago. */
const FIND_PAGES = 3;
const summarySchema = z.object({ title: z.string(), state: z.enum(["open", "closed"]) });
const commitPullSchema = pullSchema.extend({ body: z.string().nullable().optional() });

/** GitHub lists at most this many of a PR's files (#177), so a list this long may be cut off. */
const MAX_PR_FILES = 3000;
const fileSchema = z.object({ filename: z.string(), previous_filename: z.string().optional() });
const pullFilesSchema = z.object({ changed_files: z.number().int().nonnegative(), head: z.object({ sha }) });
const EDITED_QUERY = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){lastEditedAt}}}";
const editedSchema = z.object({ repository: z.object({ issue: z.object({ lastEditedAt: z.string().nullable() }) }) });

const THREADS_QUERY =
  "query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$after){nodes{id isResolved comments(first:1){nodes{databaseId body pullRequestReview{databaseId}}}}pageInfo{hasNextPage endCursor}}}}}";
const RESOLVE_MUTATION = "mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}";
const READY_MUTATION =
  "mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{isDraft}}}";

type Pull = z.output<typeof pullSchema>;

/** The issue a pipeline PR belongs to, from its head branch, or undefined when the branch isn't a pipeline one. */
function issueOfBranch(ref: string): number | undefined {
  const match = /^krispy\/([1-9]\d{0,9})-[A-Za-z0-9._-]+$/.exec(ref);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

/** A pipeline PR from this repo. A fork can name a branch `krispy/…` too, so the head repo must be this one. */
function isPipelinePull(pull: Pull, repo: string): boolean {
  return pull.head.repo?.full_name.toLowerCase() === repo && issueOfBranch(pull.head.ref) !== undefined;
}

const OK_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

/**
 * `green` only when every completed suite and the combined status passed. Anything still running is `pending`, any
 * failure is `failing`, and no information at all is `unknown`, which never counts as green.
 */
export function combineChecks(
  suites: z.output<typeof suitesSchema>,
  status: z.output<typeof statusSchema>,
): ChecksState {
  // A suite with no check runs (an App that never ran anything) stays "queued" forever, so it says nothing.
  const real = suites.check_suites.filter((suite) => suite.latest_check_runs_count !== 0);
  // A first page that doesn't hold every suite can't be judged.
  if (suites.total_count > suites.check_suites.length) return "unknown";
  const hasStatus = (status.total_count ?? 1) > 0;
  const states: ChecksState[] = real.map((suite) => {
    if (suite.status !== "completed") return "pending";
    return suite.conclusion !== null && OK_CONCLUSIONS.has(suite.conclusion) ? "green" : "failing";
  });
  if (hasStatus) {
    states.push(status.state === "success" ? "green" : status.state === "pending" ? "pending" : "failing");
  }
  if (states.length === 0) return "unknown";
  if (states.includes("failing")) return "failing";
  if (states.includes("pending")) return "pending";
  return "green";
}

/** A branch name that is safe to put in a request path: no empty, `.` or `..` segment, and only ordinary characters. */
function branchPath(ref: string): string | undefined {
  const segments = ref.split("/");
  if (!/^[A-Za-z0-9._/-]+$/.test(ref) || segments.some((part) => part === "" || part === "." || part === "..")) return undefined;
  return segments.map(encodeURIComponent).join("/");
}

/** An ISO time GitHub gave, or `undefined` when it isn't one. */
function timeOf(value: string | undefined): string | undefined {
  return value !== undefined && Number.isFinite(Date.parse(value)) ? value : undefined;
}

/** GitHub's refusal message, as plain one-line text for a comment. Never the raw body. */
function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : "unknown error";
  return stripControl(text).replace(/\s+/g, " ").trim().slice(0, MAX_REASON_LENGTH);
}

/**
 * A `Tracker` on the GitHub REST client. Reads are GETs, plus GraphQL queries for review threads and an issue's last edit. Its writes are a
 * comment, a label, and the launcher's merge step (ADR 0010): marking the PR ready and merging it, pinned to a SHA. It
 * never closes an issue.
 */
export class GitHubTracker implements Tracker {
  readonly #client: GitHubClient;

  constructor(client: GitHubClient) {
    this.#client = client;
  }

  async ticketFor(repo: string, event: LauncherEvent): Promise<number | undefined> {
    switch (event.type) {
      case "labelled":
      case "issue-edited":
      case "reaction":
        return event.issue;
      case "comment": {
        // A comment on a PR's conversation carries the PR's own number (#63). On an open pipeline PR of this repo it
        // belongs to the issue the head branch names; on anything else the number is the ticket, as it always was.
        const pull = (await this.#pulls(repo)).find((candidate) => candidate.number === event.issue && isPipelinePull(candidate, repo));
        return pull === undefined ? event.issue : issueOfBranch(pull.head.ref);
      }
      case "pr-head-changed": {
        const { data } = await this.#client.get(`/repos/${repo}/pulls/${event.pr}`, pullSchema);
        return isPipelinePull(data, repo) ? issueOfBranch(data.head.ref) : undefined;
      }
      case "checks-completed": {
        const pulls = await this.#pulls(repo);
        const match = pulls.find((pull) => pull.head.sha === event.sha && isPipelinePull(pull, repo));
        return match === undefined ? undefined : issueOfBranch(match.head.ref);
      }
    }
  }

  async read(repo: string, issue: number): Promise<TicketState> {
    const { data } = await this.#client.get(`/repos/${repo}/issues/${issue}`, issueSchema);
    const comments = await this.#all(`/repos/${repo}/issues/${issue}/comments`, commentSchema);
    const pull = await this.#pullFor(repo, issue);
    const state: TicketState = {
      issue: data.number,
      open: data.state === "open",
      bodyHash: bodyHash(data.body),
      body: data.body ?? "",
      labels: data.labels.map((label) => (typeof label === "string" ? label : label.name)),
      // Oldest first, which is how GitHub lists them. A deleted user can leave `user: null`: no ID, so no authority.
      comments: await Promise.all(
        comments.flatMap((comment) => (comment.user === null ? [] : [this.#commentState(repo, comment, comment.user.id)])),
      ),
    };
    if (pull !== undefined) state.pr = await this.#prState(repo, pull);
    return state;
  }

  /**
   * A comment as `decide()` sees it. A comment holding a plan marker that has a 👍 also gets those reactions (a plan is
   * what a 👍 approves, #50), so every other comment costs no extra request. A reaction whose user is gone has no ID and
   * so no authority: it is left out.
   */
  async #commentState(repo: string, comment: z.output<typeof commentSchema>, authorId: number): Promise<CommentState> {
    const body = comment.body ?? "";
    const createdAt = timeOf(comment.created_at);
    const state: CommentState = { id: comment.id, authorId, body, ...(createdAt === undefined ? {} : { createdAt }) };
    if ((comment.reactions?.["+1"] ?? 0) === 0 || lastMarker(body, "plan") === undefined) return state;
    const reactions = await this.#all(`/repos/${repo}/issues/comments/${comment.id}/reactions?content=%2B1`, reactionSchema);
    state.reactions = reactions.flatMap((reaction): ReactionState[] =>
      reaction.user === null ? [] : [{ id: reaction.id, userId: reaction.user.id, content: reaction.content }],
    );
    return state;
  }

  async openTickets(repo: string, label: string): Promise<number[]> {
    const labelled = await this.#all(`/repos/${repo}/issues?state=open&labels=${encodeURIComponent(label)}`, listedIssueSchema);
    const found = new Set<number>(labelled.filter((issue) => issue.pull_request === undefined).map((issue) => issue.number));
    for (const pull of await this.#pulls(repo)) {
      const issue = isPipelinePull(pull, repo) ? issueOfBranch(pull.head.ref) : undefined;
      if (issue !== undefined) found.add(issue);
    }
    return [...found].sort((a, b) => a - b);
  }

  async labelledBy(repo: string, issue: number, label: string): Promise<LabelledBy | undefined> {
    const events = await this.#all(`/repos/${repo}/issues/${issue}/events`, issueEventSchema);
    const wanted = label.toLowerCase();
    // The newest entry decides. If its actor can't be read, an older one is not a substitute (ADR 0003).
    let latest: z.output<typeof issueEventSchema> | undefined;
    for (const entry of events) {
      if (entry.event !== "labeled" || entry.label?.name.toLowerCase() !== wanted) continue;
      if (latest === undefined || entry.id > latest.id) latest = entry;
    }
    const name = latest?.label?.name;
    const at = timeOf(latest?.created_at);
    if (latest === undefined || name === undefined || at === undefined || latest.actor == null) return undefined;
    return { name, actorId: latest.actor.id, at: latest.created_at };
  }

  async bodyEditedAt(repo: string, issue: number): Promise<string | null> {
    const [owner = "", name = ""] = repo.split("/");
    const { repository } = await this.#client.graphql(EDITED_QUERY, { owner, name, number: issue }, editedSchema);
    const at = repository.issue.lastEditedAt;
    if (at !== null && timeOf(at) === undefined) throw new Error("GitHub gave an edit time that isn't a time");
    return at;
  }

  async changedFiles(repo: string, pr: number, headSha: string): Promise<string[] | undefined> {
    const files: z.output<typeof fileSchema>[] = [];
    for (let page = 1; files.length < MAX_PR_FILES; page++) {
      const { data } = await this.#client.get(`/repos/${repo}/pulls/${pr}/files?per_page=${PER_PAGE}&page=${page}`, z.array(fileSchema));
      files.push(...data);
      if (data.length < PER_PAGE) break;
    }
    // Read after the list: the files are of whatever the head was while the pages were read.
    const { data: pull } = await this.#client.get(`/repos/${repo}/pulls/${pr}`, pullFilesSchema);
    if (pull.head.sha !== headSha || pull.changed_files !== files.length || files.length >= MAX_PR_FILES) return undefined;
    return files.flatMap((file) => (file.previous_filename === undefined ? [file.filename] : [file.filename, file.previous_filename]));
  }

  async issueOpen(repo: string, issue: number): Promise<boolean> {
    const { data } = await this.#client.get(`/repos/${repo}/issues/${issue}`, issueSchema);
    return data.state === "open";
  }

  async comment(repo: string, number: number, body: string): Promise<number> {
    const created = await this.#client.post(`/repos/${repo}/issues/${number}/comments`, { body }, createdSchema);
    return created.id;
  }

  async addLabel(repo: string, number: number, label: string): Promise<void> {
    await this.#client.post(`/repos/${repo}/issues/${number}/labels`, { labels: [label] }, z.unknown());
  }

  /** An issue with no labels (#85): the REST call is given only a title and a body, so nothing can start on it by itself. */
  async openIssue(repo: string, title: string, body: string): Promise<number> {
    const created = await this.#client.post(`/repos/${repo}/issues`, { title, body }, createdIssueSchema);
    return created.number;
  }

  async findOpenedIssue(repo: string, pr: number): Promise<number | undefined> {
    const { data: self } = await this.#client.get("/user", userSelfSchema);
    const marker = followUpMarker(pr);
    const found: number[] = [];
    for (let page = 1; page <= FIND_PAGES; page++) {
      const { data } = await this.#client.get(
        `/repos/${repo}/issues?state=all&sort=created&direction=desc&per_page=${PER_PAGE}&page=${page}`,
        z.array(listedWithBodySchema),
      );
      for (const issue of data) {
        // Numeric author ID and the marker as a whole line: anyone else can write the marker, but not as this user.
        if (issue.pull_request !== undefined || issue.user?.id !== self.id) continue;
        if ((issue.body ?? "").split(/\r?\n/).some((line) => line.trim() === marker)) found.push(issue.number);
      }
      if (data.length < PER_PAGE) break;
    }
    return found.length === 0 ? undefined : Math.min(...found);
  }

  async findFindingsList(repo: string): Promise<number | undefined> {
    const { data: self } = await this.#client.get("/user", userSelfSchema);
    // Oldest first, so the first match is the lowest number. Only open ones: a closed list is finished with.
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { data } = await this.#client.get(
        `/repos/${repo}/issues?state=open&sort=created&direction=asc&per_page=${PER_PAGE}&page=${page}`,
        z.array(listedWithBodySchema),
      );
      for (const issue of data) {
        // The numeric author ID as well as the marker: anyone can write the marker (ADR 0003).
        if (issue.pull_request !== undefined || issue.user?.id !== self.id) continue;
        if (isFindingsList(issue.body)) return issue.number;
      }
      if (data.length < PER_PAGE) return undefined;
    }
    throw new Error(`more than ${MAX_PAGES * PER_PAGE} open issues and no findings list among them; refusing to say there is none`);
  }

  async findMovedComment(repo: string, issue: number, pr: number): Promise<number | undefined> {
    const { data: self } = await this.#client.get("/user", userSelfSchema);
    const marker = movedMarker(pr);
    const comments = await this.#all(`/repos/${repo}/issues/${issue}/comments`, commentSchema);
    return comments.find((comment) => comment.user?.id === self.id && (comment.body ?? "").split(/\r?\n/).some((line) => line.trim() === marker))?.id;
  }

  async findDigest(repo: string): Promise<DigestIssue | undefined> {
    const { data: self } = await this.#client.get("/user", userSelfSchema);
    // Most recently updated first: the launcher edits the digest often, so it is near the front however old it is.
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { data } = await this.#client.get(
        `/repos/${repo}/issues?state=all&sort=updated&direction=desc&per_page=${PER_PAGE}&page=${page}`,
        z.array(listedWithBodySchema),
      );
      for (const issue of data) {
        // The numeric author ID as well as the marker: anyone can write the marker (ADR 0003).
        if (issue.pull_request !== undefined || issue.user?.id !== self.id) continue;
        if (isDigestBody(issue.body)) return { issue: issue.number, body: issue.body ?? "" };
      }
      if (data.length < PER_PAGE) return undefined;
    }
    throw new Error(`more than ${MAX_PAGES * PER_PAGE} issues and no digest among them; refusing to say there is none`);
  }

  async editIssueBody(repo: string, issue: number, body: string): Promise<void> {
    // The body only: never the state, the labels or the title.
    await this.#client.patch(`/repos/${repo}/issues/${issue}`, { body }, z.unknown());
  }

  async issueSummary(repo: string, issue: number): Promise<{ title: string; open: boolean }> {
    const { data } = await this.#client.get(`/repos/${repo}/issues/${issue}`, summarySchema);
    return { title: data.title, open: data.state === "open" };
  }

  async mergedPull(repo: string, issue: number, commitSha: string): Promise<{ number: number; body: string } | undefined> {
    const { data } = await this.#client.get(`/repos/${repo}/commits/${commitSha}/pulls`, z.array(commitPullSchema));
    const pull = data.find((candidate) => isPipelinePull(candidate, repo) && issueOfBranch(candidate.head.ref) === issue);
    return pull === undefined ? undefined : { number: pull.number, body: pull.body ?? "" };
  }

  async replyToThread(repo: string, pr: number, commentId: number, body: string): Promise<void> {
    await this.#client.post(`/repos/${repo}/pulls/${pr}/comments/${commentId}/replies`, { body }, createdSchema);
  }

  async resolveThread(repo: string, threadId: string): Promise<void> {
    const answer = await this.#client.graphql(RESOLVE_MUTATION, { id: threadId }, resolvedSchema);
    if (answer.resolveReviewThread?.thread?.isResolved !== true) throw new Error("GitHub didn't say the thread is resolved");
  }

  /**
   * Marks the PR ready if it is a draft (GitHub won't merge a draft), then merges it with `sha` pinned, so GitHub
   * refuses if the head moved. Never resends. A refusal comes back as `merged: false` (with `retryable` for the one that passes by itself, #114); an answer that got lost (a
   * timeout, a 5xx) is settled by reading the PR again, never by sending the merge again.
   */
  async merge(repo: string, pr: number, options: MergeOptions): Promise<MergeResult> {
    let pull: Pull;
    try {
      ({ data: pull } = await this.#client.get(`/repos/${repo}/pulls/${pr}`, pullSchema));
    } catch (error) {
      return { merged: false, reason: `couldn't read the PR before merging (${reasonOf(error)})` };
    }
    if (pull.state !== "open") return { merged: false, reason: "the PR isn't open" };
    if (pull.head.sha !== options.sha) return { merged: false, reason: "the PR's head moved after the approval" };
    if (pull.draft === true) {
      if (pull.node_id === undefined) return { merged: false, reason: "the PR is a draft and GitHub gave no ID to mark it ready" };
      try {
        await this.#client.graphql(READY_MUTATION, { id: pull.node_id }, readySchema);
      } catch (error) {
        return { merged: false, reason: `couldn't mark the draft ready (${reasonOf(error)})` };
      }
    }
    try {
      const merged = await this.#client.put(
        `/repos/${repo}/pulls/${pr}/merge`,
        { sha: options.sha, merge_method: options.method },
        mergedSchema,
      );
      if (merged.merged) return { merged: true, commitSha: merged.sha };
      return { merged: false, reason: "GitHub answered without merging" };
    } catch (error) {
      if (error instanceof GitHubApiError && error.status !== undefined && REFUSED.has(error.status)) {
        const reason = reasonOf(error);
        return error.status === 405 && BASE_MODIFIED.test(error.message) ? { merged: false, reason, retryable: true } : { merged: false, reason };
      }
      return this.#confirm(repo, pr, error);
    }
  }

  /** After an unclear answer to a merge: merged only if GitHub now says so. Anything else is a refusal. */
  async #confirm(repo: string, pr: number, cause: unknown): Promise<MergeResult> {
    try {
      const { data } = await this.#client.get(`/repos/${repo}/pulls/${pr}`, pullSchema);
      if (data.merged === true && typeof data.merge_commit_sha === "string") return { merged: true, commitSha: data.merge_commit_sha };
    } catch {
      // Falls through: still unclear, so not merged.
    }
    return { merged: false, reason: `couldn't confirm the merge (${reasonOf(cause)})` };
  }

  async #prState(repo: string, pull: Pull): Promise<PrState> {
    const reviews = await this.#all(`/repos/${repo}/pulls/${pull.number}/reviews`, reviewSchema);
    // The PR's conversation: where a `/retry` or `/answer` typed on the PR is read from (#63). A PR's conversation
    // comments are issue comments under the PR's own number. A deleted user leaves no ID, so no authority.
    const conversation = await this.#all(`/repos/${repo}/issues/${pull.number}/comments`, commentSchema);
    const { conflict, baseSha } = await this.#conflict(repo, pull);
    const threads = await this.#threads(repo, pull.number);
    return {
      number: pull.number,
      open: pull.state === "open",
      headSha: pull.head.sha,
      headRef: pull.head.ref,
      conflict,
      ...(baseSha === undefined ? {} : { baseSha }),
      checks: await this.#checks(repo, pull.head.sha),
      unresolvedThreads: threads?.length,
      ...(threads === undefined ? {} : { openThreads: threads }),
      comments: conversation.flatMap((comment): CommentState[] => {
        if (comment.user === null) return [];
        const createdAt = timeOf(comment.created_at);
        return [{ id: comment.id, authorId: comment.user.id, body: comment.body ?? "", ...(createdAt === undefined ? {} : { createdAt }) }];
      }),
      reviews: reviews.flatMap((review): ReviewState[] =>
        review.user === null || review.commit_id === null
          ? []
          : [{ id: review.id, authorId: review.user.id, commitId: review.commit_id, body: review.body ?? "" }],
      ),
    };
  }

  /**
   * Whether the PR's head conflicts with its base (#66), from the single-PR endpoint: the list the tracker reads the PRs
   * from has no `mergeable`. `true` is `none`, `false` is `conflicting`, and anything else is `unknown`: `null` (GitHub is
   * still working it out), a missing field, an answer for another head than the one listed, a failed read. Never
   * `none` by default. A conflict also reads the base branch's tip, the other half of the pair a `sync` is tried for, and
   * without it the conflict is `unknown`. Only a rate limit is thrown, so the sweep can pause for it.
   */
  async #conflict(repo: string, pull: Pull): Promise<Pick<PrState, "conflict" | "baseSha">> {
    const unknown = { conflict: "unknown" } as const;
    let single: Pull;
    try {
      ({ data: single } = await this.#client.get(`/repos/${repo}/pulls/${pull.number}`, pullSchema));
    } catch (error) {
      if (error instanceof RateLimitedError || !(error instanceof GitHubApiError)) throw error;
      return unknown;
    }
    // An answer for a head that has moved since the list was read says nothing about the one in `state`.
    if (single.head.sha !== pull.head.sha) return unknown;
    if (single.mergeable === true) return { conflict: "none" };
    if (single.mergeable !== false) return unknown;
    const path = single.base === undefined ? undefined : branchPath(single.base.ref);
    if (path === undefined) return unknown;
    try {
      const { data } = await this.#client.get(`/repos/${repo}/branches/${path}`, branchSchema);
      return { conflict: "conflicting", baseSha: data.commit.sha };
    } catch (error) {
      if (error instanceof RateLimitedError || !(error instanceof GitHubApiError)) throw error;
      return unknown;
    }
  }

  /**
   * The unresolved review threads, with the review each belongs to (#85), or `undefined` when GitHub answered with GraphQL
   * errors or there are more than `MAX_THREAD_PAGES` pages. A transport failure throws, so the event is delivered again
   * instead. A thread whose first comment can't be read gets no review ID, so it is a person's to every later check.
   */
  async #threads(repo: string, number: number): Promise<OpenThread[] | undefined> {
    const [owner = "", name = ""] = repo.split("/");
    let after: string | null = null;
    const open: OpenThread[] = [];
    for (let page = 0; page < MAX_THREAD_PAGES; page++) {
      let data: z.output<typeof threadsSchema>;
      try {
        data = await this.#client.graphql(THREADS_QUERY, { owner, name, number, after }, threadsSchema);
      } catch (error) {
        if (error instanceof GitHubGraphQLError) return undefined;
        throw error;
      }
      const threads = data.repository?.pullRequest?.reviewThreads;
      if (threads === undefined) return undefined;
      for (const node of threads.nodes) {
        if (node === null) return undefined;
        if (node.isResolved) continue;
        const first = node.comments.nodes[0];
        const commentId = first?.databaseId ?? undefined;
        const reviewId = first?.pullRequestReview?.databaseId ?? undefined;
        open.push({
          id: node.id,
          ...(commentId === undefined ? {} : { commentId, url: `https://github.com/${repo}/pull/${number}#discussion_r${commentId}` }),
          ...(reviewId === undefined ? {} : { reviewId }),
          ...(isOutOfScope(first?.body ?? "") ? { outOfScope: true as const } : {}),
        });
      }
      if (!threads.pageInfo.hasNextPage) return open;
      if (threads.pageInfo.endCursor === null) return undefined;
      after = threads.pageInfo.endCursor;
    }
    return undefined;
  }

  async #checks(repo: string, headSha: string): Promise<ChecksState> {
    const suites = await this.#client.get(`/repos/${repo}/commits/${headSha}/check-suites?per_page=${PER_PAGE}`, suitesSchema);
    const status = await this.#client.get(`/repos/${repo}/commits/${headSha}/status`, statusSchema);
    return combineChecks(suites.data, status.data);
  }

  /**
   * The ticket's open pipeline PR. Only open PRs are listed: a closed PR never changes a decision (every step that
   * needs a PR ignores one that isn't open), and listing closed ones would cost a request per page of the repo's whole
   * history on every event.
   */
  async #pullFor(repo: string, issue: number): Promise<Pull | undefined> {
    const pulls = await this.#pulls(repo);
    return pulls.find((pull) => isPipelinePull(pull, repo) && issueOfBranch(pull.head.ref) === issue);
  }

  #pulls(repo: string): Promise<Pull[]> {
    return this.#all(`/repos/${repo}/pulls?state=open&sort=updated&direction=desc`, pullSchema);
  }

  async #all<T>(path: string, schema: z.ZodType<T>): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const joiner = path.includes("?") ? "&" : "?";
      const { data } = await this.#client.get(`${path}${joiner}per_page=${PER_PAGE}&page=${page}`, z.array(schema));
      out.push(...data);
      if (data.length < PER_PAGE) return out;
    }
    throw new Error(`${path} has more than ${MAX_PAGES * PER_PAGE} entries; refusing to read part of it`);
  }
}
