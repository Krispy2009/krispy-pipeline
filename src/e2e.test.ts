import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createActiveStore } from "./active.js";
import { projectSchema, type Project } from "./config.js";
import type { LauncherEvent } from "./events.js";
import type { TokenProvider } from "./github/token.js";
import { createLauncher, type Launcher } from "./launcher.js";
import { createLedger } from "./ledger.js";
import { createLogger } from "./log.js";
import type { Runner, RunRequest, RunResult } from "./runner.js";
import { LocalRunner } from "./runners/local.js";
import { removeWorktree } from "./runners/worktree.js";
import type { RunRecord } from "./state.js";
import { FAKE_MERGE_SHA, FakeGitHub, ghComment, ghIssue, ghPull, ghSuite, SHA_A } from "./testing/fake-github.js";
import { FakeSource } from "./testing/launcher-fakes.js";
import { makeRepoFixture, type RepoFixture } from "./testing/repo-fixture.js";
import { GitHubTracker } from "./trackers/github.js";

/**
 * One ticket from label to a merged PR: a fake GitHub, the real tracker, launcher, queue, ledger and
 * `LocalRunner`, and a fake `claude` that plays back what each command would have done. The run's effects on GitHub (the
 * plan comment, the PR, the review) are added to the fake by a thin wrapper when the run reports them, standing in for
 * the `gh` calls a real run makes. Events are delivered by hand, shaped like the polling source's.
 */

const FAKE_CLAUDE = fileURLToPath(new URL("./testing/fake-claude.mjs", import.meta.url));
const TOKEN = ["ghp", "FAKE" + "0".repeat(32)].join("_");
const REPO = "acme/widgets";
const HUMAN = 1001;
const PLAN = "p7-202612041906";
const SESSION = "11111111-2222-3333-4444-555555555555";
const AT = "2026-12-04T10:00:00Z";
const ALLOWED = ["Read", "Grep", "Bash(gh issue view:*)", "Bash(gh issue comment:*)", "Bash(git status:*)"];

const init = { type: "system", subtype: "init", session_id: SESSION };
const result = (text: string): unknown => ({ type: "result", is_error: false, result: text, session_id: SESSION });
const posted = (id: number, command: string, out: string): unknown[] => [
  { type: "assistant", message: { content: [{ type: "tool_use", id: `t${id}`, name: "Bash", input: { command } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${id}`, content: out }] } },
];

const scenario = {
  byPrompt: {
    "/pickup 7": {
      events: [
        init,
        ...posted(5001, "gh issue comment 7 --body-file plan.md", `https://github.com/${REPO}/issues/7#issuecomment-5001`),
        result(`Plan posted.\n<!-- krispy:plan id=${PLAN} -->`),
      ],
    },
    "/build 7": { events: [init, result("Opened the PR.\n<!-- krispy:result=pr pr=30 -->")] },
    "/review-pr 30 cap=5": {
      events: [
        init,
        ...posted(
          6001,
          "gh api repos/acme/widgets/pulls/30/reviews --input review.json",
          JSON.stringify({ id: 6001, html_url: `https://github.com/${REPO}/pull/30#pullrequestreview-6001` }),
        ),
        result(`Approved.\n<!-- krispy:verdict=approve sha=${SHA_A} -->`),
      ],
    },
  },
};

/** Runs the real `LocalRunner`, then makes GitHub look the way the run would have left it. */
class ScriptedRunner implements Runner {
  readonly requests: RunRequest[] = [];
  constructor(
    private readonly inner: LocalRunner,
    private readonly github: FakeGitHub,
  ) {}

  async run(request: RunRequest, signal: AbortSignal): Promise<RunResult> {
    this.requests.push(request);
    const outcome = await this.inner.run(request, signal);
    const repo = this.github.repo(REPO);
    if (request.command === "pickup" && outcome.marker?.kind === "result" && outcome.marker.value === "question") {
      repo.comments.push(ghComment(5001, REPO, 7, HUMAN, "Which name?\n\n<!-- krispy:result=question -->", AT));
    } else if (request.command === "pickup") {
      // A restarted plan run posts a second comment; the first run's ID is 5001.
      const id = request.answerCommentIds === undefined ? 5001 : 5003;
      repo.comments.push(ghComment(id, REPO, 7, HUMAN, `## Plan ${PLAN}\n\n<!-- krispy:plan id=${PLAN} -->`, AT));
    } else if (request.command === "build") {
      // `/build` opens a draft (ADR 0010: the launcher's merge step marks it ready).
      repo.pulls.push(ghPull(30, REPO, "krispy/7-widgets", SHA_A, HUMAN, true));
    } else if (request.command === "review") {
      repo.reviews[30] = [
        { id: 6001, user: { id: HUMAN, login: "someone" }, commit_id: SHA_A, body: `Approved.\n\n<!-- krispy:verdict=approve sha=${SHA_A} -->` },
      ];
      repo.checkSuites[SHA_A] = [ghSuite(1, 15368, "completed", "success", AT)];
    }
    return outcome;
  }
}

let fixture: RepoFixture;
let dir: string;
let launcher: Launcher | undefined;
let logs: string[];

beforeAll(() => {
  fixture = makeRepoFixture();
});
afterAll(() => fixture.cleanup());
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "krispy-e2e-"));
  logs = [];
  await writeFile(join(dir, "scenario.json"), JSON.stringify(scenario));
});
afterEach(async () => {
  await launcher?.stop();
  launcher = undefined;
  await rm(dir, { recursive: true, force: true });
  for (const ticket of [7]) await removeWorktree(fixture.workdir, ticket, { PATH: process.env.PATH ?? "" });
});

