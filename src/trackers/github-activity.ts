import { z } from "zod";
import type { Activity, Merge, RepoActivity } from "../activity.js";
import type { GitHubClient } from "../github/client.js";

/**
 * A repo's merged pull requests and completed issues, from GitHub's GraphQL API (#184). Queries only, so it takes a
 * client with no REST write method. It asks for times, commit IDs and close reasons, never a title, body or login.
 */

/** 100,000 results of one kind. Past it the list can't be trusted to be whole, so it is an error. */
export const MAX_PAGES = 1000;

export const DEFAULT_BRANCH_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { defaultBranchRef { name } }
}`;

// Ordered by creation, oldest first, so a new result during the read lands after the last page and can't shift one.
export const MERGED_QUERY = `query($owner: String!, $name: String!, $base: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    list: pullRequests(states: MERGED, baseRefName: $base, first: 100, after: $after, orderBy: {field: CREATED_AT, direction: ASC}) {
      nodes { mergedAt baseRefName mergeCommit { oid } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

export const CLOSED_QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    list: issues(states: CLOSED, first: 100, after: $after, orderBy: {field: CREATED_AT, direction: ASC}) {
      nodes { closedAt stateReason }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const defaultBranchSchema = z.object({
  repository: z.object({ defaultBranchRef: z.object({ name: z.string().min(1) }).nullable() }),
});

const mergedNode = z.object({
  mergedAt: z.iso.datetime(),
  baseRefName: z.string(),
  mergeCommit: z.object({ oid: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/) }).nullable(),
});

const closedNode = z.object({ closedAt: z.iso.datetime(), stateReason: z.string().nullable() });

interface Page<T> {
  repository: { list: { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } };
}

function pageSchema<T>(node: z.ZodType<T>): z.ZodType<Page<T>> {
  return z.object({
    repository: z.object({
      list: z.object({
        nodes: z.array(node),
        pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
      }),
    }),
  });
}

export class GitHubActivity implements RepoActivity {
  constructor(private readonly client: Pick<GitHubClient, "graphql">) {}

  async read(repo: string): Promise<Activity> {
    const [owner = "", name = ""] = repo.split("/");
    const { repository } = await this.client.graphql(DEFAULT_BRANCH_QUERY, { owner, name }, defaultBranchSchema);
    const base = repository.defaultBranchRef?.name;

    // A repo with no default branch has no commits, so nothing was merged into it. Its issues are still read.
    const merged = base === undefined ? [] : await this.all(MERGED_QUERY, { owner, name, base }, mergedNode);
    const closed = await this.all(CLOSED_QUERY, { owner, name }, closedNode);

    const merges = merged
      .filter((node) => node.baseRefName === base)
      .map((node): Merge => ({ at: node.mergedAt, ...(node.mergeCommit === null ? {} : { commitSha: node.mergeCommit.oid }) }));
    const ticketsClosed = closed.filter((node) => node.stateReason === "COMPLETED").map((node) => node.closedAt);
    return { merges, ticketsClosed };
  }

  /** Every page of one list, or an error. */
  private async all<T>(query: string, variables: Record<string, unknown>, node: z.ZodType<T>): Promise<T[]> {
    const schema = pageSchema(node);
    const found: T[] = [];
    const cursors = new Set<string>();
    let after: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const answer: Page<T> = await this.client.graphql(query, { ...variables, after }, schema);
      found.push(...answer.repository.list.nodes);
      const { hasNextPage, endCursor } = answer.repository.list.pageInfo;
      if (!hasNextPage) return found;
      if (endCursor === null || cursors.has(endCursor)) throw new Error("GitHub's next page can't be followed; the list is incomplete");
      cursors.add(endCursor);
      after = endCursor;
    }
    throw new Error(`more than ${MAX_PAGES} pages of results; refusing to count part of them`);
  }
}
