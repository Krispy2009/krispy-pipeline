import { z } from "zod";
import type { LauncherEvent } from "../events.js";
import type { GitHubClient } from "../github/client.js";
import type { ChecksState, CommentState, PrState, ReviewState, TicketState } from "../state.js";
import type { Tracker } from "../tracker.js";

/** GitHub's REST pages hold at most 100. A ticket with more pages than this fails closed rather than reading half. */
const PER_PAGE = 100;
const MAX_PAGES = 30;

const id = z.number().int().positive();
const user = z.object({ id }).nullable();
const sha = z.string().regex(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/);

const issueSchema = z.object({
  number: id,
  state: z.enum(["open", "closed"]),
  labels: z.array(z.union([z.string(), z.object({ name: z.string() })])),
});
const commentSchema = z.object({ id, body: z.string().nullable(), user });
const pullSchema = z.object({
  number: id,
  state: z.enum(["open", "closed"]),
  head: z.object({ ref: z.string(), sha, repo: z.object({ full_name: z.string() }).nullable() }),
});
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

/**
 * A `Tracker` on the GitHub REST client. Reads are GETs; its only writes are POSTing a comment and a label. It never
 * merges, closes or marks a PR ready.
 */
export class GitHubTracker implements Tracker {
  readonly #client: GitHubClient;

  constructor(client: GitHubClient) {
    this.#client = client;
  }

  async ticketFor(repo: string, event: LauncherEvent): Promise<number | undefined> {
    switch (event.type) {
      case "labelled":
      case "comment":
      case "issue-edited":
        return event.issue;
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
      labels: data.labels.map((label) => (typeof label === "string" ? label : label.name)),
      // Oldest first, which is how GitHub lists them. A deleted user can leave `user: null`: no ID, so no authority.
      comments: comments.flatMap((comment): CommentState[] =>
        comment.user === null ? [] : [{ id: comment.id, authorId: comment.user.id, body: comment.body ?? "" }],
      ),
    };
    if (pull !== undefined) state.pr = await this.#prState(repo, pull);
    return state;
  }

  async comment(repo: string, number: number, body: string): Promise<number> {
    const created = await this.#client.post(`/repos/${repo}/issues/${number}/comments`, { body }, createdSchema);
    return created.id;
  }

  async addLabel(repo: string, number: number, label: string): Promise<void> {
    await this.#client.post(`/repos/${repo}/issues/${number}/labels`, { labels: [label] }, z.unknown());
  }

  async #prState(repo: string, pull: Pull): Promise<PrState> {
    const reviews = await this.#all(`/repos/${repo}/pulls/${pull.number}/reviews`, reviewSchema);
    return {
      number: pull.number,
      open: pull.state === "open",
      headSha: pull.head.sha,
      headRef: pull.head.ref,
      checks: await this.#checks(repo, pull.head.sha),
      reviews: reviews.flatMap((review): ReviewState[] =>
        review.user === null || review.commit_id === null
          ? []
          : [{ id: review.id, authorId: review.user.id, commitId: review.commit_id, body: review.body ?? "" }],
      ),
    };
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
