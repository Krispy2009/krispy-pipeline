import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { GitHubApiError, GitHubGraphQLError, RateLimitedError } from "../github/errors.js";
import type { LauncherEvent } from "../events.js";
import { bodyHash } from "../events.js";
import { BASE_SHA, FAKE_MERGE_SHA, FakeGitHub, type FakeThread, ghComment, ghIssue, ghPull, ghReaction, ghSuite, labeledEvent, SHA_A, SHA_B } from "../testing/fake-github.js";
import { combineChecks, GitHubTracker } from "./github.js";

const REPO = "acme/widgets";
const HUMAN = 1001;
const AT = "2026-12-04T10:00:00Z";

function setup(): { github: FakeGitHub; tracker: GitHubTracker } {
  const github = new FakeGitHub();
  github.repo(REPO).issues.push(ghIssue(7, "Add widgets"));
  return { github, tracker: new GitHubTracker(github) };
}

const headEvent = (pr: number, sha = SHA_A): LauncherEvent => ({
  type: "pr-head-changed",
  repo: REPO,
  id: `head:${pr}:${sha}`,
  pr,
  sha,
  authorId: HUMAN,
});

describe("GitHubTracker.issueOpen (#107)", () => {
  it("says whether an issue is open", async () => {
    const { github, tracker } = setup();
    github.repo(REPO).issues.push({ ...(ghIssue(8, "done") as object), state: "closed" });
    expect(await tracker.issueOpen(REPO, 7)).toBe(true);
    expect(await tracker.issueOpen(REPO, 8)).toBe(false);
  });

  it("throws for an issue that can't be read, so it is never taken for closed", async () => {
    const { tracker } = setup();
    await expect(tracker.issueOpen(REPO, 99)).rejects.toThrow();
  });
});

describe("GitHubTracker.bodyEditedAt (#177)", () => {
  it("gives the last edit's time, and null for a body never edited", async () => {
    const { github, tracker } = setup();
    expect(await tracker.bodyEditedAt(REPO, 7)).toBeNull();
    github.repo(REPO).editedAts = { 7: AT };
    expect(await tracker.bodyEditedAt(REPO, 7)).toBe(AT);
  });

  it.each([
    ["no such issue", { repository: { issue: null } }],
    ["no field", { repository: { issue: {} } }],
    ["a value that isn't a time", { repository: { issue: { lastEditedAt: "soon" } } }],
  ])("throws on %s, so an unknown edit time is never 'not edited'", async (_name, answer) => {
    const { github, tracker } = setup();
    github.graphql = async <T>(_q: string, _v: Record<string, unknown>, schema: z.ZodType<T>) => schema.parse(answer);
    await expect(tracker.bodyEditedAt(REPO, 7)).rejects.toThrow();
  });
});

describe("GitHubTracker.changedFiles (#177)", () => {
  const files = (count: number) => Array.from({ length: count }, (_, i) => ({ filename: `src/${i}.ts` }));
  function withPull(list: unknown[], changed = list.length): ReturnType<typeof setup> {
    const made = setup();
    const repo = made.github.repo(REPO);
    repo.pulls.push({ ...(ghPull(12, REPO, "krispy/7-x", SHA_A) as object), changed_files: changed });
    repo.pullFiles = { 12: list };
    return made;
  }

  it("lists every page, and a rename under both names", async () => {
    const { tracker } = withPull([...files(100), { filename: "lib/a.ts", previous_filename: "db/a.ts" }]);
    const found = await tracker.changedFiles(REPO, 12, SHA_A);
    expect(found).toHaveLength(102);
    expect(found?.slice(-2)).toEqual(["lib/a.ts", "db/a.ts"]);
  });

  it("gives no list for another head", async () => {
    const { tracker } = withPull(files(1));
    expect(await tracker.changedFiles(REPO, 12, SHA_B)).toBeUndefined();
  });

  it("gives no list when the count doesn't match", async () => {
    const { tracker } = withPull(files(2), 3);
    expect(await tracker.changedFiles(REPO, 12, SHA_A)).toBeUndefined();
  });

  it("gives no list at GitHub's limit of files", async () => {
    const { github, tracker } = withPull(files(3000));
    expect(await tracker.changedFiles(REPO, 12, SHA_A)).toBeUndefined();
    expect(github.calls.filter((call) => call.includes("/files"))).toHaveLength(30);
  });

  it("throws when the list can't be read", async () => {
    const { github, tracker } = withPull(files(1));
    github.failing.add(REPO);
    await expect(tracker.changedFiles(REPO, 12, SHA_A)).rejects.toThrow();
  });
});

