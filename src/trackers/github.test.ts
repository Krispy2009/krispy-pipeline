import { describe, expect, it } from "vitest";
import type { LauncherEvent } from "../events.js";
import { FakeGitHub, ghComment, ghIssue, ghPull, ghSuite, SHA_A, SHA_B } from "../testing/fake-github.js";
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
      labels: ["agent:build"],
      comments: [
        { id: 10, authorId: HUMAN, body: "/approve" },
        { id: 11, authorId: 2002, body: "later" },
      ],
    });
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
      reviews: [{ id: 600, authorId: HUMAN, commitId: SHA_A, body: "ok" }],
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
