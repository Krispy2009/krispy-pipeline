import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { CLOSED_QUERY, DEFAULT_BRANCH_QUERY, GitHubActivity, MAX_PAGES, MERGED_QUERY } from "./github-activity.js";

const sha = (n: number): string => n.toString(16).padStart(40, "0");
const AT = "2026-12-01T10:00:00Z";

const merged = (n: number, over: Record<string, unknown> = {}) => ({
  mergedAt: AT,
  baseRefName: "main",
  mergeCommit: { oid: sha(n) },
  ...over,
});
const closed = (stateReason: string | null, closedAt = AT) => ({ closedAt, stateReason });
const page = (nodes: unknown[], endCursor: string | null = null, hasNextPage = endCursor !== null) => ({
  repository: { list: { nodes, pageInfo: { hasNextPage, endCursor } } },
});

interface Sent {
  query: string;
  variables: Record<string, unknown>;
}

/** Answers each query with what `answer` says, validated by the caller's schema as the real client does. */
function fake(answer: (sent: Sent) => unknown) {
  const sent: Sent[] = [];
  const client = {
    async graphql<T>(query: string, variables: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> {
      sent.push({ query, variables });
      return schema.parse(answer({ query, variables }));
    },
  };
  return { sent, source: new GitHubActivity(client) };
}

function repo(pulls: (after: unknown) => unknown, issues: (after: unknown) => unknown = () => page([]), branch: string | null = "main") {
  return fake(({ query, variables }) => {
    if (query === DEFAULT_BRANCH_QUERY) return { repository: { defaultBranchRef: branch === null ? null : { name: branch } } };
    return (query === MERGED_QUERY ? pulls : issues)(variables.after);
  });
}

describe("GitHubActivity", () => {
  it("asks only for PRs merged into the default branch and drops any other base", async () => {
    const { sent, source } = repo(
      () => page([merged(1, { baseRefName: "trunk" }), merged(2, { baseRefName: "release" }), merged(3, { baseRefName: "trunk", mergeCommit: null })]),
      undefined,
      "trunk",
    );
    const activity = await source.read("acme/widgets");
    expect(activity.merges).toEqual([{ at: AT, commitSha: sha(1) }, { at: AT }]);
    expect(sent.find((s) => s.query === MERGED_QUERY)?.variables).toMatchObject({ owner: "acme", name: "widgets", base: "trunk" });
  });

  it("counts only issues closed as completed", async () => {
    const { source } = repo(
      () => page([]),
      () => page([closed("COMPLETED"), closed("NOT_PLANNED"), closed("DUPLICATE"), closed(null)]),
    );
    expect((await source.read("acme/widgets")).ticketsClosed).toEqual([AT]);
  });

  it("reads every page", async () => {
    const hundred = (from: number) => Array.from({ length: 100 }, (_, i) => merged(from + i));
    const { source } = repo(
      (after) => (after === null ? page(hundred(0), "a") : after === "a" ? page(hundred(100), "b") : page(hundred(200).slice(0, 5))),
      (after) => (after === null ? page([closed("COMPLETED")], "x") : page([closed("COMPLETED")])),
    );
    const activity = await source.read("acme/widgets");
    expect(activity.merges).toHaveLength(205);
    expect(activity.ticketsClosed).toHaveLength(2);
  });

  it.each([
    ["a next page with no cursor", () => page([merged(1)], null, true)],
    ["a cursor that repeats", () => page([merged(1)], "same")],
    ["a null node", () => page([null])],
    ["a merge with no time", () => page([merged(1, { mergedAt: null })])],
    ["a missing repository", () => ({ repository: null })],
  ])("refuses a list it can't finish: %s", async (_name, pulls) => {
    const { source } = repo(pulls);
    await expect(source.read("acme/widgets")).rejects.toThrow();
  });

  it("refuses a list with too many pages", async () => {
    let n = 0;
    const { source } = repo(() => page([], `c${n++}`));
    await expect(source.read("acme/widgets")).rejects.toThrow("refusing");
    expect(n).toBe(MAX_PAGES);
  });

  it("fails when GitHub can't find the repo", async () => {
    const { source } = fake(() => ({ repository: null }));
    await expect(source.read("acme/widgets")).rejects.toThrow();
  });

  it("reads the issues of a repo with no default branch, which has no merges", async () => {
    const { sent, source } = repo(
      () => page([merged(1)]),
      () => page([closed("COMPLETED")]),
      null,
    );
    expect(await source.read("acme/widgets")).toEqual({ merges: [], ticketsClosed: [AT] });
    expect(sent.map((s) => s.query)).toEqual([DEFAULT_BRANCH_QUERY, CLOSED_QUERY]);
  });

  it("sends only queries, never a mutation, and asks for no text anyone wrote", async () => {
    const { sent, source } = repo(() => page([merged(1)]));
    await source.read("acme/widgets");
    expect(sent).toHaveLength(3);
    for (const { query } of sent) {
      expect(query.startsWith("query(")).toBe(true);
      expect(query).not.toMatch(/mutation|title|body|login/);
    }
  });
});