describe("GitHubTracker.read", () => {
  it("reads the issue, its comments by numeric author ID, oldest first", async () => {
    const { github, tracker } = setup();
    const repo = github.repo(REPO);
    repo.comments.push(ghComment(11, REPO, 7, 2002, "later", AT), ghComment(10, REPO, 7, HUMAN, "/approve", AT));
    repo.comments.push(ghComment(12, REPO, 8, HUMAN, "another ticket", AT));
    const state = await tracker.read(REPO, 7);
    expect(state).toEqual({
      issue: 7,
      open: true,
      bodyHash: bodyHash("Add widgets"),
      body: "Add widgets",
      labels: ["agent:build"],
      comments: [
        { id: 10, authorId: HUMAN, body: "/approve", createdAt: AT },
        { id: 11, authorId: 2002, body: "later", createdAt: AT },
      ],
    });
  });

  it("carries the issue body as text, an empty one when there is none (#107)", async () => {
    const { github, tracker } = setup();
    github.repo(REPO).issues.push({ ...(ghIssue(8, "x") as object), body: null });
    expect((await tracker.read(REPO, 8)).body).toBe("");
  });

  it("takes authorship from the numeric ID, never from the login", async () => {
    const { github, tracker } = setup();
    const spoof = ghComment(10, REPO, 7, 999, "/approve", AT);
    spoof.user = { id: 999, login: "user1001" };
    github.repo(REPO).comments.push(spoof);
    const state = await tracker.read(REPO, 7);
    expect(state.comments[0]?.authorId).toBe(999);
  });

  it("drops a comment whose author was deleted", async () => {
    const { github, tracker } = setup();
    const ghost = ghComment(10, REPO, 7, HUMAN, "/approve", AT);
    ghost.user = null;
    github.repo(REPO).comments.push(ghost);
    expect((await tracker.read(REPO, 7)).comments).toEqual([]);
  });

  describe("👍 on a plan (#50)", () => {
    const plan = (id: number, plusOnes: number): ReturnType<typeof ghComment> => ({
      ...ghComment(id, REPO, 7, HUMAN, `## Plan p7-202612041906\n\n<!-- krispy:plan id=p7-202612041906 -->`, AT),
      reactions: { "+1": plusOnes, heart: 1 },
    });
    const reactionCalls = (github: FakeGitHub): string[] => github.calls.filter((call) => call.includes("/reactions"));

    it("reads the 👍 on a plan comment, by the reacting user's numeric ID", async () => {
      const { github, tracker } = setup();
      const repo = github.repo(REPO);
      repo.comments.push(plan(10, 2));
      repo.reactions[10] = [ghReaction(4001, HUMAN, "+1", AT), ghReaction(4002, 2002, "+1", AT), ghReaction(4003, HUMAN, "heart", AT)];
      const state = await tracker.read(REPO, 7);
      // Only `+1` is asked for, so the heart isn't in the answer.
      expect(state.comments[0]?.reactions).toEqual([
        { id: 4001, userId: HUMAN, content: "+1" },
        { id: 4002, userId: 2002, content: "+1" },
      ]);
      expect(reactionCalls(github)).toEqual(["/repos/acme/widgets/issues/comments/10/reactions?content=%2B1&per_page=100&page=1"]);
    });

    it("takes the user from the numeric ID, never the login, and drops a reaction whose user was deleted", async () => {
      const { github, tracker } = setup();
      const repo = github.repo(REPO);
      repo.comments.push(plan(10, 2));
      const spoof = ghReaction(4001, 999, "+1", AT) as { user: { id: number; login: string } };
      spoof.user = { id: 999, login: "user1001" };
      repo.reactions[10] = [spoof, { id: 4002, user: null, content: "+1", created_at: AT }];
      expect((await tracker.read(REPO, 7)).comments[0]?.reactions).toEqual([{ id: 4001, userId: 999, content: "+1" }]);
    });

    it("costs no request for a plan with no 👍, or for a comment that isn't a plan", async () => {
      const { github, tracker } = setup();
      const repo = github.repo(REPO);
      repo.comments.push(plan(10, 0));
      repo.comments.push({ ...ghComment(11, REPO, 7, HUMAN, "looks good", AT), reactions: { "+1": 3 } });
      repo.comments.push(ghComment(12, REPO, 7, HUMAN, "no rollup at all", AT));
      const state = await tracker.read(REPO, 7);
      expect(reactionCalls(github)).toEqual([]);
      for (const comment of state.comments) expect(comment).not.toHaveProperty("reactions");
    });

    it("a plan whose 👍 were removed since the rollup was read has an empty list, not a missing one", async () => {
      const { github, tracker } = setup();
      const repo = github.repo(REPO);
      repo.comments.push(plan(10, 1));
      repo.reactions[10] = [];
      expect((await tracker.read(REPO, 7)).comments[0]?.reactions).toEqual([]);
    });
  });

  it("reads more than one page of comments", async () => {
    const { github, tracker } = setup();
    for (let i = 1; i <= 130; i++) github.repo(REPO).comments.push(ghComment(i, REPO, 7, HUMAN, `c${i}`, AT));
    expect((await tracker.read(REPO, 7)).comments).toHaveLength(130);
  });

  it("has no PR when none has this ticket's branch", async () => {
    const { github, tracker } = setup();
    github.repo(REPO).pulls.push(ghPull(30, REPO, "krispy/8-other", SHA_A));
    expect((await tracker.read(REPO, 7)).pr).toBeUndefined();
  });

  it("reads the PR with its head, branch, reviews and checks", async () => {
    const { github, tracker } = setup();
    const repo = github.repo(REPO);
    repo.pulls.push(ghPull(30, REPO, "krispy/7-widgets", SHA_A));
    repo.reviews[30] = [
      { id: 600, user: { id: HUMAN, login: "someone" }, commit_id: SHA_A, body: "ok", state: "COMMENTED" },
      { id: 601, user: null, commit_id: SHA_A, body: "ghost" },
    ];
    repo.checkSuites[SHA_A] = [ghSuite(1, 15368, "completed", "success", AT)];
    const state = await tracker.read(REPO, 7);
    expect(state.pr).toEqual({
      number: 30,
      open: true,
      headSha: SHA_A,
      headRef: "krispy/7-widgets",
      checks: "green",
      conflict: "none",
      reviews: [{ id: 600, authorId: HUMAN, commitId: SHA_A, body: "ok" }],
      unresolvedThreads: 0,
      openThreads: [],
      comments: [],
    });
  });

  describe("whether the PR merges cleanly (#66)", () => {
    const readPr = async (mergeable: unknown, mutate?: (repo: ReturnType<ReturnType<typeof setup>["github"]["repo"]>) => void) => {
      const { github, tracker } = setup();
      const repo = github.repo(REPO);
      const pull = ghPull(30, REPO, "krispy/7-widgets", SHA_A) as Record<string, unknown>;
      if (mergeable === "missing") delete pull.mergeable;
      else pull.mergeable = mergeable;
      repo.pulls.push(pull);
      mutate?.(repo);
      return (await tracker.read(REPO, 7)).pr;
    };

    it("is none when GitHub says it merges, and reads no base branch", async () => {
      const pr = await readPr(true);
      expect(pr?.conflict).toBe("none");
      expect(pr).not.toHaveProperty("baseSha");
    });

    it("is conflicting when GitHub says it doesn't, with the base branch's tip", async () => {
      const pr = await readPr(false);
      expect(pr?.conflict).toBe("conflicting");
      expect(pr?.baseSha).toBe(BASE_SHA);
    });

    it.each([null, "missing"])("is unknown when GitHub says %s (not worked out yet)", async (value) => {
      const pr = await readPr(value);
      expect(pr?.conflict).toBe("unknown");
      expect(pr).not.toHaveProperty("baseSha");
    });

    it("is unknown, not a failed read, when the base branch's tip can't be read", async () => {
      const pr = await readPr(false, (repo) => {
        delete repo.branches.main;
      });
      expect(pr?.conflict).toBe("unknown");
      expect(pr).not.toHaveProperty("baseSha");
    });

    /** A tracker whose read of the single PR (`GET /pulls/30`, not the list) goes through `change`. */
    const withSinglePr = (change: (path: string, answer: () => Promise<unknown>) => Promise<unknown>) => {
      const { github, tracker } = setup();
      github.repo(REPO).pulls.push({ ...(ghPull(30, REPO, "krispy/7-widgets", SHA_A) as Record<string, unknown>), mergeable: false });
      const get = github.get.bind(github) as (path: string, schema: z.ZodType<unknown>) => Promise<unknown>;
      github.get = (async (path: string, schema: z.ZodType<unknown>) =>
        path === `/repos/${REPO}/pulls/30` ? change(path, () => get(path, schema)) : get(path, schema)) as typeof github.get;
      return tracker;
    };

    it("is unknown, with no base branch tip, when the single-PR read fails", async () => {
      const tracker = withSinglePr(async (path) => {
        throw new GitHubApiError("HTTP 500", { method: "GET", path }, 500);
      });
      const pr = (await tracker.read(REPO, 7)).pr;
      expect(pr?.conflict).toBe("unknown");
      expect(pr).not.toHaveProperty("baseSha");
    });

    it("lets a rate limit on the single-PR read through, so the sweep can pause", async () => {
      const resetAt = new Date("2026-12-04T11:00:00Z");
      const tracker = withSinglePr(async (path) => {
        throw new RateLimitedError({ method: "GET", path }, 403, resetAt);
      });
      await expect(tracker.read(REPO, 7)).rejects.toBeInstanceOf(RateLimitedError);
    });

    it("is unknown when the single-PR answer is for a different head than the listed one", async () => {
      const tracker = withSinglePr(async (_path, answer) => {
        const result = (await answer()) as { data: { head: { sha: string } } };
        result.data.head.sha = SHA_B;
        return result;
      });
      const pr = (await tracker.read(REPO, 7)).pr;
      expect(pr?.conflict).toBe("unknown");
      expect(pr).not.toHaveProperty("baseSha");
    });
  });

  describe("the PR's conversation (#63)", () => {
    it("reads its comments by numeric author ID, oldest first, apart from the issue's", async () => {
      const { github, tracker } = setup();
      const repo = github.repo(REPO);
      repo.pulls.push(ghPull(30, REPO, "krispy/7-widgets", SHA_A));
      repo.comments.push(
        ghComment(21, REPO, 30, 2002, "later on the PR", AT),
        ghComment(20, REPO, 30, HUMAN, "/retry", AT),
        ghComment(10, REPO, 7, HUMAN, "on the issue", AT),
        ghComment(22, REPO, 31, HUMAN, "on another PR", AT),
      );
      const state = await tracker.read(REPO, 7);
      expect(state.pr?.comments).toEqual([
        { id: 20, authorId: HUMAN, body: "/retry", createdAt: AT },
        { id: 21, authorId: 2002, body: "later on the PR", createdAt: AT },
      ]);
      expect(state.comments).toEqual([{ id: 10, authorId: HUMAN, body: "on the issue", createdAt: AT }]);
    });

    it("takes authorship from the numeric ID, never from the login, and drops a deleted user's comment", async () => {
      const { github, tracker } = setup();
      const repo = github.repo(REPO);
      repo.pulls.push(ghPull(30, REPO, "krispy/7-widgets", SHA_A));
      const spoof = ghComment(20, REPO, 30, 999, "/retry", AT);
      spoof.user = { id: 999, login: "user1001" };
      const ghost = ghComment(21, REPO, 30, HUMAN, "/retry", AT);
      ghost.user = null;
      repo.comments.push(spoof, ghost);
      expect((await tracker.read(REPO, 7)).pr?.comments).toEqual([{ id: 20, authorId: 999, body: "/retry", createdAt: AT }]);
    });

    it("reads more than one page", async () => {
      const { github, tracker } = setup();
      const repo = github.repo(REPO);
      repo.pulls.push(ghPull(30, REPO, "krispy/7-widgets", SHA_A));
      for (let i = 1; i <= 130; i++) repo.comments.push(ghComment(i, REPO, 30, HUMAN, `c${i}`, AT));
      expect((await tracker.read(REPO, 7)).pr?.comments).toHaveLength(130);
    });
  });

  it("hashes the issue body, so an edit changes the hash and a missing body hashes like an empty one", async () => {
    const { github, tracker } = setup();
    const before = (await tracker.read(REPO, 7)).bodyHash;
    (github.repo(REPO).issues[0] as { body: string | null }).body = "Add widgets, and gadgets";
    const after = (await tracker.read(REPO, 7)).bodyHash;
    expect(after).not.toBe(before);
    expect(after).toBe(bodyHash("Add widgets, and gadgets"));
    (github.repo(REPO).issues[0] as { body: string | null }).body = null;
    expect((await tracker.read(REPO, 7)).bodyHash).toBe(bodyHash(""));
  });

  describe("review threads", () => {
    const withThreads = (threads: FakeThread[]): ReturnType<typeof setup> => {
      const rig = setup();
      rig.github.repo(REPO).pulls.push(ghPull(30, REPO, "krispy/7-widgets", SHA_A));
      rig.github.repo(REPO).threads[30] = threads;
      return rig;
    };

    it("counts the unresolved ones", async () => {
      const { tracker } = withThreads([{ isResolved: true }, { isResolved: false }, { isResolved: false }]);
      expect((await tracker.read(REPO, 7)).pr?.unresolvedThreads).toBe(2);
    });

    it("reads every page", async () => {
      const threads = Array.from({ length: 250 }, (_, i) => ({ isResolved: i !== 230 }));
      const { github, tracker } = withThreads(threads);
      expect((await tracker.read(REPO, 7)).pr?.unresolvedThreads).toBe(1);
      expect(github.calls.filter((call) => call.startsWith("graphql:"))).toHaveLength(3);
    });

    it("more pages than it reads is unknown, never none", async () => {
      const { tracker } = withThreads(Array.from({ length: 1001 }, () => ({ isResolved: true })));
      expect((await tracker.read(REPO, 7)).pr?.unresolvedThreads).toBeUndefined();
    });

    it("a GraphQL error is unknown, never none", async () => {
      const { github, tracker } = withThreads([]);
      github.graphql = async () => {
        throw new GitHubGraphQLError({ method: "POST", path: "/graphql" }, ["NOT_FOUND"]);
      };
      expect((await tracker.read(REPO, 7)).pr?.unresolvedThreads).toBeUndefined();
    });

    it("a missing pull request in the answer is unknown", async () => {
      const { github, tracker } = withThreads([]);
      github.graphql = async <T>(_q: string, _v: Record<string, unknown>, schema: z.ZodType<T>) =>
        schema.parse({ repository: { pullRequest: null } });
      expect((await tracker.read(REPO, 7)).pr?.unresolvedThreads).toBeUndefined();
    });

    it("a transport failure fails the read, so the event is delivered again", async () => {
      const { github, tracker } = withThreads([]);
      github.graphql = async () => {
        throw new GitHubApiError("HTTP 502", { method: "POST", path: "/graphql" }, 502);
      };
      await expect(tracker.read(REPO, 7)).rejects.toThrow("HTTP 502");
    });

    it("says which review each open thread belongs to, and builds its link from the repo and IDs (#85)", async () => {
      const { tracker } = withThreads([
        { isResolved: false, id: "PRRT_a", commentId: 501, reviewId: 6001 },
        { isResolved: true, id: "PRRT_b", commentId: 502, reviewId: 6001 },
        { isResolved: false, id: "PRRT_c", commentId: 503 },
      ]);
      const pr = (await tracker.read(REPO, 7)).pr;
      expect(pr?.unresolvedThreads).toBe(2);
      expect(pr?.openThreads).toEqual([
        { id: "PRRT_a", commentId: 501, reviewId: 6001, url: `https://github.com/${REPO}/pull/30#discussion_r501` },
        { id: "PRRT_c", commentId: 503, url: `https://github.com/${REPO}/pull/30#discussion_r503` },
      ]);
    });

    it("a thread whose first comment can't be read has no review, so it is a person's (#85)", async () => {
      const { github, tracker } = withThreads([]);
      github.graphql = async <T>(_q: string, _v: Record<string, unknown>, schema: z.ZodType<T>) =>
        schema.parse({
          repository: {
            pullRequest: {
              reviewThreads: { nodes: [{ id: "PRRT_x", isResolved: false, comments: { nodes: [] } }], pageInfo: { hasNextPage: false, endCursor: null } },
            },
          },
        });
      expect((await tracker.read(REPO, 7)).pr?.openThreads).toEqual([{ id: "PRRT_x" }]);
    });

    it("marks a thread out of scope from its first comment, and keeps none of its text (#176)", async () => {
      const marker = "<!-- krispy:scope=outside -->";
      const { tracker } = withThreads([
        { isResolved: false, id: "PRRT_a", commentId: 501, body: `**[non-blocking]** 🟡 Later.\n\n${marker}` },
        { isResolved: false, id: "PRRT_b", commentId: 502, body: `**[blocking]** 🔴 Now.\n\n${marker}` },
        { isResolved: false, id: "PRRT_c", commentId: 503 },
      ]);
      const threads = (await tracker.read(REPO, 7)).pr?.openThreads;
      expect(threads?.map((thread) => thread.outOfScope)).toEqual([true, undefined, undefined]);
      expect(JSON.stringify(threads)).not.toContain("Later.");
    });

    it("never reads the marker from a reply, only from the first comment (#176)", async () => {
      const { github, tracker } = withThreads([]);
      const comment = (databaseId: number, body: string): object => ({ databaseId, body, pullRequestReview: { databaseId: 6001 } });
      let asked = "";
      github.graphql = async <T>(query: string, _v: Record<string, unknown>, schema: z.ZodType<T>) => {
        asked = query;
        return schema.parse({
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [
                  {
                    id: "PRRT_x",
                    isResolved: false,
                    comments: {
                      nodes: [comment(501, "**[non-blocking]** 🟡 Now."), comment(502, "**[non-blocking]**\n<!-- krispy:scope=outside -->")],
                    },
                  },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        });
      };
      expect((await tracker.read(REPO, 7)).pr?.openThreads?.[0]).not.toHaveProperty("outOfScope");
      expect(asked).toContain("comments(first:1)");
    });

    it("has no thread list when the threads couldn't be read, never an empty one (#85)", async () => {
      const { github, tracker } = withThreads([]);
      github.graphql = async () => {
        throw new GitHubGraphQLError({ method: "POST", path: "/graphql" }, ["NOT_FOUND"]);
      };
      expect((await tracker.read(REPO, 7)).pr).not.toHaveProperty("openThreads");
    });
  });

  describe("the follow-up ticket (#85)", () => {
    const MARKER = "<!-- krispy:followup pr=30 -->";

    it("opens an issue with a title and a body and nothing else, so it carries no trigger label", async () => {
      const { github, tracker } = setup();
      const number = await tracker.openIssue(REPO, "A title", `body\n${MARKER}\n`);
      expect(number).toBe(900);
      expect(github.writes).toEqual([{ path: `/repos/${REPO}/issues`, body: { title: "A title", body: `body\n${MARKER}\n` } }]);
      expect(github.writes[0]?.body).not.toHaveProperty("labels");
    });

    it("finds the ticket by its marker line and the token's own user ID", async () => {
      const { github, tracker } = setup();
      const repo = github.repo(REPO);
      const mine = (number: number, body: string, authorId = 1001): unknown => ({ ...(ghIssue(number, body, authorId) as object), labels: [] });
      repo.issues.push(
        mine(11, `text\n${MARKER}\n`, 2002), // someone else wrote the marker
        mine(12, `see ${MARKER} inline`), // not a line of its own
        mine(13, "<!-- krispy:followup pr=31 -->"), // another PR
        mine(14, `text\n${MARKER}\n`),
        { ...(mine(15, `text\n${MARKER}\n`) as object), pull_request: {} }, // a PR, not an issue
      );
      expect(await tracker.findOpenedIssue(REPO, 30)).toBe(14);
      expect(await tracker.findOpenedIssue(REPO, 99)).toBeUndefined();
    });

    it("replies in a thread to its first comment", async () => {
      const { github, tracker } = setup();
      await tracker.replyToThread(REPO, 30, 501, "moved");
      expect(github.writes).toEqual([{ path: `/repos/${REPO}/pulls/30/comments/501/replies`, body: { body: "moved" } }]);
    });

    it("resolves a thread, and refuses to say so when GitHub says it isn't", async () => {
      const { github, tracker } = setup();
      github.repo(REPO).threads[30] = [{ isResolved: false, id: "PRRT_a" }, { isResolved: false, id: "PRRT_b" }];
      await tracker.resolveThread(REPO, "PRRT_a");
      expect(github.repo(REPO).threads[30]?.map((t) => t.isResolved)).toEqual([true, false]);
      github.failOnce.push("resolve-silent");
      await expect(tracker.resolveThread(REPO, "PRRT_b")).rejects.toThrow("didn't say the thread is resolved");
      expect(github.repo(REPO).threads[30]?.[1]?.isResolved).toBe(false);
    });
  });

  describe("the rolling list of findings (#176)", () => {
    const LIST = "<!-- krispy:findings -->";
    const issue = (number: number, body: string, authorId = 1001, state = "open"): unknown => ({
      ...(ghIssue(number, body, authorId) as object),
      labels: [],
      state,
    });

    it("is the lowest open issue by the token's own user ID whose last line is the marker", async () => {
      const { github, tracker } = setup();
      github.repo(REPO).issues.push(
        issue(11, `page\n${LIST}`, 2002), // someone else wrote the marker
        issue(12, `${LIST}\nand more text`),
        issue(13, `page\n${LIST}`, 1001, "closed"),
        issue(14, `page\n${LIST}\n`),
        issue(15, `page\n${LIST}`),
      );
      expect(await tracker.findFindingsList(REPO)).toBe(14);
    });

    it("isn't found once it is closed", async () => {
      const { github, tracker } = setup();
      github.repo(REPO).issues.push(issue(13, `page\n${LIST}`, 1001, "closed"));
      expect(await tracker.findFindingsList(REPO)).toBeUndefined();
    });

    it("finds a PR's comment by the token's own user ID and the marker line", async () => {
      const { github, tracker } = setup();
      const marker = "<!-- krispy:moved pr=30 -->";
      const spoof = ghComment(1, REPO, 14, 2002, marker, "2026-12-01T00:00:00Z");
      (spoof.user as { login: string }).login = "user1001";
      github.repo(REPO).comments.push(
        spoof,
        ghComment(2, REPO, 14, 1001, `see ${marker} inline`, "2026-12-01T00:00:00Z"),
        ghComment(3, REPO, 14, 1001, "<!-- krispy:moved pr=31 -->", "2026-12-01T00:00:00Z"),
        ghComment(4, REPO, 14, 1001, `links\n${marker}`, "2026-12-01T00:00:00Z"),
      );
      expect(await tracker.findMovedComment(REPO, 14, 30)).toBe(4);
      expect(await tracker.findMovedComment(REPO, 14, 99)).toBeUndefined();
    });
  });

  describe("the digest issue (#175)", () => {
    const MARKER = "<!-- krispy:digest -->";
    const issue = (number: number, body: string, authorId = 1001): unknown => ({ ...(ghIssue(number, body, authorId) as object), labels: [] });

    it("is created with a title and a body and nothing else, so it carries no trigger label", async () => {
      const { github, tracker } = setup();
      await tracker.openIssue(REPO, "Digest", `page\n${MARKER}`);
      expect(github.writes).toEqual([{ path: `/repos/${REPO}/issues`, body: { title: "Digest", body: `page\n${MARKER}` } }]);
    });

    it("is found by its last line and the token's own numeric user ID", async () => {
      const { github, tracker } = setup();
      const repo = github.repo(REPO);
      const spoof = issue(11, `page\n${MARKER}`, 2002) as { user: { login: string } };
      spoof.user.login = "user1001";
      repo.issues.push(
        spoof,
        issue(12, `${MARKER}\nand more text`),
        { ...(issue(13, `page\n${MARKER}`) as object), pull_request: {} },
        issue(14, `page\n${MARKER}\n`),
      );
      expect(await tracker.findDigest(REPO)).toEqual({ issue: 14, body: `page\n${MARKER}\n` });
    });

    it("is not found, so never edited, when only another user ID wrote the marker", async () => {
      const { github, tracker } = setup();
      github.repo(REPO).issues.push(issue(11, `page\n${MARKER}`, 2002));
      expect(await tracker.findDigest(REPO)).toBeUndefined();
    });

    it("has its body edited, and nothing else", async () => {
      const { github, tracker } = setup();
      github.repo(REPO).issues.push(issue(14, "old"));
      await tracker.editIssueBody(REPO, 14, "new");
      expect(github.writes).toEqual([{ method: "PATCH", path: `/repos/${REPO}/issues/14`, body: { body: "new" } }]);
    });

    it("reads a title and whether the issue is open", async () => {
      const { tracker } = setup();
      expect(await tracker.issueSummary(REPO, 7)).toEqual({ title: "Issue 7", open: true });
    });

    it("finds a merge commit's PR only when it is this ticket's pipeline PR", async () => {
      const { github, tracker } = setup();
      const pull = (number: number, repo: string, ref: string): object => ({ ...(ghPull(number, repo, ref, SHA_A) as object), body: `PR ${number}` });
      github.repo(REPO).commitPulls = {
        [SHA_B]: [pull(29, "evil/widgets", "krispy/7-fork"), pull(31, REPO, "krispy/8-other"), pull(30, REPO, "krispy/7-widgets")],
        [SHA_A]: [pull(32, REPO, "feature/x")],
      };
      expect(await tracker.mergedPull(REPO, 7, SHA_B)).toEqual({ number: 30, body: "PR 30" });
      expect(await tracker.mergedPull(REPO, 7, SHA_A)).toBeUndefined();
    });
  });

  it("ignores a PR from a fork that names its branch krispy/…", async () => {
    const { github, tracker } = setup();
    github.repo(REPO).pulls.push(ghPull(31, "evil/widgets", "krispy/7-widgets", SHA_A));
    expect((await tracker.read(REPO, 7)).pr).toBeUndefined();
  });

  it("ignores a branch name that isn't a plain pipeline branch", async () => {
    const { github, tracker } = setup();
    github.repo(REPO).pulls.push(ghPull(32, REPO, "krispy/7-x;rm -rf", SHA_A), ghPull(33, REPO, "krispy/7-a/b", SHA_A));
    expect((await tracker.read(REPO, 7)).pr).toBeUndefined();
  });

  it("reads only open PRs: a closed PR for the ticket is no PR", async () => {
    const { github, tracker } = setup();
    const closed = ghPull(29, REPO, "krispy/7-old", SHA_B) as { state: string };
    closed.state = "closed";
    github.repo(REPO).pulls.push(closed);
    expect((await tracker.read(REPO, 7)).pr).toBeUndefined();
    github.repo(REPO).pulls.push(ghPull(30, REPO, "krispy/7-widgets", SHA_A));
    const pr = (await tracker.read(REPO, 7)).pr;
    expect(pr?.number).toBe(30);
    expect(pr?.open).toBe(true);
    expect(github.calls.some((call) => call.includes("/pulls?state=all"))).toBe(false);
  });

  it("reports a closed issue as not open", async () => {
    const { github, tracker } = setup();
    (github.repo(REPO).issues[0] as { state: string }).state = "closed";
    expect((await tracker.read(REPO, 7)).open).toBe(false);
  });

  it("fails when the issue can't be read, rather than guessing", async () => {
    const { tracker } = setup();
    await expect(tracker.read(REPO, 99)).rejects.toThrow();
  });
});

describe("GitHubTracker.openTickets (#65)", () => {
  it("lists the open labelled issues and the issues of open pipeline PRs, each once, smallest first", async () => {
    const { github, tracker } = setup();
    const repo = github.repo(REPO);
    repo.issues.push(ghIssue(3, "Another"), { ...(ghIssue(9, "a PR, which /issues also lists") as object), pull_request: {} });
    repo.pulls.push(
      ghPull(30, REPO, "krispy/12-gadgets", SHA_A),
      // Issue 7 is already listed by its label.
      ghPull(31, REPO, "krispy/7-widgets", SHA_B),
      // A fork can name a branch `krispy/…` too, and a branch that isn't the pipeline's names no ticket.
      ghPull(32, "evil/widgets", "krispy/13-fork", SHA_B),
      ghPull(33, REPO, "feature/14-other", SHA_B),
    );
    expect(await tracker.openTickets(REPO, "agent:build")).toEqual([3, 7, 12]);
    expect(github.calls).toContain("/repos/acme/widgets/issues?state=open&labels=agent%3Abuild&per_page=100&page=1");
  });

  it("is empty when nothing is labelled and no PR is open", async () => {
    const github = new FakeGitHub();
    github.repo(REPO);
    expect(await new GitHubTracker(github).openTickets(REPO, "agent:build")).toEqual([]);
  });

  it("reads more than one page of issues", async () => {
    const github = new FakeGitHub();
    const repo = github.repo(REPO);
    for (let number = 1; number <= 130; number++) repo.issues.push(ghIssue(number, `Issue ${number}`));
    const found = await new GitHubTracker(github).openTickets(REPO, "agent:build");
    expect(found).toHaveLength(130);
    expect(found[129]).toBe(130);
  });
});

describe("GitHubTracker.labelledBy (#65)", () => {
  const added = (id: number, actorId: number, at: string, label = "agent:build", issue = 7): unknown => labeledEvent(id, issue, label, actorId, at);

  it("gives the numeric ID of whoever added the label last, and when", async () => {
    const { github, tracker } = setup();
    github.repo(REPO).issueEvents.push(added(1, 999, "2026-12-01T10:00:00Z"), added(2, HUMAN, AT));
    expect(await tracker.labelledBy(REPO, 7, "agent:build")).toEqual({ name: "agent:build", actorId: HUMAN, at: AT });
  });

  it("matches the label without regard to case and reports the name as GitHub has it", async () => {
    const { github, tracker } = setup();
    github.repo(REPO).issueEvents.push(added(1, HUMAN, AT, "Agent:Build"));
    expect(await tracker.labelledBy(REPO, 7, "agent:build")).toEqual({ name: "Agent:Build", actorId: HUMAN, at: AT });
  });

  it("takes the actor from the numeric ID, never from the login", async () => {
    const { github, tracker } = setup();
    const spoof = added(1, 999, AT) as { actor: { id: number; login: string } };
    spoof.actor = { id: 999, login: "user1001" };
    github.repo(REPO).issueEvents.push(spoof);
    expect((await tracker.labelledBy(REPO, 7, "agent:build"))?.actorId).toBe(999);
  });

  it("ignores other labels, other events and other issues", async () => {
    const { github, tracker } = setup();
    github.repo(REPO).issueEvents.push(
      added(1, HUMAN, AT, "bug"),
      { ...(added(2, HUMAN, AT) as object), event: "unlabeled" },
      added(3, HUMAN, AT, "agent:build", 8),
    );
    expect(await tracker.labelledBy(REPO, 7, "agent:build")).toBeUndefined();
  });

  it("is undefined when the newest entry has no actor, and never falls back to an older one", async () => {
    const { github, tracker } = setup();
    github.repo(REPO).issueEvents.push(added(1, HUMAN, "2026-12-01T10:00:00Z"), { ...(added(2, HUMAN, AT) as object), actor: null });
    expect(await tracker.labelledBy(REPO, 7, "agent:build")).toBeUndefined();
  });

  it("is undefined when the time isn't a time", async () => {
    const { github, tracker } = setup();
    github.repo(REPO).issueEvents.push(added(1, HUMAN, "yesterday-ish"));
    expect(await tracker.labelledBy(REPO, 7, "agent:build")).toBeUndefined();
  });
});

describe("GitHubTracker.ticketFor", () => {
  it("takes the issue straight from an issue event", async () => {
    const { tracker } = setup();
    const event: LauncherEvent = {
      type: "labelled",
      repo: REPO,
      id: `labelled:7:agent:build:${AT}`,
      issue: 7,
      label: "agent:build",
      actorId: HUMAN,
      labelledAt: AT,
    };
    expect(await tracker.ticketFor(REPO, event)).toBe(7);
  });

  it("takes the issue straight from a reaction event", async () => {
    const { tracker } = setup();
    const event: LauncherEvent = {
      type: "reaction",
      repo: REPO,
      id: "reaction:10:4001",
      issue: 7,
      commentId: 10,
      reactionId: 4001,
      userId: HUMAN,
      content: "+1",
      createdAt: AT,
    };
    expect(await tracker.ticketFor(REPO, event)).toBe(7);
  });

  describe("a comment event (#63)", () => {
    const commentOn = (issue: number): LauncherEvent => ({
      type: "comment",
      repo: REPO,
      id: `comment:10:${AT}`,
      issue,
      commentId: 10,
      authorId: HUMAN,
      body: "/retry",
      updatedAt: AT,
    });

    it("on an issue is that ticket", async () => {
      const { tracker } = setup();
      expect(await tracker.ticketFor(REPO, commentOn(7))).toBe(7);
    });

    it("on an open pipeline PR is the issue its head branch names", async () => {
      const { github, tracker } = setup();
      github.repo(REPO).pulls.push(ghPull(30, REPO, "krispy/7-widgets", SHA_A));
      expect(await tracker.ticketFor(REPO, commentOn(30))).toBe(7);
    });

    it("on a PR that isn't a pipeline PR is its own number, as before", async () => {
      const { github, tracker } = setup();
      github.repo(REPO).pulls.push(ghPull(40, REPO, "feature/other", SHA_A));
      expect(await tracker.ticketFor(REPO, commentOn(40))).toBe(40);
    });

    it("on a fork's PR that names a krispy/… branch is not mapped to that issue", async () => {
      const { github, tracker } = setup();
      github.repo(REPO).pulls.push(ghPull(50, "evil/widgets", "krispy/7-widgets", SHA_A));
      expect(await tracker.ticketFor(REPO, commentOn(50))).toBe(50);
    });

    it("on a PR that is no longer open is its own number", async () => {
      const { github, tracker } = setup();
      const closed = ghPull(30, REPO, "krispy/7-widgets", SHA_A) as { state: string };
      closed.state = "closed";
      github.repo(REPO).pulls.push(closed);
      expect(await tracker.ticketFor(REPO, commentOn(30))).toBe(30);
    });
  });

  it("maps a PR head event through the PR's branch", async () => {
    const { github, tracker } = setup();
    github.repo(REPO).pulls.push(ghPull(30, REPO, "krispy/7-widgets", SHA_A));
    expect(await tracker.ticketFor(REPO, headEvent(30))).toBe(7);
  });

  it("has no ticket for a PR that isn't a pipeline PR", async () => {
    const { github, tracker } = setup();
    github.repo(REPO).pulls.push(ghPull(40, REPO, "feature/other", SHA_A));
    expect(await tracker.ticketFor(REPO, headEvent(40))).toBeUndefined();
  });

  it("maps a completed check suite through the open PR at that SHA", async () => {
    const { github, tracker } = setup();
    github.repo(REPO).pulls.push(ghPull(30, REPO, "krispy/7-widgets", SHA_A));
    const event: LauncherEvent = {
      type: "checks-completed",
      repo: REPO,
      id: `checks-completed:${SHA_A}:5:${AT}`,
      sha: SHA_A,
      checkSuiteId: 5,
      appId: 15368,
      conclusion: "success",
      updatedAt: AT,
    };
    expect(await tracker.ticketFor(REPO, event)).toBe(7);
    expect(await tracker.ticketFor(REPO, { ...event, sha: SHA_B, id: `checks-completed:${SHA_B}:5:${AT}` })).toBeUndefined();
  });
});

describe("GitHubTracker writes", () => {
  it("posts a comment and returns its ID", async () => {
    const { github, tracker } = setup();
    const id = await tracker.comment(REPO, 30, "hello");
    expect(id).toBe(9001);
    expect(github.writes).toEqual([{ path: `/repos/${REPO}/issues/30/comments`, body: { body: "hello" } }]);
  });

  it("adds a label", async () => {
    const { github, tracker } = setup();
    await tracker.addLabel(REPO, 30, "agent:ready");
    expect(github.writes).toEqual([{ path: `/repos/${REPO}/issues/30/labels`, body: { labels: ["agent:ready"] } }]);
  });
});

describe("GitHubTracker.merge", () => {
  const open = (draft = false): ReturnType<typeof setup> => {
    const rig = setup();
    rig.github.repo(REPO).pulls.push(ghPull(30, REPO, "krispy/7-widgets", SHA_A, HUMAN, draft));
    return rig;
  };
  const pull = (github: FakeGitHub): { state: string; merged: boolean; draft: boolean } =>
    github.repo(REPO).pulls[0] as { state: string; merged: boolean; draft: boolean };

  it("merges with the sha and method pinned", async () => {
    const { github, tracker } = open();
    await expect(tracker.merge(REPO, 30, { sha: SHA_A, method: "rebase" })).resolves.toEqual({ merged: true, commitSha: FAKE_MERGE_SHA });
    expect(github.writes).toEqual([
      { method: "PUT", path: `/repos/${REPO}/pulls/30/merge`, body: { sha: SHA_A, merge_method: "rebase" } },
    ]);
    expect(pull(github)).toMatchObject({ state: "closed", merged: true });
  });

  it("marks a draft ready first, then merges", async () => {
    const { github, tracker } = open(true);
    await expect(tracker.merge(REPO, 30, { sha: SHA_A, method: "squash" })).resolves.toMatchObject({ merged: true });
    expect(github.writes).toEqual([
      { path: "/graphql", body: { query: expect.stringContaining("markPullRequestReadyForReview"), variables: { id: "PR_node30" } } },
      { method: "PUT", path: `/repos/${REPO}/pulls/30/merge`, body: { sha: SHA_A, merge_method: "squash" } },
    ]);
  });

  it("a head that moved before the merge is refused and nothing merges", async () => {
    const { github, tracker } = open(true);
    const result = await tracker.merge(REPO, 30, { sha: SHA_B, method: "squash" });
    expect(result).toEqual({ merged: false, reason: "the PR's head moved after the approval" });
    expect(github.writes).toEqual([]);
    expect(pull(github)).toMatchObject({ state: "open", merged: false, draft: true });
  });

  it("a head that moves between the read and the PUT is refused by GitHub (409) and nothing merges", async () => {
    const { github, tracker } = open();
    const get = github.get.bind(github);
    github.get = async (path, schema) => {
      const result = await get(path, schema);
      // A push lands right after the tracker read the PR.
      (github.repo(REPO).pulls[0] as { head: { sha: string } }).head.sha = SHA_B;
      return result;
    };
    const result = await tracker.merge(REPO, 30, { sha: SHA_A, method: "squash" });
    expect(result).toMatchObject({ merged: false, reason: expect.stringContaining("409") });
    expect(pull(github)).toMatchObject({ state: "open", merged: false });
  });

  it.each([
    [405, "Pull Request is not mergeable"],
    [403, "Resource not accessible by personal access token"],
    [422, "Required status check \"ci\" is expected."],
  ])("a %i is refused with GitHub's reason, and isn't retried", async (status, message) => {
    const { github, tracker } = open();
    github.repo(REPO).mergeRefusals[30] = { status, message };
    const result = await tracker.merge(REPO, 30, { sha: SHA_A, method: "squash" });
    expect(result).toEqual({ merged: false, reason: expect.stringContaining(message) });
    expect(github.writes.filter((w) => w.method === "PUT")).toHaveLength(1);
  });

  describe("a refusal that passes by itself (#114)", () => {
    const PHRASE = "Base branch was modified. Review and try the merge again";

    it("a 405 saying the base branch was modified is retryable, with its reason, and is sent once", async () => {
      const { github, tracker } = open();
      github.repo(REPO).mergeRefusals[30] = { status: 405, message: PHRASE };
      const result = await tracker.merge(REPO, 30, { sha: SHA_A, method: "squash" });
      expect(result).toEqual({ merged: false, reason: expect.stringContaining(PHRASE), retryable: true });
      expect(github.writes.filter((w) => w.method === "PUT")).toHaveLength(1);
      expect(pull(github)).toMatchObject({ state: "open", merged: false });
    });

    it("any other 405 is final", async () => {
      const { github, tracker } = open();
      github.repo(REPO).mergeRefusals[30] = { status: 405, message: "Pull Request is not mergeable" };
      const result = await tracker.merge(REPO, 30, { sha: SHA_A, method: "squash" });
      expect(result).toEqual({ merged: false, reason: expect.stringContaining("not mergeable") });
      expect(result).not.toHaveProperty("retryable");
    });

    it.each([403, 409, 422])("a %i with the same phrase is final", async (status) => {
      const { github, tracker } = open();
      github.repo(REPO).mergeRefusals[30] = { status, message: PHRASE };
      const result = await tracker.merge(REPO, 30, { sha: SHA_A, method: "squash" });
      expect(result).toMatchObject({ merged: false });
      expect(result).not.toHaveProperty("retryable");
      expect(github.writes.filter((w) => w.method === "PUT")).toHaveLength(1);
    });
  });

  it("an unclear answer is settled by reading the PR again: merged when GitHub says so", async () => {
    const { github, tracker } = open();
    const put = github.put.bind(github);
    github.put = async (path, body, schema) => {
      await put(path, body, schema);
      throw new GitHubApiError("request timed out after 30000 ms", { method: "PUT", path });
    };
    await expect(tracker.merge(REPO, 30, { sha: SHA_A, method: "squash" })).resolves.toEqual({ merged: true, commitSha: FAKE_MERGE_SHA });
    expect(github.writes.filter((w) => w.method === "PUT")).toHaveLength(1);
  });

  it("an unclear answer with the PR still open is a refusal, never a retry", async () => {
    const { github, tracker } = open();
    github.put = async (path) => {
      github.writes.push({ method: "PUT", path, body: {} });
      throw new GitHubApiError("HTTP 502", { method: "PUT", path }, 502);
    };
    const result = await tracker.merge(REPO, 30, { sha: SHA_A, method: "squash" });
    expect(result).toEqual({ merged: false, reason: expect.stringContaining("couldn't confirm the merge") });
    expect(github.writes).toHaveLength(1);
  });

  it("a closed PR isn't merged", async () => {
    const { github, tracker } = open();
    pull(github).state = "closed";
    await expect(tracker.merge(REPO, 30, { sha: SHA_A, method: "squash" })).resolves.toEqual({ merged: false, reason: "the PR isn't open" });
    expect(github.writes).toEqual([]);
  });

  it("strips control characters from the reason", async () => {
    const { github, tracker } = open();
    github.repo(REPO).mergeRefusals[30] = { status: 405, message: "bad\u001b[31m red\u202e" };
    const result = await tracker.merge(REPO, 30, { sha: SHA_A, method: "squash" });
    expect(result.merged).toBe(false);
    if (!result.merged) {
      expect(result.reason).not.toContain("\u001b");
      expect(result.reason).not.toContain("\u202e");
    }
  });
});

describe("combineChecks", () => {
  const suite = (status: string, conclusion: string | null, runs?: number): { status: string; conclusion: string | null; latest_check_runs_count?: number } =>
    runs === undefined ? { status, conclusion } : { status, conclusion, latest_check_runs_count: runs };
  const none = { state: "pending", total_count: 0 };
  const suites = (list: ReturnType<typeof suite>[], total = list.length) => ({ total_count: total, check_suites: list });

  it.each([
    ["success, neutral and skipped are green", suites([suite("completed", "success"), suite("completed", "neutral"), suite("completed", "skipped")]), none, "green"],
    ["a failed suite fails", suites([suite("completed", "success"), suite("completed", "failure")]), none, "failing"],
    ["a cancelled suite fails", suites([suite("completed", "cancelled")]), none, "failing"],
    ["a suite with no conclusion fails", suites([suite("completed", null)]), none, "failing"],
    ["a running suite is pending", suites([suite("completed", "success"), suite("in_progress", null)]), none, "pending"],
    ["failing beats pending", suites([suite("queued", null), suite("completed", "failure")]), none, "failing"],
    ["nothing at all is unknown", suites([]), none, "unknown"],
    ["a suite with no runs says nothing", suites([suite("queued", null, 0), suite("completed", "success", 1)]), none, "green"],
    ["only an empty suite is unknown", suites([suite("queued", null, 0)]), none, "unknown"],
    ["a failing combined status fails", suites([suite("completed", "success")]), { state: "failure", total_count: 1 }, "failing"],
    ["a pending combined status is pending", suites([suite("completed", "success")]), { state: "pending", total_count: 1 }, "pending"],
    ["a passing status alone is green", suites([]), { state: "success", total_count: 1 }, "green"],
    ["a partial first page is unknown", suites([suite("completed", "success")], 5), none, "unknown"],
  ] as const)("%s", (_name, s, status, expected) => {
    expect(combineChecks(s, status)).toBe(expected);
  });
});