const labelled: LauncherEvent = {
  type: "labelled",
  repo: REPO,
  id: `labelled:7:agent:build:${AT}`,
  issue: 7,
  label: "agent:build",
  actorId: HUMAN,
  labelledAt: AT,
};

/** A launcher with the real tracker, queue, ledger and `LocalRunner`, on a fake GitHub with one open issue. */
async function startRig() {
  const github = new FakeGitHub();
  github.repo(REPO).issues.push(ghIssue(7, "Add widgets"));
  const project: Project = projectSchema.parse({
    id: "widgets",
    repo: REPO,
    auth: "byo-token",
    commandUserIds: [HUMAN],
    workdir: fixture.workdir,
    allowedTools: ALLOWED,
  });
  const tokens: TokenProvider = { getToken: async () => TOKEN };
  const local = new LocalRunner({
    tokens,
    claudeBin: FAKE_CLAUDE,
    checkOrigin: () => true,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: fixture.root,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      FAKE_CLAUDE_SCENARIO: join(dir, "scenario.json"),
      FAKE_CLAUDE_RECORD: join(dir, "record.json"),
    },
  });
  const runner = new ScriptedRunner(local, github);
  const source = new FakeSource();
  const ledger = createLedger(join(dir, "state", "runs.json"));
  launcher = createLauncher({
    sources: [source],
    tracker: new GitHubTracker(github),
    runner,
    ledger,
    active: createActiveStore(join(dir, "state", "active.json")),
    projects: [project],
    log: createLogger({ write: (line) => void logs.push(line) }),
  });
  await launcher.start();
  const done = async (command: RunRecord["command"]): Promise<RunRecord> => {
    let found: RunRecord | undefined;
    await vi.waitFor(async () => {
      found = (await ledger.load()).find((run) => run.command === command);
      expect(found).toBeDefined();
    }, { timeout: 15_000, interval: 50 });
    return found as RunRecord;
  };
  return { github, runner, source, ledger, done };
}

describe("end to end", () => {
  it("drives one ticket from label to merged", async () => {
    const { github, runner, source, ledger, done } = await startRig();

    // 1. The label starts /pickup, which posts the plan.
    await source.emit(labelled);
    const pickup = await done("pickup");
    expect(pickup).toMatchObject({ outcome: "done", commentIds: [5001], planId: PLAN, sessionId: SESSION });

    // 2. The human approves the plan.
    github.repo(REPO).comments.push(ghComment(5002, REPO, 7, HUMAN, `/approve ${PLAN}`, "2026-12-04T10:05:00Z"));
    await source.emit({
      type: "comment",
      repo: REPO,
      id: "comment:5002:2026-12-04T10:05:00Z",
      issue: 7,
      commentId: 5002,
      authorId: HUMAN,
      body: `/approve ${PLAN}`,
      updatedAt: "2026-12-04T10:05:00Z",
    });
    const build = await done("build");
    expect(build).toMatchObject({ outcome: "done", planId: PLAN, triggerCommentId: 5002 });
    expect(runner.requests.find((q) => q.command === "build")?.resumeSessionId).toBe(SESSION);

    // 3. The PR appears; the poller reports its head.
    await source.emit({ type: "pr-head-changed", repo: REPO, id: `head:30:${SHA_A}`, pr: 30, sha: SHA_A, authorId: HUMAN });
    const review = await done("review");
    expect(review).toMatchObject({ outcome: "done", commentIds: [6001], headSha: SHA_A });

    // 4. The approved review on green checks, with no open thread, merges the approved head. That is all it writes.
    const merge = await done("merge");
    expect(merge).toMatchObject({ outcome: "done", headSha: SHA_A, mergeCommitSha: FAKE_MERGE_SHA, commentIds: [] });
    expect(pickup.bodyHash).toMatch(/^[0-9a-f]{12}$/);
    expect(github.writes).toEqual([
      { path: "/graphql", body: { query: expect.stringContaining("markPullRequestReadyForReview"), variables: { id: "PR_node30" } } },
      { method: "PUT", path: `/repos/${REPO}/pulls/30/merge`, body: { sha: SHA_A, merge_method: "merge" } },
    ]);
    expect(github.repo(REPO).pulls[0]).toMatchObject({ state: "closed", merged: true, draft: false });
    expect(runner.requests.map((q) => q.command)).toEqual(["pickup", "build", "review"]);
    expect((await ledger.load()).map((run) => run.command)).toEqual(["pickup", "build", "review", "merge"]);
    expect(JSON.stringify(github.writes)).not.toContain("agent:ready");
    expect(logs.join("\n")).not.toContain(TOKEN);
  }, 60_000);

  it("a plan question asked after a refused command is answered with /answer (#165)", async () => {
    const refusals = [{ tool_name: "Bash", tool_use_id: "t9", tool_input: { command: "git ls-tree HEAD" } }];
    const asks = {
      events: [
        init,
        ...posted(5001, "gh issue comment 7 --body-file plan.md", `https://github.com/${REPO}/issues/7#issuecomment-5001`),
        { type: "result", is_error: false, result: "Which name?\n<!-- krispy:result=question -->", session_id: SESSION, permission_denials: refusals },
      ],
    };
    const plans = {
      events: [
        init,
        ...posted(5003, "gh issue comment 7 --body-file plan.md", `https://github.com/${REPO}/issues/7#issuecomment-5003`),
        result(`Plan posted.\n<!-- krispy:plan id=${PLAN} -->`),
      ],
    };
    await writeFile(join(dir, "scenario.json"), JSON.stringify({ byPrompt: { "/pickup 7": asks, "/pickup 7 answers=5002": plans } }));
    const { github, runner, source, ledger, done } = await startRig();

    await source.emit(labelled);
    const asked = await done("pickup");
    expect(asked).toMatchObject({ outcome: "question", commentIds: [5001] });
    expect(asked).not.toHaveProperty("failureCode");

    github.repo(REPO).comments.push(ghComment(5002, REPO, 7, HUMAN, "/answer the first name", "2026-12-04T10:05:00Z"));
    await source.emit({
      type: "comment",
      repo: REPO,
      id: "comment:5002:2026-12-04T10:05:00Z",
      issue: 7,
      commentId: 5002,
      authorId: HUMAN,
      body: "/answer the first name",
      updatedAt: "2026-12-04T10:05:00Z",
    });
    await vi.waitFor(async () => {
      expect((await ledger.load()).filter((run) => run.command === "pickup")).toHaveLength(2);
    }, { timeout: 15_000, interval: 50 });

    expect(runner.requests.map((q) => [q.command, q.answerCommentIds])).toEqual([
      ["pickup", undefined],
      ["pickup", [5002]],
    ]);
    expect((await ledger.load()).map((run) => [run.command, run.outcome])).toEqual([
      ["pickup", "question"],
      ["pickup", "done"],
    ]);
    // No hand-back and no reply: the launcher wrote nothing to GitHub itself.
    expect(github.writes).toEqual([]);
  }, 60_000);
});
