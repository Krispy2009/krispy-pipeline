import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { projectSchema, type Project } from "../config.js";
import { TokenUnavailableError, type TokenProvider } from "../github/token.js";
import { failureCodeOf, type RunRequest } from "../runner.js";
import type { ProcessRef } from "../state.js";
import { git, makeRepoFixture, type RepoFixture } from "../testing/repo-fixture.js";
import { bashRuleMatches } from "../testing/tool-rules.js";
import {
  allowsChecksLog,
  CHECKS_LOG_RULE,
  deniedToolsFor,
  DENIED_TOOLS,
  LocalRunner,
  REVIEW_ONLY_TOOLS,
  RunnerConfigError,
  SYNC_MERGE_RULE,
  validateAllowedTools,
  type LocalRunnerOptions,
} from "./local.js";
import { withCloneLock } from "./clone-lock.js";
import { olderPath, SAVED_COPY, SAVED_DIR, SAVED_OLDER_COPY, SAVED_WORK_DAYS, savedPath } from "./saved.js";
import { removeWorktree, worktreePath } from "./worktree.js";

const FAKE_CLAUDE = fileURLToPath(new URL("../testing/fake-claude.mjs", import.meta.url));
// Built at run time: a token-shaped literal in the source is what gitleaks looks for (the CI self-test does the same).
const TOKEN = ["ghp", "FAKE" + "0".repeat(32)].join("_");
const PLAN = "p12-202611290648";
const ALLOWED = ["Read", "Grep", "Bash(gh issue view:*)", "Bash(gh issue comment:*)", "Bash(git status:*)"];
const SHA = "a".repeat(40);

interface Scenario {
  git?: readonly (readonly string[])[];
  events?: readonly unknown[];
  exitCode?: number;
  hang?: boolean;
  spawnChild?: boolean;
  ignoreSigterm?: boolean;
  stderr?: string;
  printToken?: boolean;
  /** Files the run writes in its working directory (null deletes one), as text or as bytes. */
  files?: { [path: string]: string | null };
  binary?: { [path: string]: number[] };
  /** Paths whose text goes into the record. */
  read?: string[];
}
interface Record {
  /** The lines of `git status --porcelain -uall` as the run started. */
  status: string[] | null;
  contents: { [path: string]: string | null };
  argv: string[];
  upstream: string | null;
  cwd: string;
  branch: string | null;
  head: string | null;
  hasToken: boolean;
  tokenSha256: string | null;
  tokenVars: string[];
  pid: number;
  childPid: number | null;
}

const init = { type: "system", subtype: "init", session_id: "11111111-2222-3333-4444-555555555555" };
const result = (text: string, extra: object = {}): unknown => ({ type: "result", is_error: false, result: text, session_id: "11111111-2222-3333-4444-555555555555", ...extra });
const planText = `Plan posted.\n<!-- krispy:plan id=${PLAN} -->`;
const posted = (id: number, command = "gh issue comment 12 --body-file plan.md", out = `https://github.com/acme/widgets/issues/12#issuecomment-${id}`): unknown[] => [
  { type: "assistant", message: { content: [{ type: "tool_use", id: `t${id}`, name: "Bash", input: { command } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${id}`, content: out }] } },
];

const tokens: TokenProvider = { getToken: async () => TOKEN };

// One repository for the whole file: making one costs about a second. Each test starts from the same state because
// afterEach removes the worktrees and branches a run leaves, and the scenario and record files are deleted.
let repo: RepoFixture;
let scenarioPath: string;
let recordPath: string;
let logs: string[];

beforeAll(() => {
  repo = makeRepoFixture();
  scenarioPath = join(repo.root, "scenario.json");
  recordPath = join(repo.root, "record.json");
});
afterAll(() => repo.cleanup());
beforeEach(() => {
  logs = [];
  rmSync(recordPath, { force: true });
});
afterEach(async () => {
  for (const ticket of [12, 13]) await removeWorktree(repo.workdir, ticket, { PATH: process.env.PATH ?? "" });
  // Edits a run left when it asked a question (#77) outlive its worktree, so each test starts without any.
  rmSync(join(repo.workdir, SAVED_DIR), { recursive: true, force: true });
});

function scenario(value: Scenario): void {
  writeFileSync(scenarioPath, JSON.stringify(value));
}
const seen = (): Record => JSON.parse(readFileSync(recordPath, "utf8")) as Record;

function project(over: object = {}): Project {
  return projectSchema.parse({
    id: "widgets",
    repo: "acme/widgets",
    workdir: repo.workdir,
    commandUserIds: [1001],
    reviewerBotUserId: 2002,
    allowedTools: ALLOWED,
    ...over,
  });
}

function runner(over: Partial<LocalRunnerOptions> = {}): LocalRunner {
  return new LocalRunner({
    tokens,
    claudeBin: FAKE_CLAUDE,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: repo.root,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      FAKE_CLAUDE_SCENARIO: scenarioPath,
      FAKE_CLAUDE_RECORD: recordPath,
      // Variables a run must never inherit.
      GITHUB_TOKEN: "inherited-secret",
      GH_HOST: "evil.example",
      GH_ENTERPRISE_TOKEN: "inherited-enterprise-secret",
    },
    checkOrigin: () => true,
    timeoutMs: 20_000,
    killGraceMs: 300,
    log: (message) => logs.push(message),
    ...over,
  });
}

const pickup = (over: Partial<RunRequest> = {}): RunRequest => ({ project: project(), ticket: 12, command: "pickup", branch: { kind: "new" }, ...over });
const build = (over: Partial<RunRequest> = {}): RunRequest => pickup({ command: "build", ...over });
const review = (over: Partial<RunRequest> = {}): RunRequest => pickup({ command: "review", pr: 32, ...over });
const fix = (over: Partial<RunRequest> = {}): RunRequest => pickup({ command: "fix", pr: 32, branch: { kind: "existing", name: "krispy/12-widgets" }, ...over });
const live = (pid: number | null): boolean => {
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const never = new AbortController().signal;
async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("LocalRunner", () => {
  it("runs /pickup and reports the plan, the session and the comment it posted", async () => {
    scenario({ events: [init, ...posted(555), result(planText)] });
    const outcome = await runner().run(pickup(), never);
    expect(outcome).toMatchObject({
      outcome: "done",
      marker: { kind: "plan", id: PLAN },
      sessionId: "11111111-2222-3333-4444-555555555555",
      commentIds: [555],
    });
    expect(outcome.durationMs).toBeGreaterThanOrEqual(0);
    const ran = seen();
    expect(ran.argv.slice(0, 2)).toEqual(["-p", "/pickup 12"]);
    expect(ran.argv).toEqual(expect.arrayContaining(["--output-format", "stream-json", "--verbose", "--permission-mode", "dontAsk"]));
  });

  describe("a project's preview hint (#96)", () => {
    const HINT = ".krispy/preview.json";
    const preview = {
      web: { chromium: "/usr/bin/chromium", screens: [{ name: "Home", path: "/" }] },
      nativeAreas: [{ name: "Maps", paths: ["src/maps/**"] }],
    };

    it("tells a pickup and a build that the project has a preview, by names only, and keeps it out of git", async () => {
      for (const command of ["pickup", "build"] as const) {
        scenario({ events: [init, result(command === "pickup" ? planText : "PR\n<!-- krispy:result=pr pr=32 -->")], read: [HINT] });
        await runner().run({ ...pickup({ project: project({ preview }) }), command }, never);
        const ran = seen();
        expect(JSON.parse(ran.contents[HINT] ?? "null")).toEqual({ screens: ["Home"], nativeAreas: ["Maps"], phoneUpdate: false });
        expect(ran.status?.some((line) => line.includes(".krispy"))).toBe(false);
        await removeWorktree(repo.workdir, 12, { PATH: process.env.PATH ?? "" });
      }
    });

    it("tells a project without a preview block nothing, so its run is exactly as before", async () => {
      scenario({ events: [init, result(planText)], read: [HINT] });
      await runner().run(pickup(), never);
      expect(seen().contents[HINT]).toBeNull();
    });

    it("tells a review nothing", async () => {
      scenario({ events: [init, result("ok")], read: [HINT] });
      await runner().run(review({ project: project({ preview }) }), never);
      expect(seen().contents[HINT]).toBeNull();
    });
  });

  describe("the project's tool rules for a pickup (#103)", () => {
    const FILE = ".krispy/allowed-tools.txt";

    it("gives a pickup the allow and deny rules, and nothing else", async () => {
      scenario({ events: [init, result(planText)], read: [FILE] });
      await runner().run(pickup(), never);
      const ran = seen();
      const lines = (ran.contents[FILE] ?? "").split("\n");
      expect(lines.pop()).toBe("");
      expect(lines).toEqual([...ALLOWED.map((rule) => `allow ${rule}`), ...deniedToolsFor("build").map((rule) => `deny ${rule}`)]);
      expect(ran.contents[FILE]).not.toContain(TOKEN);
      expect(ran.contents[FILE]).not.toContain(repo.workdir);
      // Kept out of git, like the preview hint.
      expect(ran.status?.some((line) => line.includes(".krispy"))).toBe(false);
    });

    it("gives a build, a review and a fix no file", async () => {
      for (const make of [build, review, fix]) {
        scenario({ events: [init, result("PR\n<!-- krispy:result=pr pr=32 -->")], read: [FILE] });
        await runner().run(make(), never);
        expect(seen().contents[FILE]).toBeNull();
        await removeWorktree(repo.workdir, 12, { PATH: process.env.PATH ?? "" });
      }
    });
  });

  it("passes the run's cost through", async () => {
    const usage = { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: 9000, cache_creation_input_tokens: 300 };
    scenario({ events: [init, result(planText, { total_cost_usd: 0.42, num_turns: 11, usage })] });
    const outcome = await runner().run(pickup(), never);
    expect(outcome).toMatchObject({
      outcome: "done",
      costUsd: 0.42,
      numTurns: 11,
      tokens: { input: 120, output: 45, cacheRead: 9000, cacheWrite: 300 },
    });
  });

  it("a run that reported no cost has none: unknown, not zero", async () => {
    scenario({ events: [init, result(planText)] });
    const outcome = await runner().run(pickup(), never);
    expect(outcome.outcome).toBe("done");
    for (const key of ["costUsd", "numTurns", "tokens"]) expect(outcome).not.toHaveProperty(key);
  });

  it("a run that timed out before a result has no cost", async () => {
    scenario({ events: [init], hang: true });
    const outcome = await runner({ timeoutMs: 400 }).run(pickup(), never);
    expect(outcome.outcome).toBe("timeout");
    for (const key of ["costUsd", "numTurns", "tokens"]) expect(outcome).not.toHaveProperty(key);
  });

  it("starts a pickup on a fresh branch from the default branch", async () => {
    scenario({ events: [init, result(planText)] });
    await runner().run(pickup(), never);
    const ran = seen();
    expect(realpathSync(join(ran.cwd, "..", "..", ".."))).toBe(realpathSync(repo.workdir));
    expect(ran.cwd.endsWith(".krispy/worktrees/issue-12")).toBe(true);
    expect(ran.branch).toBe("krispy-run/12");
    expect(ran.head).toBe(repo.trunkSha);
  });

  it.each([
    ["build", build, "/build 12", `PR opened.\n<!-- krispy:result=pr pr=32 -->`],
    ["review", review, "/review-pr 32 cap=5", `Verdict.\n<!-- krispy:verdict=approve sha=${SHA} -->`],
    ["fix", fix, "/fix-review 32 cap=5", "Fixed everything."],
  ])("runs /%s with the right prompt and finishes", async (_name, make, prompt, text) => {
    scenario({ events: [init, result(text)] });
    const outcome = await runner().run(make(), never);
    expect(outcome.outcome).toBe("done");
    expect(seen().argv[1]).toBe(prompt);
  });

  describe("the review cap in the prompt (#121)", () => {
    const prompt = async (request: RunRequest): Promise<string | undefined> => {
      scenario({ events: [init, result("Done.")] });
      await runner().run(request, never);
      const sent = seen().argv[1];
      await removeWorktree(repo.workdir, 12, { PATH: process.env.PATH ?? "" });
      return sent;
    };

    it("gives a review and a fix the project's maxPrRounds: 3 as cap=3", async () => {
      const three = project({ limits: { maxPrRounds: 3 } });
      expect(await prompt(review({ project: three }))).toBe("/review-pr 32 cap=3");
      expect(await prompt(fix({ project: three }))).toBe("/fix-review 32 cap=3");
    });

    it("gives no cap to a pickup or a build", async () => {
      const three = project({ limits: { maxPrRounds: 3 } });
      expect(await prompt(pickup({ project: three }))).toBe("/pickup 12");
      expect(await prompt(build({ project: three }))).toBe("/build 12");
    });
  });

  describe("the model each step is started on (#119)", () => {
    const withSync = [...ALLOWED, SYNC_MERGE_RULE];
    const sync = (models?: object): RunRequest => ({
      ...fix(),
      command: "sync",
      project: project({ allowedTools: withSync, ...(models === undefined ? {} : { models }) }),
    });
    const text = (command: string): string => (command === "pickup" ? planText : command === "build" ? "PR opened.\n<!-- krispy:result=pr pr=32 -->" : "Done.");
    const make = (command: "pickup" | "build" | "fix" | "sync", models?: object): RunRequest => {
      if (command === "sync") return sync(models);
      const base = { pickup, build, fix }[command];
      return base({ project: project(models === undefined ? {} : { models }) });
    };
    /** The value after `--model`, which must appear exactly once. */
    const modelArg = (argv: string[]): string | undefined => {
      expect(argv.filter((arg) => arg === "--model")).toHaveLength(1);
      return argv[argv.indexOf("--model") + 1];
    };

    it.each([
      ["pickup", "opus"],
      ["build", "sonnet"],
      ["fix", "sonnet"],
      ["sync", "sonnet"],
    ] as const)("starts a %s on the default, %s, when the project names none", async (command, expected) => {
      scenario({ events: [init, result(text(command))] });
      const outcome = await runner().run(make(command), never);
      expect(modelArg(seen().argv)).toBe(expected);
      expect(outcome.model).toBe(expected);
    });

    it.each(["pickup", "build", "fix", "sync"] as const)("starts a %s on the project's own model", async (command) => {
      scenario({ events: [init, result(text(command))] });
      const outcome = await runner().run(make(command, { [command]: "claude-opus-5-5" }), never);
      expect(modelArg(seen().argv)).toBe("claude-opus-5-5");
      expect(outcome.model).toBe("claude-opus-5-5");
    });

    it("uses each step's own key: naming one step changes no other", async () => {
      scenario({ events: [init, result(text("build"))] });
      await runner().run(make("build", { pickup: "haiku", fix: "haiku", sync: "haiku", review: "haiku" }), never);
      expect(modelArg(seen().argv)).toBe("sonnet");
    });

    it("keeps --model on a build that continues its pickup's session, on its own model", async () => {
      scenario({ events: [init, result(text("build"))] });
      await runner().run(build({ project: project({ models: { build: "opus" } }), resumeSessionId: "11111111-2222-3333-4444-555555555555" }), never);
      const { argv } = seen();
      expect(modelArg(argv)).toBe("opus");
      expect(argv).toContain("--resume");
    });

    it("starts a review's own run on the relay model, and puts nothing about a model in the prompt when the project sets none", async () => {
      scenario({ events: [init, result(`Verdict.\n<!-- krispy:verdict=approve sha=${SHA} -->`)] });
      const outcome = await runner().run(review(), never);
      const { argv } = seen();
      expect(modelArg(argv)).toBe("sonnet");
      expect(argv[argv.indexOf("-p") + 1]).toBe("/review-pr 32 cap=5");
      // The reviewer helper runs on its own default, opus, and that is what the run record says.
      expect(outcome.model).toBe("opus");
    });

    it("puts model=<value> in a review's prompt only when the project sets models.review, and still starts the outer run on the relay model", async () => {
      scenario({ events: [init, result(`Verdict.\n<!-- krispy:verdict=approve sha=${SHA} -->`)] });
      const outcome = await runner().run(review({ project: project({ models: { review: "sonnet" } }) }), never);
      const { argv } = seen();
      expect(argv[argv.indexOf("-p") + 1]).toBe("/review-pr 32 cap=5 model=sonnet");
      expect(modelArg(argv)).toBe("sonnet");
      expect(outcome.model).toBe("sonnet");
      await removeWorktree(repo.workdir, 12, { PATH: process.env.PATH ?? "" });
      scenario({ events: [init, result(`Verdict.\n<!-- krispy:verdict=approve sha=${SHA} -->`)] });
      await runner().run(review({ project: project({ models: { build: "opus" } }) }), never);
      expect(seen().argv[seen().argv.indexOf("-p") + 1]).toBe("/review-pr 32 cap=5");
    });

    it("never puts model= in the prompt of any other step", async () => {
      for (const command of ["pickup", "build"] as const) {
        scenario({ events: [init, result(text(command))] });
        await runner().run(make(command, { review: "haiku" }), never);
        const { argv } = seen();
        expect(argv[argv.indexOf("-p") + 1]).not.toContain("model=");
        await removeWorktree(repo.workdir, 12, { PATH: process.env.PATH ?? "" });
      }
    });
  });

  it("works a fix on the PR's head branch itself, tracking it on origin", async () => {
    scenario({ events: [init, result("Fixed.")] });
    await runner().run(fix(), never);
    const ran = seen();
    expect(ran.branch).toBe("krispy/12-widgets");
    expect(ran.upstream).toBe("origin/krispy/12-widgets");
    expect(ran.head).toBe(repo.prSha);
    expect(ran.head).not.toBe(repo.trunkSha);
  });

  it("removes the PR branch it made once the fix run is done, and keeps it while the worktree is kept", async () => {
    scenario({ events: [init, result("Fixed.")] });
    await runner().run(fix(), never);
    expect(git(repo.workdir, "branch", "--list", "krispy/12-widgets")).toBe("");
    scenario({ events: [init], exitCode: 1 });
    await runner().run(fix(), never);
    expect(git(repo.workdir, "branch", "--list", "krispy/12-widgets")).toContain("krispy/12-widgets");
    scenario({ events: [init, result("Fixed.")] });
    expect((await runner().run(fix(), never)).outcome).toBe("done");
    expect(git(repo.workdir, "branch", "--list", "krispy/12-widgets")).toBe("");
  });

  it("won't take over a PR branch that already exists in the clone, whether or not it is checked out", async () => {
    scenario({ events: [init, result("Fixed.")] });
    git(repo.workdir, "branch", "krispy/12-widgets", "origin/krispy/12-widgets");
    try {
      const outcome = await runner().run(fix(), never);
      expect(outcome.outcome).toBe("failed");
      expect(existsSync(recordPath)).toBe(false);
      expect(logs.join("\n")).toMatch(/already has a local branch krispy\/12-widgets/);
      git(repo.workdir, "switch", "krispy/12-widgets");
      expect((await runner().run(fix(), never)).outcome).toBe("failed");
      expect(git(repo.workdir, "branch", "--show-current")).toBe("krispy/12-widgets");
    } finally {
      git(repo.workdir, "switch", "trunk");
      git(repo.workdir, "branch", "-D", "krispy/12-widgets");
    }
  });

  describe("the worktree", () => {
    it.each([
      ["done", { events: [init, result(planText)] }],
      ["timeout", { events: [init], hang: true }],
    ] as const)("is removed after a run that ends %s", async (name, shape) => {
      scenario(shape);
      const outcome = await runner({ timeoutMs: name === "timeout" ? 400 : 20_000 }).run(pickup(), never);
      expect(outcome.outcome).toBe(name);
      expect(existsSync(worktreePath(repo.workdir, 12))).toBe(false);
      expect(git(repo.workdir, "branch", "--list", "krispy-run/12")).toBe("");
    });

    it("is removed after a cancelled run", async () => {
      scenario({ events: [init], hang: true });
      const controller = new AbortController();
      const running = runner().run(pickup(), controller.signal);
      await until(() => existsSync(recordPath));
      controller.abort();
      expect((await running).outcome).toBe("cancelled");
      expect(existsSync(worktreePath(repo.workdir, 12))).toBe(false);
    });

    it("is kept after a question", async () => {
      scenario({ events: [init, result("Which one?\n<!-- krispy:result=question -->")] });
      const outcome = await runner().run(pickup(), never);
      expect(outcome).toMatchObject({ outcome: "question", marker: { kind: "result", value: "question" } });
      expect(existsSync(worktreePath(repo.workdir, 12))).toBe(true);
    });

    it("is kept after a failure", async () => {
      scenario({ events: [init], exitCode: 1, stderr: "something broke\n" });
      expect((await runner().run(pickup(), never)).outcome).toBe("failed");
      expect(existsSync(worktreePath(repo.workdir, 12))).toBe(true);
      expect(logs.join("\n")).toContain("something broke");
    });

    it("is replaced by the next run of the same ticket", async () => {
      scenario({ events: [init], exitCode: 1 });
      await runner().run(pickup(), never);
      writeFileSync(join(worktreePath(repo.workdir, 12), "leftover.txt"), "x");
      scenario({ events: [init, result(planText)] });
      expect((await runner().run(pickup(), never)).outcome).toBe("done");
    });
  });

  describe("a branch the run created (#60)", () => {
    const NAME = "krispy/13-gears";
    const commit = ["commit", "--allow-empty", "-m", "gears"];
    const push = ["push", "-u", "origin", "HEAD"];
    const prOpened = result("PR opened.\n<!-- krispy:result=pr pr=33 -->");
    const build13 = (): RunRequest => build({ ticket: 13 });
    const fix13 = (): RunRequest => fix({ ticket: 13, pr: 33, branch: { kind: "existing", name: NAME } });
    const branches = (): string[] => git(repo.workdir, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads").split("\n");

    // The shared afterEach removes worktrees; these also leave a branch on origin, and some keep one in the clone.
    afterEach(() => {
      rmSync(worktreePath(repo.workdir, 13), { recursive: true, force: true });
      git(repo.workdir, "worktree", "prune");
      for (const name of branches().filter((branch) => branch !== "trunk")) git(repo.workdir, "branch", "-D", name);
      for (const name of [NAME, "mine"]) {
        try {
          git(repo.workdir, "push", "origin", "--delete", name);
        } catch {
          // Not every test pushes one.
        }
      }
    });

    it("a build that pushes its PR branch, then a fix on that branch in the same clone, works at the PR's head", async () => {
      scenario({ git: [["switch", "-c", NAME], commit, push], events: [init, prOpened] });
      expect((await runner().run(build13(), never)).outcome).toBe("done");
      const head = git(repo.origin, "rev-parse", NAME);
      expect(head).not.toBe(repo.trunkSha);
      expect(branches()).toEqual(["trunk"]);

      scenario({ events: [init, result("Fixed.")] });
      expect((await runner().run(fix13(), never)).outcome).toBe("done");
      expect(seen()).toMatchObject({ branch: NAME, head, upstream: `origin/${NAME}` });
      expect(logs).toEqual([]);
    });

    it("is kept, and the log says so, when it has commits that aren't on origin", async () => {
      scenario({ git: [["switch", "-c", NAME], commit, push, commit], events: [init, prOpened] });
      await runner().run(build13(), never);
      expect(branches()).toEqual([NAME, "trunk"]);
      expect(logs).toEqual([expect.stringMatching(/kept the local branch krispy\/13-gears .*commits that aren't on origin/)]);
    });

    it("is kept, and the log says so, when origin has no such branch to check against", async () => {
      scenario({ git: [["switch", "-c", NAME], commit], events: [init, prOpened] });
      await runner().run(build13(), never);
      expect(branches()).toContain(NAME);
      expect(logs).toEqual([expect.stringMatching(/kept the local branch .*couldn't be checked against origin/)]);
    });

    it("a local branch that was there before the run is kept, though the run switched to it and it is pushed", async () => {
      git(repo.workdir, "branch", "mine");
      git(repo.workdir, "push", "origin", "mine");
      scenario({ git: [["switch", "mine"]], events: [init, prOpened] });
      await runner().run(build13(), never);
      expect(branches()).toEqual(["mine", "trunk"]);
    });

    it.each([
      ["asked a question", { events: [init, result("Which?\n<!-- krispy:result=question -->")] }, "question"],
      ["failed", { exitCode: 1 }, "failed"],
    ])("after a build that %s, the next run removes its branch if it is fully pushed", async (_name, end, outcome) => {
      scenario({ git: [["switch", "-c", NAME], commit, push], ...end });
      expect((await runner().run(build13(), never)).outcome).toBe(outcome);
      expect(branches()).toContain(NAME);

      scenario({ events: [init, result("Fixed.")] });
      expect((await runner().run(fix13(), never)).outcome).toBe("done");
      expect(branches()).toEqual(["trunk"]);
    });

    it("after a build that failed, the next run keeps its branch if it isn't fully pushed", async () => {
      scenario({ git: [["switch", "-c", NAME], commit, push, commit], exitCode: 1 });
      await runner().run(build13(), never);
      const tip = git(repo.workdir, "rev-parse", NAME);

      scenario({ events: [init, result("Fixed.")] });
      expect((await runner().run(fix13(), never)).outcome).toBe("failed");
      expect(git(repo.workdir, "rev-parse", NAME)).toBe(tip);
    });

    it("a branch a person makes in a kept worktree is not deleted by the next run", async () => {
      scenario({ git: [["switch", "-c", NAME], commit, push], exitCode: 1 });
      await runner().run(build13(), never);
      const kept = worktreePath(repo.workdir, 13);
      git(kept, "switch", "-c", "mine");
      git(kept, "push", "origin", "mine");

      scenario({ events: [init, result(planText)] });
      await runner().run(pickup({ ticket: 13 }), never);
      expect(branches()).toEqual(["mine", "trunk"]);
    });
  });

  describe("outcomes", () => {
    it.each([
      ["blocked", "Not ready.\n<!-- krispy:result=blocked -->"],
      ["question", "Which one?\n<!-- krispy:result=question -->"],
    ])("a run that ends with result=%s is a question, for any command", async (_name, text) => {
      for (const request of [pickup(), build(), review(), fix()]) {
        scenario({ events: [init, result(text)] });
        expect((await runner().run(request, never)).outcome).toBe("question");
      }
    });

    it.each([
      ["a pickup with no plan marker", pickup, { events: [init, result("I did stuff.")] }],
      ["a build with no PR marker", build, { events: [init, result(planText)] }],
      ["a nonzero exit", pickup, { events: [init, result(planText)], exitCode: 2 }],
      ["an error result", pickup, { events: [init, result(planText, { is_error: true })] }],
      ["no result event", pickup, { events: [init] }],
      ["a crash before any output", review, { exitCode: 1 }],
    ] as const)("%s is failed", async (_name, make, shape) => {
      scenario(shape);
      expect((await runner().run(make(), never)).outcome).toBe("failed");
    });

    describe("a usage limit (#54)", () => {
      const limitMessage = "You've hit your weekly limit · resets 10pm";

      it("gives a failed run whose final message is the limit message from #53 the usage-limit code, and passes on only the code", async () => {
        scenario({ events: [init, result(limitMessage, { is_error: true })], exitCode: 1 });
        const outcome = await runner().run(build(), never);
        expect(outcome).toMatchObject({ outcome: "failed", failureCode: "usage-limit" });
        expect(JSON.stringify(outcome)).not.toContain("weekly");
        expect(JSON.stringify(outcome)).not.toContain("10pm");
      });

      it("doesn't give it to a run that failed for another reason", async () => {
        scenario({ events: [init, result("API Error: 500 Internal server error", { is_error: true })], exitCode: 1 });
        expect(await runner().run(build(), never)).toMatchObject({ failureCode: "crashed" });
      });

      it("doesn't give it to a run with no final message", async () => {
        scenario({ events: [init], exitCode: 1 });
        expect(await runner().run(build(), never)).toMatchObject({ failureCode: "crashed" });
      });

      it("doesn't give it to a run that finished, even if its message says so", async () => {
        scenario({ events: [init, result(`${limitMessage}\n${planText}`)] });
        expect(await runner().run(pickup(), never)).toMatchObject({ outcome: "done" });
        expect(await runner().run(pickup(), never)).not.toHaveProperty("failureCode");
      });
    });

    describe("why a run failed (#74)", () => {
      it("a program that can't be started is could-not-start", async () => {
        const outcome = await runner({ claudeBin: join(repo.root, "no-such-claude") }).run(pickup(), never);
        expect(outcome).toMatchObject({ outcome: "failed", failureCode: "could-not-start" });
      });

      it.each([
        ["a nonzero exit", { events: [init, result(planText)], exitCode: 2 }],
        ["an error result", { events: [init, result(planText, { is_error: true })] }],
        ["no result event", { events: [init] }],
        ["a crash before any output", { exitCode: 1 }],
      ] as const)("%s is crashed", async (_name, shape) => {
        scenario(shape);
        expect(await runner().run(pickup(), never)).toMatchObject({ outcome: "failed", failureCode: "crashed" });
      });

      it.each([
        ["a pickup with no plan marker", pickup, { events: [init, result("I did stuff.")] }],
        ["a build with no PR marker", build, { events: [init, result(planText)] }],
      ] as const)("%s ended cleanly, so it is no-result", async (_name, make, shape) => {
        scenario(shape);
        expect(await runner().run(make(), never)).toMatchObject({ outcome: "failed", failureCode: "no-result" });
      });

      it("the usage limit wins over the other reasons for the same failure", async () => {
        scenario({ events: [init, result("You've hit your weekly limit · resets 10pm", { is_error: true })], exitCode: 1 });
        expect(await runner().run(pickup(), never)).toMatchObject({ failureCode: "usage-limit" });
      });

      it.each([
        ["done", pickup, { events: [init, result(planText)] }],
        ["question", pickup, { events: [init, result("Which?\n<!-- krispy:result=question -->")] }],
        ["a review that posts no verdict", review, { events: [init, result("capped: 3 of 3 used")] }],
      ] as const)("a run that ends %s has no code", async (_name, make, shape) => {
        scenario(shape);
        expect(await runner().run(make(), never)).not.toHaveProperty("failureCode");
      });

      it("a timeout and a cancelled run have no code: their outcome is the reason", async () => {
        scenario({ events: [init], hang: true });
        expect(await runner({ timeoutMs: 400 }).run(pickup(), never)).not.toHaveProperty("failureCode");
        scenario({ events: [init, result(planText)] });
        expect(await runner().run(pickup(), AbortSignal.abort())).not.toHaveProperty("failureCode");
      });

      it("a refused PR branch is branch-in-the-way, with real git, and starts nothing", async () => {
        scenario({ events: [init, result("Fixed.")] });
        git(repo.workdir, "branch", "krispy/12-widgets", "origin/krispy/12-widgets");
        try {
          const outcome = await runner().run(fix(), never);
          expect(outcome).toMatchObject({ outcome: "failed", failureCode: "branch-in-the-way" });
          expect(existsSync(recordPath)).toBe(false);
        } finally {
          git(repo.workdir, "branch", "-D", "krispy/12-widgets");
        }
      });

      it("a worktree that can't be prepared for another reason is workspace, with real git", async () => {
        scenario({ events: [init, result("Fixed.")] });
        // The PR's branch isn't on origin, so fetching it into a worktree fails.
        const outcome = await runner().run(fix({ branch: { kind: "existing", name: "krispy/99-missing" } }), never);
        expect(outcome).toMatchObject({ outcome: "failed", failureCode: "workspace" });
        expect(existsSync(recordPath)).toBe(false);
      });

      it("a branch name git wouldn't accept is workspace too", async () => {
        scenario({ events: [init, result("Fixed.")] });
        const outcome = await runner().run(fix({ branch: { kind: "existing", name: "-bad" } }), never);
        expect(outcome).toMatchObject({ outcome: "failed", failureCode: "workspace" });
      });

      it("an error thrown for a bad setting carries the setup code, and a missing token the no-token code", async () => {
        const bad = await runner().run(pickup({ project: project({ allowedTools: [] }) }), never).catch((e: unknown) => e);
        expect(bad).toBeInstanceOf(RunnerConfigError);
        expect(failureCodeOf(bad)).toBe("setup");
        const failing: TokenProvider = { getToken: async () => Promise.reject(new TokenUnavailableError()) };
        const noToken = await runner({ tokens: failing }).run(pickup({ ticket: 13 }), never).catch((e: unknown) => e);
        expect(failureCodeOf(noToken)).toBe("no-token");
      });

      it("a result holds the code and nothing else about why: no message, path or stderr", async () => {
        scenario({ events: [init, result("PLANTED-FINAL /home/someone/PLANTED-PATH", { is_error: true })], exitCode: 1, stderr: "PLANTED-STDERR\n" });
        const outcome = await runner().run(pickup(), never);
        expect(outcome).toMatchObject({ failureCode: "crashed" });
        expect(JSON.stringify(outcome)).not.toMatch(/PLANTED|\/home\//);
      });

      it("the log line for a worktree failure says what git reported, since the comment sends people there", async () => {
        scenario({ events: [init, result("Fixed.")] });
        await runner().run(fix({ branch: { kind: "existing", name: "krispy/99-missing" } }), never);
        expect(logs.join("\n")).toMatch(/could not prepare a worktree: git /);
      });
    });

    describe("a refused command (#104)", () => {
      const REFUSED = { permission_denials: [{ tool_name: "Bash", tool_use_id: "t9", tool_input: { command: "pnpm install --frozen-lockfile" } }] };
      const refusedResult = (text: string, extra: object = {}): unknown => result(text, { ...REFUSED, ...extra });
      const BUILT = "PR opened.\n<!-- krispy:result=pr pr=32 -->";

      it.each([
        ["a question", build, "Can I run it?\n<!-- krispy:result=question -->", {}],
        ["a blocked ticket", pickup, "Not ready.\n<!-- krispy:result=blocked -->", {}],
        ["a pickup with no plan marker", pickup, "I could not.", {}],
        ["a build with no PR marker", build, planText, {}],
        ["an error result", build, BUILT, { is_error: true }],
      ] as const)("%s after a refusal is failed with tool-refused", async (_name, make, text, extra) => {
        scenario({ events: [init, refusedResult(text, extra)] });
        const outcome = await runner().run(make(), never);
        expect(outcome).toMatchObject({ outcome: "failed", failureCode: "tool-refused" });
      });

      const ASKS = "Which name?\n<!-- krispy:result=question -->";

      it("a pickup that asks a question after a refusal stays a question (#165)", async () => {
        scenario({ events: [init, refusedResult(ASKS)] });
        const outcome = await runner().run(pickup(), never);
        expect(outcome).toMatchObject({ outcome: "question", marker: { kind: "result", value: "question" } });
        expect(outcome).not.toHaveProperty("failureCode");
        expect(JSON.stringify(outcome)).not.toContain("pnpm install");
      });

      it.each([
        ["an error result", { events: [init, refusedResult(ASKS, { is_error: true })] }],
        ["a nonzero exit", { events: [init, refusedResult(ASKS)], exitCode: 2 }],
      ] as const)("a pickup with a question marker and %s is still tool-refused (#165)", async (_name, shape) => {
        scenario(shape);
        expect(await runner().run(pickup(), never)).toMatchObject({ outcome: "failed", failureCode: "tool-refused" });
      });

      it.each([
        ["build", build],
        ["fix", fix],
        ["review", review],
        ["sync", (): RunRequest => ({ ...fix(), command: "sync" })],
      ] as const)("a %s that asks a question after a refusal is still tool-refused (#165)", async (_name, make) => {
        scenario({ events: [init, refusedResult(ASKS)] });
        const request = make();
        const allowed = [...request.project.allowedTools, SYNC_MERGE_RULE];
        const outcome = await runner().run({ ...request, project: { ...request.project, allowedTools: allowed } }, never);
        expect(outcome).toMatchObject({ outcome: "failed", failureCode: "tool-refused" });
      });

      it("logs the refused command, redacted, when the run ends as a question (#165)", async () => {
        const command = `curl -H "Authorization: token ${TOKEN}" https://example.com`;
        const denials = [{ tool_name: "Bash", tool_use_id: "t1", tool_input: { command } }];
        scenario({ events: [init, result(ASKS, { permission_denials: denials })] });
        expect(await runner().run(pickup(), never)).toMatchObject({ outcome: "question" });
        expect(logs.filter((line) => line.includes("was refused"))).toEqual([
          'pickup #12 was refused Bash: curl -H "Authorization: token [redacted]" https://example.com',
        ]);
        expect(logs.join("\n")).not.toContain(TOKEN);
      });

      it("a nonzero exit after a refusal is tool-refused too", async () => {
        scenario({ events: [init, refusedResult(BUILT)], exitCode: 2 });
        expect(await runner().run(build(), never)).toMatchObject({ outcome: "failed", failureCode: "tool-refused" });
      });

      it("the same endings without a refusal keep their own outcome and code", async () => {
        scenario({ events: [init, result("Can I run it?\n<!-- krispy:result=question -->")] });
        const asked = await runner().run(build(), never);
        expect(asked.outcome).toBe("question");
        expect(asked).not.toHaveProperty("failureCode");
        scenario({ events: [init, result("I could not.")] });
        expect(await runner().run(pickup(), never)).toMatchObject({ failureCode: "no-result" });
      });

      it("a usage limit and a program that can't start keep their own codes", async () => {
        scenario({ events: [init, refusedResult("You've hit your weekly limit · resets 10pm", { is_error: true })], exitCode: 1 });
        expect(await runner().run(build(), never)).toMatchObject({ failureCode: "usage-limit" });
        const missing = await runner({ claudeBin: join(repo.root, "no-such-claude") }).run(build(), never);
        expect(missing).toMatchObject({ failureCode: "could-not-start" });
      });

      it.each([
        ["a pickup that posted its plan", pickup, planText],
        ["a build that opened its PR", build, BUILT],
        ["a fix that finished", fix, "Fixed everything."],
        ["a review that finished", review, "Reviewed."],
      ] as const)("%s stays done", async (_name, make, text) => {
        scenario({ events: [init, refusedResult(text)] });
        const outcome = await runner().run(make(), never);
        expect(outcome.outcome).toBe("done");
        expect(outcome).not.toHaveProperty("failureCode");
      });

      it("logs each refused command once, and the token is removed from it", async () => {
        const denials = [
          { tool_name: "Bash", tool_use_id: "t1", tool_input: { command: `curl -H "Authorization: token ${TOKEN}" https://example.com` } },
          { tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "same call again" } },
          { tool_name: "Write", tool_use_id: "t2", tool_input: { file_path: "/x" } },
        ];
        scenario({ events: [init, result(planText, { permission_denials: denials })] });
        await runner().run(pickup(), never);
        const said = logs.filter((line) => line.includes("was refused"));
        expect(said).toHaveLength(2);
        expect(said[0]).toBe("pickup #12 was refused Bash: curl -H \"Authorization: token [redacted]\" https://example.com");
        expect(said[1]).toBe("pickup #12 was refused Write");
        expect(logs.join("\n")).not.toContain(TOKEN);
      });

      const refused = (command: string): object => ({ permission_denials: [{ tool_name: "Bash", tool_use_id: "t1", tool_input: { command } }] });
      const saidRefused = (): string[] => logs.filter((line) => line.includes("was refused"));

      it("names the deny rule before a command that is always denied (#145)", async () => {
        const command = "gh api repos/acme/widgets/pulls/3/comments/9/replies -f body='This waits for the merge gate'";
        scenario({ events: [init, result(planText, refused(command))] });
        await runner().run(pickup(), never);
        expect(saidRefused()).toEqual([
          `pickup #12 was refused Bash (always denied by Bash(gh api *merge*); an allow rule can't change that): ${command}`,
        ]);
      });

      it("doesn't call a joined command always denied, since it was matched as one text (#145)", async () => {
        // Neither part matches `git push *+*` alone: the `+` belongs to the second command.
        const command = "git push origin x && some-tool a+b";
        scenario({ events: [init, result(planText, refused(command))] });
        await runner().run(pickup(), never);
        expect(saidRefused()).toEqual([
          `pickup #12 was refused Bash (matches the deny rule Bash(git push *+*) only as one text of several parts; check each part): ${command}`,
        ]);
      });

      it("leaves the line of a command that an allow rule could let through as it was (#145)", async () => {
        scenario({ events: [init, result(planText, refused("pnpm install --frozen-lockfile"))] });
        await runner().run(pickup(), never);
        expect(saidRefused()).toEqual(["pickup #12 was refused Bash: pnpm install --frozen-lockfile"]);
      });

      it.each([
        ["a fix", fix, "Fixed.", true],
        ["a review", review, "Reviewed.", false],
      ] as const)("judges the review-only rule by the step: %s (#145)", async (_name, make, text, noted) => {
        scenario({ events: [init, result(text, refused("gh api graphql -f query=resolveReviewThread"))] });
        await runner().run(make(), never);
        expect(saidRefused()).toHaveLength(1);
        expect(saidRefused()[0]?.includes("(always denied by Bash(gh api *resolveReviewThread*)")).toBe(noted);
      });

      it("removes the token from a command that is always denied (#145)", async () => {
        scenario({ events: [init, result(planText, refused(`gh api repos/acme/widgets/merges -H "Authorization: token ${TOKEN}"`))] });
        await runner().run(pickup(), never);
        expect(saidRefused()[0]).toContain("always denied by");
        expect(saidRefused()[0]).toContain("token [redacted]");
        expect(logs.join("\n")).not.toContain(TOKEN);
      });

      it("puts neither the rule nor the command in the result (#145)", async () => {
        scenario({ events: [init, result("PLANTED-FINAL", refused("gh pr merge 3"))] });
        const outcome = await runner().run(build(), never);
        expect(outcome).toMatchObject({ failureCode: "tool-refused" });
        expect(JSON.stringify(outcome)).not.toMatch(/gh pr merge|always denied/);
      });

      it("logs nothing when nothing was refused", async () => {
        scenario({ events: [init, result(planText)] });
        await runner().run(pickup(), never);
        expect(logs.join("\n")).not.toContain("was refused");
      });

      it("a result holds the code and nothing of the command", async () => {
        scenario({ events: [init, refusedResult("PLANTED-FINAL")] });
        const outcome = await runner().run(build(), never);
        expect(outcome).toMatchObject({ failureCode: "tool-refused" });
        expect(JSON.stringify(outcome)).not.toMatch(/PLANTED|pnpm install/);
      });

      it("a refused build keeps its edits for the next run, though it asked no question it could be given (#153)", async () => {
        scenario({ events: [init, refusedResult("Can I?\n<!-- krispy:result=question -->")], files: { "new.txt": "work\n" } });
        expect(await runner().run(build(), never)).toMatchObject({ outcome: "failed", editsKept: true });
        expect(existsSync(savedPath(repo.workdir, { ticket: 12, command: "build" }))).toBe(true);
      });
    });

    it("a review that posts no verdict (capped, unchanged) is done, with no marker", async () => {
      scenario({ events: [init, result("capped: 3 of 3 used")] });
      expect(await runner().run(review(), never)).toMatchObject({ outcome: "done", marker: null });
    });

    it("takes the last marker in the final message", async () => {
      scenario({ events: [init, result(`<!-- krispy:result=blocked -->\n${planText}`)] });
      expect(await runner().run(pickup(), never)).toMatchObject({ outcome: "done", marker: { kind: "plan" } });
    });

    it("ignores a marker inside a code fence in the final message", async () => {
      scenario({ events: [init, result("```\n" + planText + "\n```")] });
      expect(await runner().run(pickup(), never)).toMatchObject({ outcome: "failed", marker: null });
    });

    it("reports a program that can't be started as failed, with the reason logged", async () => {
      expect((await runner({ claudeBin: join(repo.root, "no-such-claude") }).run(pickup(), never)).outcome).toBe("failed");
      expect(logs.join("\n")).toMatch(/ENOENT/);
    });
  });

  describe("comment IDs", () => {
    it("lists the comments and reviews a run posted, and only those", async () => {
      scenario({
        events: [
          init,
          ...posted(1),
          ...posted(2, "gh issue view 12 --comments", "https://github.com/acme/widgets/issues/12#issuecomment-2"),
          ...posted(3, "gh api repos/acme/widgets/pulls/32/reviews --input r.json", JSON.stringify({ id: 3, html_url: "https://github.com/acme/widgets/pull/32#pullrequestreview-3" })),
          ...posted(4, "gh api repos/acme/widgets/issues/12/comments", JSON.stringify([{ id: 4, html_url: "https://github.com/acme/widgets/issues/12#issuecomment-4" }])),
          ...posted(5, "gh issue comment 12 -b x", "https://github.com/acme/other/issues/12#issuecomment-5"),
          result("Reviewed."),
        ],
      });
      expect((await runner().run(review(), never)).commentIds).toEqual([1, 3]);
    });

    it("keeps the IDs of a run that was stopped", async () => {
      scenario({ events: [init, ...posted(9)], hang: true });
      const outcome = await runner({ timeoutMs: 500 }).run(pickup(), never);
      expect(outcome).toMatchObject({ outcome: "timeout", commentIds: [9] });
    });
  });

  describe("stopping", () => {
    it("kills the whole process group at runMinutes and reports a timeout", async () => {
      scenario({ events: [init], hang: true, spawnChild: true });
      const outcome = await runner({ timeoutMs: 500 }).run(pickup(), never);
      expect(outcome.outcome).toBe("timeout");
      const ran = seen();
      expect(ran.childPid).not.toBeNull();
      expect(live(ran.pid)).toBe(false);
      expect(live(ran.childPid)).toBe(false);
    });

    it("kills the whole group when the signal is aborted and reports cancelled", async () => {
      scenario({ events: [init], hang: true, spawnChild: true });
      const controller = new AbortController();
      const running = runner().run(pickup(), controller.signal);
      await until(() => existsSync(recordPath) && seen().childPid !== null);
      const ran = seen();
      expect(live(ran.childPid)).toBe(true);
      controller.abort();
      expect((await running).outcome).toBe("cancelled");
      expect(live(ran.pid)).toBe(false);
      expect(live(ran.childPid)).toBe(false);
    });

    it("uses SIGKILL on a run that ignores SIGTERM", async () => {
      scenario({ events: [init], hang: true, spawnChild: true, ignoreSigterm: true });
      const outcome = await runner({ timeoutMs: 400, killGraceMs: 200 }).run(pickup(), never);
      expect(outcome.outcome).toBe("timeout");
      expect(live(seen().pid)).toBe(false);
      expect(live(seen().childPid)).toBe(false);
    });

    it("stops a stray left behind by a run that ended normally", async () => {
      scenario({ events: [init, result(planText)], spawnChild: true });
      expect((await runner().run(pickup(), never)).outcome).toBe("done");
      await until(() => !live(seen().childPid), 3000);
    });

    it("takes the timeout from the project's runMinutes when no override is given", async () => {
      scenario({ events: [init, result(planText)] });
      const outcome = await runner({ timeoutMs: undefined }).run(pickup({ project: project({ limits: { runMinutes: 1 } }) }), never);
      expect(outcome.outcome).toBe("done");
    });

    it("returns cancelled at once for a signal that is already aborted, starting nothing", async () => {
      scenario({ events: [init, result(planText)] });
      const outcome = await runner().run(pickup(), AbortSignal.abort());
      expect(outcome).toMatchObject({ outcome: "cancelled", commentIds: [], sessionId: null });
      expect(existsSync(recordPath)).toBe(false);
      expect(existsSync(worktreePath(repo.workdir, 12))).toBe(false);
    });
  });

  describe("the token", () => {
    it("reaches the child through its environment, and nothing inherited from the caller does", async () => {
      scenario({ events: [init, result(planText)] });
      await runner().run(pickup(), never);
      const ran = seen();
      expect(ran.hasToken).toBe(true);
      expect(ran.tokenSha256).toBe(createHash("sha256").update(TOKEN).digest("hex"));
      expect(ran.tokenVars).toEqual(["GH_TOKEN"]);
    });

    it("is never in argv, the result, the log or any file the run could see", async () => {
      scenario({ events: [init], exitCode: 1, printToken: true, stderr: "boom\n" });
      const outcome = await runner().run(pickup(), never);
      expect(outcome.outcome).toBe("failed");
      expect(JSON.stringify(seen())).not.toContain(TOKEN);
      expect(JSON.stringify(outcome)).not.toContain(TOKEN);
      expect(logs.join("\n")).not.toContain(TOKEN);
      expect(logs.join("\n")).toContain("[redacted]");
      // The worktree is kept after a failure. Search all of it, and the clone, for the token.
      const hits: string[] = [];
      const walk = (dir: string): void => {
        for (const name of readdirSync(dir)) {
          const path = join(dir, name);
          if (name === "origin.git") continue;
          if (statSync(path).isDirectory()) walk(path);
          else if (readFileSync(path).includes(TOKEN)) hits.push(path);
        }
      };
      walk(repo.root);
      expect(hits).toEqual([]);
    });

    it("is requested once per run, and a failure to get it stops the run before anything starts", async () => {
      scenario({ events: [init, result(planText)] });
      let asked = 0;
      await runner({ tokens: { getToken: async () => (++asked, TOKEN) } }).run(pickup(), never);
      expect(asked).toBe(1);
      const failing: TokenProvider = { getToken: async () => Promise.reject(new Error("no token")) };
      await expect(runner({ tokens: failing }).run(pickup({ ticket: 13 }), never)).rejects.toThrow("no token");
      expect(existsSync(worktreePath(repo.workdir, 13))).toBe(false);
    });
  });

  describe("resuming", () => {
    it("passes --resume with the session ID when there is one", async () => {
      scenario({ events: [init, result("PR.\n<!-- krispy:result=pr pr=32 -->")] });
      await runner().run(build({ resumeSessionId: "11111111-2222-3333-4444-555555555555" }), never);
      const { argv } = seen();
      expect(argv.slice(argv.indexOf("--resume"), argv.indexOf("--resume") + 2)).toEqual(["--resume", "11111111-2222-3333-4444-555555555555"]);
    });

    it("leaves --resume out when there isn't one", async () => {
      scenario({ events: [init, result(planText)] });
      await runner().run(pickup(), never);
      expect(seen().argv).not.toContain("--resume");
    });

    it.each(["--dangerously-skip-permissions", "a b", "x;y", "", "$(id)"])("refuses the session ID %j", async (id) => {
      await expect(runner().run(build({ resumeSessionId: id }), never)).rejects.toThrow(RunnerConfigError);
    });
  });

  describe("answers to read (#63)", () => {
    it("puts the comment IDs in the prompt and nothing else of the answer", async () => {
      scenario({ events: [init, result("PR.\n<!-- krispy:result=pr pr=32 -->")] });
      await runner().run(build({ answerCommentIds: [501, 502] }), never);
      const { argv } = seen();
      expect(argv[argv.indexOf("-p") + 1]).toBe(`/build ${build().ticket} answers=501,502`);
    });

    it.each([[[0]], [[-1]], [[1.5]], [["501 and then some"]]])("refuses the answer IDs %j", async (ids) => {
      await expect(runner().run(build({ answerCommentIds: ids as unknown as number[] }), never)).rejects.toThrow(RunnerConfigError);
    });

    it("refuses to give a review an answer", async () => {
      await expect(runner().run(review({ answerCommentIds: [501] }), never)).rejects.toThrow(RunnerConfigError);
    });
  });

  describe("failing checks to fix (#112)", () => {
    const withLog = (): Project => project({ allowedTools: [...ALLOWED, CHECKS_LOG_RULE] });

    it("puts the fixed word in the prompt when the project allows reading a run's log", async () => {
      scenario({ events: [init, result("Fixed.")] });
      await runner().run(fix({ checks: "failing", project: withLog() }), never);
      const { argv } = seen();
      expect(argv[argv.indexOf("-p") + 1]).toBe("/fix-review 32 checks=failing cap=5");
    });

    it("refuses without the rule, before anything is started, and says which line to add", async () => {
      await expect(runner().run(fix({ checks: "failing" }), never)).rejects.toThrow(RunnerConfigError);
      await expect(runner().run(fix({ checks: "failing" }), never)).rejects.toThrow(CHECKS_LOG_RULE);
    });

    it("a fix of anything else needs no such rule", async () => {
      scenario({ events: [init, result("Fixed.")] });
      await expect(runner().run(fix(), never)).resolves.toMatchObject({ outcome: "done" });
    });

    it("the rule is told apart from other `gh run` rules", () => {
      expect(allowsChecksLog([CHECKS_LOG_RULE])).toBe(true);
      expect(allowsChecksLog([`  ${CHECKS_LOG_RULE}  `])).toBe(true);
      expect(allowsChecksLog(["Bash(gh run:*)"])).toBe(true);
      expect(allowsChecksLog(["Bash(gh run list:*)", "Bash(gh pr checks:*)"])).toBe(false);
      expect(allowsChecksLog(ALLOWED)).toBe(false);
    });

    it("is accepted by the allowlist check, and a run is still refused re-running", () => {
      expect(() => validateAllowedTools([...ALLOWED, CHECKS_LOG_RULE])).not.toThrow();
      expect(bashRuleMatches([CHECKS_LOG_RULE], "gh run view 123 --log-failed")).toBe(true);
      expect(bashRuleMatches(deniedToolsFor("fix"), "gh run view 123 --log-failed")).toBe(false);
      expect(bashRuleMatches(deniedToolsFor("fix"), "gh run rerun 123")).toBe(true);
    });
  });

  describe("the tool list", () => {
    it("is passed exactly as configured, never skipping permissions", async () => {
      scenario({ events: [init, result(planText)] });
      await runner().run(pickup(), never);
      const { argv } = seen();
      const at = argv.indexOf("--allowedTools");
      expect(argv.slice(at + 1)).toEqual(ALLOWED);
      expect(argv.join(" ")).not.toMatch(/dangerously|bypassPermissions|skip-permissions/);
      const denied = argv.indexOf("--disallowedTools");
      expect(argv.slice(denied + 1, at)).toEqual([...deniedToolsFor("pickup")]);
    });

    it("denies resolving review threads to every run but a review", async () => {
      const deniedList = (argv: string[]): string[] => argv.slice(argv.indexOf("--disallowedTools") + 1, argv.indexOf("--allowedTools"));
      scenario({ events: [init, result("Reviewed.\n<!-- krispy:verdict=approve sha=" + "a".repeat(40) + " -->")] });
      await runner().run(review(), never);
      expect(deniedList(seen().argv)).toEqual([...DENIED_TOOLS]);
      scenario({ events: [init, result("Fixed.")] });
      await runner().run(fix(), never);
      expect(deniedList(seen().argv)).toEqual([...DENIED_TOOLS, ...REVIEW_ONLY_TOOLS]);
    });

    it.each([
      ["empty", []],
      ["a bare Bash", ["Read", "Bash"]],
      ["Bash(*)", ["Bash(*)"]],
      ["Bash(:*)", ["Bash(:*)"]],
      ["an empty Bash()", ["Bash()"]],
      ["a rule starting with a wildcard", ["Bash(* foo)"]],
      ["a shell", ["Bash(bash:*)"]],
      ["node", ["Bash(node:*)"]],
      ["npx", ["Bash(npx:*)"]],
      ["python", ["Bash(python3:*)"]],
      ["curl", ["Bash(curl:*)"]],
      ["a bare git", ["Bash(git:*)"]],
      ["git -c", ["Bash(git -c:*)"]],
      ["a bare pnpm", ["Bash(pnpm:*)"]],
      ["pnpm exec", ["Bash(pnpm exec:*)"]],
      ["pnpm dlx", ["Bash(pnpm dlx:*)"]],
      ["npm exec", ["Bash(npm exec:*)"]],
      ["yarn dlx", ["Bash(yarn dlx:*)"]],
      ["a git fetch that names no remote", ["Bash(git fetch:*)"]],
      ["a git fetch with an option first", ["Bash(git fetch --upload-pack=x origin)"]],
      ["a git fetch of another remote", ["Bash(git fetch upstream:*)"]],
      ["a git pull that names no remote", ["Bash(git pull:*)"]],
      ["a git push that names no remote", ["Bash(git push:*)"]],
      ["a git push with an unknown option first", ["Bash(git push --receive-pack=x origin)"]],
      ["a git clone", ["Bash(git clone:*)"]],
      ["a flag", ["--dangerously-skip-permissions"]],
      ["a denied step", ["Bash(gh pr merge:*)"]],
      ["a review-only step", ["Bash(gh api *resolveReviewThread*)"]],
      ["adding a reaction", ["Bash(gh api *reactions*)"]],
      ["adding a reaction through GraphQL", ["Bash(gh api *addReaction*)"]],
      ["editing an issue's labels", ["Bash(gh issue edit:*)"]],
      ["editing a PR's labels", ["Bash(gh pr edit:*)"]],
      ["adding a label through the API", ["Bash(gh api *labels*)"]],
      ["a blank rule", ["Read", "  "]],
    ])("refuses to start with %s, before anything is created", async (_name, allowedTools) => {
      await expect(runner().run(pickup({ project: project({ allowedTools }) }), never)).rejects.toThrow(RunnerConfigError);
      expect(existsSync(recordPath)).toBe(false);
      expect(existsSync(worktreePath(repo.workdir, 12))).toBe(false);
    });

    it("refuses an empty list from a project that never set one", async () => {
      const bare = projectSchema.parse({ id: "widgets", repo: "acme/widgets", workdir: repo.workdir, commandUserIds: [1001], reviewerBotUserId: 2002 });
      await expect(runner().run(pickup({ project: bare }), never)).rejects.toThrow(/empty/);
    });
  });

  describe("the command line", () => {
    // The flags `claude --help` lists for Claude Code 2.1.332. The fake accepts any argv, so this pins what the runner
    // sends to the documented set: a flag the real CLI doesn't know would make every run fail.
    const DOCUMENTED = new Set([
      "-p",
      "--output-format",
      "--verbose",
      "--permission-mode",
      "--permission-prompts",
      "--model",
      "--resume",
      "--disallowedTools",
      "--allowedTools",
    ]);

    it("uses only documented flags, with documented values", async () => {
      scenario({ events: [init, result("PR.\n<!-- krispy:result=pr pr=32 -->")] });
      await runner().run(build({ resumeSessionId: "11111111-2222-3333-4444-555555555555" }), never);
      const { argv } = seen();
      // No value the runner sends starts with a dash, so every dashed argument is a flag.
      for (const flag of argv.filter((arg) => arg.startsWith("-"))) expect(DOCUMENTED.has(flag), flag).toBe(true);
      expect(argv[argv.indexOf("--output-format") + 1]).toBe("stream-json");
      expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("dontAsk");
      expect(argv[argv.indexOf("--permission-prompts") + 1]).toBe("none");
      expect(argv[argv.indexOf("--model") + 1]).toBe("sonnet");
    });

    it("puts the prompt right after -p, before any list that takes many values", async () => {
      scenario({ events: [init, result(planText)] });
      await runner().run(pickup(), never);
      const { argv } = seen();
      expect(argv.slice(0, 2)).toEqual(["-p", "/pickup 12"]);
      expect(argv.indexOf("--allowedTools")).toBeGreaterThan(argv.indexOf("--disallowedTools"));
    });
  });

  describe("the deny list", () => {
    const denies = (command: string, list: readonly string[] = DENIED_TOOLS): boolean => bashRuleMatches(list, command);

    it.each([
      "gh pr merge 32 --squash",
      "gh pr ready 32",
      "gh pr close 32",
      "gh pr review 32 --approve",
      "gh issue close 12",
      "gh api -X PUT repos/acme/widgets/pulls/32/merge",
      "gh api repos/acme/widgets/pulls/32/merge -X PUT",
      "gh api --method=DELETE repos/acme/widgets/git/refs/heads/x",
      "gh api --method DELETE repos/acme/widgets/git/refs/heads/x",
      "gh api -XPATCH repos/acme/widgets/pulls/32 -f state=closed",
      "gh api -X patch repos/acme/widgets/pulls/32 -f state=open",
      "gh api repos/acme/widgets/pulls/32 -f state=closed",
      "gh api graphql -f query='mutation { markPullRequestReadyForReview(input: {}) { clientMutationId } }'",
      // A 👍 on the plan approves it (#50), so no run may add a reaction.
      "gh api repos/acme/widgets/issues/comments/9/reactions -f content=+1",
      "gh api -X POST repos/acme/widgets/issues/comments/9/reactions -f content=+1",
      "gh api repos/acme/widgets/issues/comments/9/reactions --method POST --field content=+1",
      "gh api repos/acme/widgets/issues/9/reactions -f content=+1",
      "gh api graphql -f query='mutation { addReaction(input: {subjectId: \"IC_x\", content: THUMBS_UP}) { clientMutationId } }'",
      // A fix for failing checks only reads a run's log (#112): re-running, cancelling and deleting are the human's.
      "gh run rerun 123",
      "gh run rerun 123 --failed",
      "gh run cancel 123",
      "gh run delete 123",
      "gh api -X POST repos/acme/widgets/actions/runs/123/rerun",
      "gh api repos/acme/widgets/actions/runs/123/rerun-failed-jobs -X POST",
      "gh api -X POST repos/acme/widgets/actions/jobs/456/rerun",
      "git push --force origin x",
      "git push origin x --force-with-lease",
      "git push -f origin x",
      "git push origin +HEAD:x",
      "git push -u origin +x",
      "git push origin --delete x",
      "git push origin -d x",
      "env",
      "printenv GH_TOKEN",
      // `git grep -O` runs a program (#173), in every spelling.
      "git grep -O foo",
      "git grep -Oless foo",
      "git grep -nO foo",
      "git grep -inOless foo",
      "git grep -n -O foo",
      "git grep --open-files-in-pager foo",
      "git grep --open-files-in-pager=less foo",
      "git grep --open foo",
      "git grep --open=less foo",
      "git grep --op foo",
      "git grep -Oless x",
      "git grep -nOless x",
      "git grep --open-files-in-pager=less x",
      "git grep --op=less x",
      // The known cost, pinned: a rule can't tell a capital `O` in the search text from the flag.
      "git grep -n TODO HEAD",
      'git grep -n -E "BACK_ICON|RECENTRE_ICON"',
    ])("denies %s", (command) => {
      expect(denies(command), command).toBe(true);
    });

    it.each([
      "gh api repos/acme/widgets/pulls/32/reviews --input review.json",
      "gh api repos/acme/widgets/pulls/32/comments/9/replies -f body=Fixed",
      "gh api graphql -f query='query { viewer { login } }'",
      "gh pr create --draft --title x --body-file b.md",
      "gh pr comment 32 --body-file c.md",
      "git push -u origin HEAD",
      "git push origin krispy/13-local-runner",
      "git grep -n allowedTools aa833a8",
      "git grep -n --only-matching foo HEAD",
      "git grep TODO HEAD",
      "git ls-tree -r --name-only HEAD",
      "gh issue list --state open",
    ])("lets the commands' own steps through: %s", (command) => {
      expect(denies(command), command).toBe(false);
    });

    /** The reviewer's own resolve command, read from the agent file so the test follows it. */
    const reviewerResolve = (): string => {
      const text = readFileSync(new URL("../../claude/agents/pr-reviewer.md", import.meta.url), "utf8");
      const line = text.split("\n").find((l) => l.startsWith("gh api graphql") && l.includes("resolveReviewThread"));
      if (line === undefined) throw new Error("pr-reviewer.md has no one-line resolveReviewThread command");
      return line.trim();
    };
    const inlineResolve = "gh api graphql -f query='mutation { resolveReviewThread(input: {threadId: \"PRRT_x\"}) { clientMutationId } }'";

    const addThumb = [
      "gh api repos/acme/widgets/issues/comments/9/reactions -f content=+1",
      "gh api graphql -f query='mutation { addReaction(input: {subjectId: \"IC_x\", content: THUMBS_UP}) { clientMutationId } }'",
    ];

    it.each(["pickup", "build", "review", "fix"] as const)("denies adding a reaction to a %s run, through deniedToolsFor", (command) => {
      for (const attempt of addThumb) expect(denies(attempt, deniedToolsFor(command)), attempt).toBe(true);
    });

    // The auto-approval label approves a plan (#177), so no run may add one.
    const addLabel = [
      "gh issue edit 12 --add-label agent:auto",
      "gh pr edit 32 --add-label agent:auto",
      'gh api repos/acme/widgets/issues/12/labels -f "labels[]=agent:auto"',
      'gh api -X POST repos/acme/widgets/issues/12/labels -f "labels[]=agent:auto"',
      'gh api repos/acme/widgets/issues/12 -f "labels[]=agent:auto"',
      "gh api graphql -f query='mutation { addLabelsToLabelable(input: {labelableId: \"I_x\", labelIds: [\"LA_x\"]}) { clientMutationId } }'",
      "gh api graphql -f query='mutation { updateIssue(input: {id: \"I_x\", labelIds: [\"LA_x\"]}) { clientMutationId } }'",
    ];

    it.each(["pickup", "build", "review", "fix", "sync"] as const)("denies adding a label to a %s run", (command) => {
      for (const attempt of addLabel) expect(denies(attempt, deniedToolsFor(command)), attempt).toBe(true);
    });

    it("doesn't let the reviewer's own commands be caught by the reaction rules", () => {
      expect(denies("gh api repos/acme/widgets/pulls/32/comments/9/replies -f body=Fixed", deniedToolsFor("review"))).toBe(false);
      expect(denies(reviewerResolve(), deniedToolsFor("review"))).toBe(false);
    });

    it.each(["pickup", "build", "fix"] as const)("denies resolving a thread to a %s run", (command) => {
      for (const attempt of [reviewerResolve(), inlineResolve]) expect(denies(attempt, deniedToolsFor(command)), attempt).toBe(true);
    });

    it("lets a review run resolve a thread", () => {
      for (const attempt of [reviewerResolve(), inlineResolve]) expect(denies(attempt, deniedToolsFor("review")), attempt).toBe(false);
    });
  });

  describe("the request", () => {
    it.each([
      ["a review with no PR", () => review({ pr: undefined })],
      ["a fix with no PR", () => fix({ pr: undefined })],
      ["a fix on a new branch", () => fix({ branch: { kind: "new" } })],
      ["a pickup on an existing branch", () => pickup({ branch: { kind: "existing", name: "x" } })],
      ["a build on an existing branch", () => build({ branch: { kind: "existing", name: "x" } })],
      ["ticket 0", () => pickup({ ticket: 0 })],
      ["a fractional ticket", () => pickup({ ticket: 1.5 })],
    ])("refuses %s", async (_name, make) => {
      await expect(runner().run(make(), never)).rejects.toThrow(RunnerConfigError);
    });

    it("refuses a workdir whose origin isn't the project's repo", async () => {
      await expect(runner({ checkOrigin: () => false }).run(pickup(), never)).rejects.toThrow(/origin/);
      expect(existsSync(recordPath)).toBe(false);
    });

    it("checks the real GitHub URL check by default, so a local clone isn't accepted", async () => {
      await expect(runner({ checkOrigin: undefined }).run(pickup(), never)).rejects.toThrow(/origin/);
    });

    it("refuses a workdir that isn't a git clone", async () => {
      await expect(runner().run(pickup({ project: project({ workdir: repo.root }) }), never)).rejects.toThrow(RunnerConfigError);
    });

    it("reports a branch that doesn't exist as failed, not as a thrown error", async () => {
      scenario({ events: [init, result("x")] });
      const outcome = await runner().run(fix({ branch: { kind: "existing", name: "no-such-branch" } }), never);
      expect(outcome.outcome).toBe("failed");
      expect(existsSync(recordPath)).toBe(false);
      expect(logs.join("\n")).toContain("worktree");
    });
  });
});

describe("LocalRunner waiting for the clone's lock (#174)", () => {
  it("ends cancelled, with no worktree, when the launcher stops while it waits", async () => {
    scenario({ events: [init, result(planText)] });
    let release!: () => void;
    const held = withCloneLock(repo.workdir, () => new Promise<void>((resolve) => (release = resolve)));
    const controller = new AbortController();
    const running = runner().run(pickup(), controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 200));
    controller.abort();
    release();
    await held;
    expect((await running).outcome).toBe("cancelled");
    expect(existsSync(worktreePath(repo.workdir, 12))).toBe(false);
    expect(existsSync(recordPath)).toBe(false);
  });
});

describe("LocalRunner reports its process (#64)", () => {
  it("onProcess gets the child's group ID and an identity that stopLeftover then uses to stop that run", async () => {
    scenario({ hang: true, events: [init] });
    const reported: ProcessRef[] = [];
    const abort = new AbortController();
    const running = runner().run(pickup(), abort.signal, {
      onProcess: async (ref) => {
        reported.push(ref);
      },
    });
    await until(() => reported.length > 0 && existsSync(recordPath));
    const child = seen().pid;
    expect(reported).toHaveLength(1);
    expect(reported[0]?.pgid).toBe(child);
    expect(reported[0]?.identity).toEqual(expect.any(String));
    expect(live(child)).toBe(true);

    // What a restart does with the claim: ask the runner to stop what that claim names.
    await expect(runner().stopLeftover(reported[0] as ProcessRef)).resolves.toBe("stopped");
    await until(() => !live(child));
    expect((await running).outcome).toBe("failed");
    await expect(runner().stopLeftover(reported[0] as ProcessRef)).resolves.toBe("gone");
  });

  it("an identity that isn't the run's stops nothing", async () => {
    scenario({ hang: true, events: [init] });
    const reported: ProcessRef[] = [];
    const abort = new AbortController();
    const running = runner().run(pickup(), abort.signal, {
      onProcess: async (ref) => {
        reported.push(ref);
      },
    });
    await until(() => reported.length > 0 && existsSync(recordPath));
    const child = seen().pid;
    const stranger: ProcessRef = { pgid: child, identity: `${reported[0]?.identity ?? ""}-not-this-one` };
    expect(await runner().stopLeftover(stranger)).not.toBe("stopped");
    expect(live(child)).toBe(true);
    abort.abort();
    expect((await running).outcome).toBe("cancelled");
  });

  it("when onProcess rejects, the child is stopped and the run ends failed", async () => {
    scenario({ hang: true, events: [init] });
    let child: number | null = null;
    const result = await runner().run(pickup(), never, {
      onProcess: async (ref) => {
        child = ref.pgid;
        throw new Error("disk full");
      },
    });
    expect(result.outcome).toBe("failed");
    expect(child).not.toBeNull();
    await until(() => !live(child));
    expect(logs.join("\n")).toContain("could not record the run's process");
  });
});

describe("edits kept when a run stops to ask something (#77)", () => {
  const QUESTION = result("Which one?\n<!-- krispy:result=question -->");
  const BUILT = result("PR opened.\n<!-- krispy:result=pr pr=32 -->");
  const FIXED = result("Fixed everything.");
  const EDITS = { "README.md": "# widgets\nedited by the run\n", "new.txt": "a new file\n", "local.txt": "committed, not pushed\n" };
  const COMMIT_LOCAL = [["add", "local.txt"], ["commit", "-m", "local only"]];
  const BIN = [0, 1, 2, 255, 254, 0, 13, 10];
  const BUILD_KEY = { ticket: 12, command: "build" } as const;
  const FIX_KEY = { ticket: 12, command: "fix", pr: 32 } as const;
  const READ = ["README.md", "new.txt", "local.txt", "bin.dat", SAVED_COPY];
  const patch = (key: { ticket: number; command: "build" | "fix"; pr?: number } = BUILD_KEY): string => savedPath(repo.workdir, key);
  const said = (): string => logs.join("\n");

  /** A run that edits files, commits one of them without pushing, and stops to ask. */
  async function ask(make: (over?: Partial<RunRequest>) => RunRequest = build): Promise<void> {
    scenario({ events: [init, QUESTION], files: EDITS, binary: { "bin.dat": BIN }, git: COMMIT_LOCAL });
    expect((await runner().run(make(), never)).outcome).toBe("question");
  }
  const sorted = (lines: string[] | null): string[] => [...(lines ?? [])].sort();

  describe.each([
    ["build", build, BUILD_KEY, BUILT, "/build 12"],
    ["fix", fix, FIX_KEY, FIXED, "/fix-review 32 cap=5"],
  ] as const)("a %s that asked a question", (_name, make, key, finished, prompt) => {
    it("hands its edits, new, deleted, binary and locally committed files too, to the next run of that step", async () => {
      await ask(make);
      expect(existsSync(patch(key))).toBe(true);
      scenario({ events: [init, finished], read: READ });
      const outcome = await runner().run(make({ answerCommentIds: [501] }), never);
      expect(outcome.outcome).toBe("done");
      const ran = seen();
      expect(ran.argv[1]).toBe(`${prompt} saved=restored answers=501`);
      expect(sorted(ran.status)).toEqual([" M README.md", "?? bin.dat", "?? local.txt", "?? new.txt"]);
      expect(ran.contents["README.md"]).toBe(EDITS["README.md"]);
      expect(ran.contents["new.txt"]).toBe(EDITS["new.txt"]);
      expect(ran.contents["local.txt"]).toBe(EDITS["local.txt"]);
      expect(ran.contents["bin.dat"]).not.toBeNull();
      expect(ran.contents[SAVED_COPY]).toBeNull();
      expect(said()).toContain(`restored the saved edits of ${key.command} #12`);
    });

    it("leaves the prompt as it was for a run with nothing saved, and says so when a question leaves no edits", async () => {
      scenario({ events: [init, QUESTION] });
      expect((await runner().run(make(), never)).outcome).toBe("question");
      expect(existsSync(patch(key))).toBe(false);
      expect(said()).toContain(`${key.command} #12 left no edits to save`);
      scenario({ events: [init, finished], read: READ });
      await runner().run(make(), never);
      expect(seen().argv[1]).toBe(prompt);
      expect(seen().status).toEqual([]);
    });

    it("gives the edits to the third run too when the second one failed", async () => {
      await ask(make);
      scenario({ events: [init], exitCode: 1 });
      expect((await runner().run(make(), never)).outcome).toBe("failed");
      expect(existsSync(patch(key))).toBe(true);
      scenario({ events: [init, finished], read: READ });
      await runner().run(make(), never);
      expect(seen().argv[1]).toBe(`${prompt} saved=restored`);
      expect(seen().contents["new.txt"]).toBe(EDITS["new.txt"]);
    });

    it("saves what the restarted run left too, so a second question keeps them", async () => {
      await ask(make);
      scenario({ events: [init, QUESTION], files: { "second.txt": "added later\n", "new.txt": null } });
      expect((await runner().run(make(), never)).outcome).toBe("question");
      scenario({ events: [init, finished], read: ["README.md", "new.txt", "second.txt"] });
      await runner().run(make(), never);
      expect(seen().argv[1]).toBe(`${prompt} saved=restored`);
      expect(seen().contents).toEqual({ "README.md": EDITS["README.md"], "new.txt": null, "second.txt": "added later\n" });
    });

    it("drops the patch when a run that picked the edits up finishes", async () => {
      await ask(make);
      scenario({ events: [init, finished] });
      expect((await runner().run(make(), never)).outcome).toBe("done");
      expect(existsSync(patch(key))).toBe(false);
      expect(existsSync(worktreePath(repo.workdir, 12))).toBe(false);
    });

    it("treats a blocked run as a question", async () => {
      scenario({ events: [init, result("Stuck.\n<!-- krispy:result=blocked -->")], files: EDITS });
      expect((await runner().run(make(), never)).outcome).toBe("question");
      expect(existsSync(patch(key))).toBe(true);
    });

    it("keeps an earlier patch through a cancelled run, and replaces the worktree as before", async () => {
      await ask(make);
      const earlier = readFileSync(patch(key), "utf8");
      scenario({ events: [init], hang: true, files: { "other.txt": "never saved\n" } });
      const stop = new AbortController();
      const running = runner().run(make(), stop.signal);
      await until(() => existsSync(join(worktreePath(repo.workdir, 12), "other.txt")));
      stop.abort();
      expect((await running).outcome).toBe("cancelled");
      expect(readFileSync(patch(key), "utf8")).toBe(earlier);
    });
  });

  it("saves nothing for a run that ends done or cancelled", async () => {
    const edits = { events: [init], files: EDITS };
    scenario({ ...edits, events: [init, BUILT] });
    expect((await runner().run(build(), never)).outcome).toBe("done");
    scenario({ ...edits, hang: true });
    const stop = new AbortController();
    const running = runner().run(build(), stop.signal);
    await until(() => existsSync(join(worktreePath(repo.workdir, 12), "new.txt")));
    stop.abort();
    expect((await running).outcome).toBe("cancelled");
    expect(existsSync(join(repo.workdir, SAVED_DIR)) ? readdirSync(join(repo.workdir, SAVED_DIR)) : []).toEqual([]);
  });

  it("keeps the worktree after a question and replaces it as before, whatever was saved", async () => {
    await ask();
    expect(existsSync(worktreePath(repo.workdir, 12))).toBe(true);
    expect(existsSync(join(worktreePath(repo.workdir, 12), "new.txt"))).toBe(true);
  });

  it("only a build or a fix saves: a pickup or a review that asks leaves nothing, and is never told of saved work", async () => {
    scenario({ events: [init, QUESTION], files: EDITS });
    expect((await runner().run(pickup(), never)).outcome).toBe("question");
    expect((await runner().run(review(), never)).outcome).toBe("question");
    expect(existsSync(join(repo.workdir, SAVED_DIR))).toBe(false);
    // Even with a patch lying there for that ticket.
    await ask();
    scenario({ events: [init, result(planText)], read: READ });
    await runner().run(pickup(), never);
    expect(seen().argv[1]).toBe("/pickup 12");
    expect(seen().status).toEqual([]);
    scenario({ events: [init, result("Verdict.\n<!-- krispy:verdict=approve sha=" + SHA + " -->")], read: READ });
    await runner().run(review(), never);
    expect(seen().argv[1]).toBe("/review-pr 32 cap=5");
    expect(seen().status).toEqual([]);
  });

  it("is not lost to a pickup or a review that runs on the same ticket in between", async () => {
    await ask();
    scenario({ events: [init, result(planText)] });
    expect((await runner().run(pickup(), never)).outcome).toBe("done");
    scenario({ events: [init, result("Reviewed.")] });
    expect((await runner().run(review(), never)).outcome).toBe("done");
    scenario({ events: [init, BUILT], read: READ });
    await runner().run(build(), never);
    expect(seen().argv[1]).toBe("/build 12 saved=restored");
    expect(seen().contents["new.txt"]).toBe(EDITS["new.txt"]);
  });

  it("keeps a fix's edits to its own PR, and a build's to the build", async () => {
    await ask(fix);
    scenario({ events: [init, FIXED], read: READ });
    await runner().run(fix({ pr: 33 }), never);
    expect(seen().argv[1]).toBe("/fix-review 33 cap=5");
    expect(seen().status).toEqual([]);
    scenario({ events: [init, BUILT], read: READ });
    await runner().run(build(), never);
    expect(seen().argv[1]).toBe("/build 12");
    expect(existsSync(patch(FIX_KEY))).toBe(true);
  });

  // A file's owner can still read it as root, so there is nothing to make unreadable.
  it.skipIf(process.getuid?.() === 0)("a restore error ends the run as failed with the workspace code, starts nothing, and keeps the patch", async () => {
    await ask();
    rmSync(recordPath, { force: true });
    // The copy of an unreadable patch can't be made, so the restore throws.
    chmodSync(patch(), 0o000);
    try {
      scenario({ events: [init, BUILT] });
      const outcome = await runner().run(build(), never);
      expect(outcome).toMatchObject({ outcome: "failed", failureCode: "workspace" });
      expect(existsSync(recordPath)).toBe(false);
      expect(said()).toContain("could not restore the saved edits of build #12");
    } finally {
      chmodSync(patch(), 0o600);
    }
    expect(existsSync(patch())).toBe(true);
  });

  it("a failed save is logged, leaves the outcome as a question, and keeps the earlier patch", async () => {
    await ask();
    const earlier = readFileSync(patch(), "utf8");
    // Without the ref it measures from, the save fails. A run can do that to its own worktree; here it stands for any failure.
    scenario({ events: [init, QUESTION], files: { "more.txt": "x\n" }, git: [["update-ref", "-d", "refs/remotes/origin/trunk"]] });
    try {
      const outcome = await runner().run(build(), never);
      expect(outcome.outcome).toBe("question");
      expect(said()).toContain("could not save the edits of build #12");
      expect(readFileSync(patch(), "utf8")).toBe(earlier);
    } finally {
      git(repo.workdir, "fetch", "--quiet", "origin");
    }
  });

  it("never logs what is in a patch", async () => {
    scenario({ events: [init, QUESTION], files: { "secret.txt": "private-client-code\n" } });
    await runner().run(build(), never);
    scenario({ events: [init, BUILT] });
    await runner().run(build(), never);
    expect(said()).not.toContain("private-client-code");
    expect(said()).not.toContain("secret.txt");
  });

  it("makes no ref and pushes nothing: origin and the clone's branches are as they were", async () => {
    // The run's own branch, which the kept worktree has checked out, is the only one that may be new.
    const refs = (): string => git(repo.workdir, "for-each-ref", "--format=%(refname) %(objectname)").split("\n").filter((line) => !line.includes("krispy-run/12")).join("\n");
    const before = refs();
    const remote = git(repo.origin, "for-each-ref");
    await ask();
    expect(git(repo.origin, "for-each-ref")).toBe(remote);
    expect(git(repo.workdir, "stash", "list")).toBe("");
    expect(git(repo.workdir, "status", "--porcelain")).toBe("");
    expect(refs()).toBe(before);
  });

  describe("a run cut short (#124)", () => {
    const crash = { events: [init], exitCode: 1, files: EDITS };
    const hang = { events: [init], hang: true, files: EDITS };

    /** The next run of the step, which finishes: it must find the edits. */
    async function handedOver(make: () => RunRequest, finished: unknown, prompt: string): Promise<void> {
      scenario({ events: [init, finished], read: READ });
      expect((await runner().run(make(), never)).outcome).toBe("done");
      expect(seen().argv[1]).toBe(`${prompt} saved=restored`);
      expect(seen().contents["new.txt"]).toBe(EDITS["new.txt"]);
      expect(seen().contents["README.md"]).toBe(EDITS["README.md"]);
    }

    it("a build that timed out hands its edits to the next run", async () => {
      scenario(hang);
      const outcome = await runner({ timeoutMs: 1500 }).run(build(), never);
      expect(outcome).toMatchObject({ outcome: "timeout", editsKept: true });
      expect(existsSync(patch())).toBe(true);
      expect(existsSync(worktreePath(repo.workdir, 12))).toBe(false);
      await handedOver(build, BUILT, "/build 12");
    });

    it("a fix that crashed hands its edits to the next run", async () => {
      scenario(crash);
      const outcome = await runner().run(fix(), never);
      expect(outcome).toMatchObject({ outcome: "failed", failureCode: "crashed", editsKept: true });
      expect(existsSync(patch(FIX_KEY))).toBe(true);
      await handedOver(fix, FIXED, "/fix-review 32 cap=5");
    });

    it("a build that ended without a result hands its edits to the next run", async () => {
      scenario({ events: [init, result("I did stuff.")], files: EDITS });
      expect(await runner().run(build(), never)).toMatchObject({ failureCode: "no-result", editsKept: true });
      await handedOver(build, BUILT, "/build 12");
    });

    const limitHit = {
      events: [init, result("You've hit your weekly limit · resets 10pm", { is_error: true })],
      exitCode: 1,
    };
    // Not a clean ending: a `fix` that ends cleanly is `done`, whatever it was refused.
    const refused = {
      events: [init, result("I stopped.", { permission_denials: [{ tool_name: "Bash", tool_use_id: "t9", tool_input: { command: "pnpm x" } }] })],
      exitCode: 1,
    };

    describe.each([
      ["build", build, BUILD_KEY, BUILT, "/build 12"],
      ["fix", fix, FIX_KEY, FIXED, "/fix-review 32 cap=5"],
    ] as const)("a %s", (_command, make, key, finished, prompt) => {
      it.each([
        ["hit the usage limit", limitHit, "usage-limit"],
        ["was refused a command", refused, "tool-refused"],
      ] as const)("that %s hands its edits to the next run (#153)", async (_name, shape, code) => {
        scenario({ ...shape, files: EDITS });
        expect(await runner().run(make(), never)).toMatchObject({ outcome: "failed", failureCode: code, editsKept: true });
        expect(existsSync(patch(key))).toBe(true);
        await handedOver(make, finished, prompt);
      });
    });

    it("keeps the first run's edits through a second usage limit that adds nothing (#153)", async () => {
      scenario({ ...limitHit, files: EDITS });
      await runner().run(build(), never);
      scenario(limitHit);
      expect((await runner().run(build(), never)).failureCode).toBe("usage-limit");
      await handedOver(build, BUILT, "/build 12");
    });

    it("says nothing was kept when there was nothing to save", async () => {
      scenario({ events: [init], exitCode: 1 });
      expect(await runner().run(build(), never)).not.toHaveProperty("editsKept");
    });

    it("doesn't mark a question as kept: its comment is the run's own", async () => {
      scenario({ events: [init, QUESTION], files: EDITS });
      expect(await runner().run(build(), never)).not.toHaveProperty("editsKept");
    });

    it.each([
      ["a setup command failed", { setup: ["echo x > made.txt; exit 1"] }, {}, "failed"],
      ["setup ran out of time", { setup: ["echo x > made.txt; sleep 5"] }, { timeoutMs: 500 }, "timeout"],
      ["Claude Code couldn't be started", {}, { claudeBin: "/no/such/claude" }, "failed"],
    ] as const)("saves nothing when %s, before Claude ran", async (_name, settings, options, ending) => {
      scenario(hang);
      const outcome = await runner(options).run(build({ project: project(settings) }), never);
      expect(outcome.outcome).toBe(ending);
      expect(outcome).not.toHaveProperty("editsKept");
      expect(existsSync(patch())).toBe(false);
    });

    it.each([
      ["timeout", { events: [init], hang: true, files: { "more.txt": "x\n" } }, { timeoutMs: 1500 }, { outcome: "timeout" }],
      ["crash", { events: [init], exitCode: 1, files: { "more.txt": "x\n" } }, {}, { outcome: "failed", failureCode: "crashed" }],
    ] as const)("a save over its time limit after a %s is logged, ends the run as it did and keeps the earlier patch", async (_name, shape, options, ending) => {
      await ask();
      const earlier = readFileSync(patch(), "utf8");
      scenario(shape);
      const outcome = await runner({ ...options, saveLimitMs: 1 }).run(build(), never);
      expect(outcome).toMatchObject(ending);
      expect(outcome).not.toHaveProperty("editsKept");
      expect(said()).toContain("could not save the edits of build #12");
      expect(said()).toContain("the time limit passed");
      expect(readFileSync(patch(), "utf8")).toBe(earlier);
      expect(readdirSync(join(repo.workdir, SAVED_DIR))).toEqual([basename(patch())]);
    });

    it("gives a question's save no time limit", async () => {
      scenario({ events: [init, QUESTION], files: EDITS });
      await runner({ saveLimitMs: 1 }).run(build(), never);
      expect(existsSync(patch())).toBe(true);
    });
  });

  describe("removes stale patches", () => {
    const stale = (name: string, days: number): string => {
      const dir = join(repo.workdir, SAVED_DIR);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, name);
      writeFileSync(file, "an old patch");
      const when = (Date.now() - days * 86_400_000) / 1000;
      utimesSync(file, when, when);
      return file;
    };

    it.each([
      ["pickup", pickup, planText],
      ["review", review, "Reviewed."],
      ["build", build, "PR.\n<!-- krispy:result=pr pr=32 -->"],
    ] as const)(`when a %s starts, those older than ${SAVED_WORK_DAYS} days, and logs which`, async (_name, make, text) => {
      const old = stale("issue-99-build.patch", SAVED_WORK_DAYS + 1);
      const recent = stale("issue-98-fix-4.patch", SAVED_WORK_DAYS - 1);
      scenario({ events: [init, result(text)] });
      await runner().run(make(), never);
      expect(existsSync(old)).toBe(false);
      expect(existsSync(recent)).toBe(true);
      expect(said()).toContain("removed saved work issue-99-build.patch: older than 14 days");
    });

    it("starts clean when the edits were saved longer ago than that", async () => {
      await ask();
      const old = (Date.now() - (SAVED_WORK_DAYS + 1) * 86_400_000) / 1000;
      utimesSync(patch(), old, old);
      scenario({ events: [init, BUILT], read: READ });
      await runner().run(build({ answerCommentIds: [501] }), never);
      expect(seen().argv[1]).toBe("/build 12 answers=501");
      expect(seen().status).toEqual([]);
    });
  });
});

describe("edits kept when the default branch has moved (#77)", () => {
  // Its own repository: moving trunk would break every other test's idea of where it is.
  let own: RepoFixture;
  beforeEach(() => {
    own = makeRepoFixture();
  });
  afterEach(() => own.cleanup());
  const ownBuild = (over: Partial<RunRequest> = {}): RunRequest => build({ project: project({ workdir: own.workdir }), ...over });
  const moveTrunk = (file: string, text: string): void => {
    const other = join(own.root, "other");
    git(own.root, "clone", own.origin, other);
    writeFileSync(join(other, file), text);
    git(other, "add", ".");
    git(other, "commit", "-m", `change ${file}`);
    git(other, "push", "origin", "trunk");
  };
  const QUESTION = result("Which one?\n<!-- krispy:result=question -->");
  const BUILT = result("PR.\n<!-- krispy:result=pr pr=32 -->");

  it("still restores edits that don't touch what changed", async () => {
    scenario({ events: [init, QUESTION], files: { "mine.txt": "mine\n" } });
    expect((await runner().run(ownBuild(), never)).outcome).toBe("question");
    moveTrunk("theirs.txt", "theirs\n");
    scenario({ events: [init, BUILT], read: ["mine.txt", "theirs.txt"] });
    await runner().run(ownBuild(), never);
    expect(seen().argv[1]).toBe("/build 12 saved=restored");
    expect(seen().contents).toEqual({ "mine.txt": "mine\n", "theirs.txt": "theirs\n" });
  });

  it("tells the run when they don't apply: a clean tree, and the patch to read", async () => {
    scenario({ events: [init, QUESTION], files: { "README.md": "# my title\n", "mine.txt": "mine\n" } });
    expect((await runner().run(ownBuild(), never)).outcome).toBe("question");
    moveTrunk("README.md", "# their title\n");
    scenario({ events: [init, QUESTION], read: ["README.md", "mine.txt", SAVED_COPY] });
    expect((await runner().run(ownBuild(), never)).outcome).toBe("question");
    const ran = seen();
    expect(ran.argv[1]).toBe("/build 12 saved=conflict");
    expect(ran.status).toEqual([]);
    expect(ran.contents["README.md"]).toBe("# their title\n");
    expect(ran.contents["mine.txt"]).toBeNull();
    expect(ran.contents[SAVED_COPY]).toContain("# my title");
    expect(logs.join("\n")).toContain("build #12 didn't apply");
    // The run made no edits of its own, and asking again keeps the edits that didn't apply.
    const kept = savedPath(own.workdir, { ticket: 12, command: "build" });
    expect(readFileSync(kept, "utf8")).toContain("# my title");
    // They are still handed over next time, as a conflict again.
    scenario({ events: [init, BUILT], read: [SAVED_COPY] });
    await runner().run(ownBuild(), never);
    expect(seen().argv[1]).toBe("/build 12 saved=conflict");
  });
});

describe("a second question after edits that didn't apply (#83)", () => {
  // Its own repository, because the default branch and the PR's branch both move under the saved edits.
  let own: RepoFixture;
  beforeEach(() => {
    own = makeRepoFixture();
  });
  afterEach(() => own.cleanup());

  const QUESTION = result("Which one?\n<!-- krispy:result=question -->");
  const BUILT = result("PR.\n<!-- krispy:result=pr pr=32 -->");
  const FIXED = result("Fixed everything.");
  const READ = ["README.md", "mine.txt", "second.txt", SAVED_COPY, SAVED_OLDER_COPY];
  const said = (): string => logs.join("\n");

  describe.each([
    ["build", build, { ticket: 12, command: "build" }, BUILT, "/build 12", "trunk"],
    ["fix", fix, { ticket: 12, command: "fix", pr: 32 }, FIXED, "/fix-review 32 cap=5", "krispy/12-widgets"],
  ] as const)("a %s", (_name, base, key, finished, prompt, branch) => {
    const make = (over: Partial<RunRequest> = {}): RunRequest => base({ project: project({ workdir: own.workdir }), ...over });
    const newest = (): string => savedPath(own.workdir, key);
    const older = (): string => olderPath(own.workdir, key);
    const left = (): string[] => (existsSync(join(own.workdir, SAVED_DIR)) ? readdirSync(join(own.workdir, SAVED_DIR)).sort() : []);
    /** Someone else changes the file the saved edits touch, on the branch this step starts from. */
    const moveBranch = (): void => {
      const other = join(own.root, "other");
      git(own.root, "clone", own.origin, other);
      git(other, "switch", branch);
      writeFileSync(join(other, "README.md"), "# their title\n");
      git(other, "add", ".");
      git(other, "commit", "-m", "change README.md");
      git(other, "push", "origin", branch);
      rmSync(other, { recursive: true, force: true });
    };
    /** The first question leaves edits, the branch moves, and the second run is told they didn't apply. It asks again with edits of its own. */
    async function twoQuestions(): Promise<void> {
      scenario({ events: [init, QUESTION], files: { "README.md": "# my title\n", "mine.txt": "mine\n" } });
      expect((await runner().run(make(), never)).outcome).toBe("question");
      moveBranch();
      scenario({ events: [init, QUESTION], files: { "second.txt": "redone\n" }, read: READ });
      expect((await runner().run(make({ answerCommentIds: [501] }), never)).outcome).toBe("question");
      expect(seen().argv[1]).toBe(`${prompt} saved=conflict answers=501`);
    }

    it("loses neither the new edits nor the patch that didn't apply", async () => {
      await twoQuestions();
      expect(left()).toEqual([`${basename(newest())}`, `${basename(older())}`].sort());
      expect(readFileSync(newest(), "utf8")).toContain("second.txt");
      expect(readFileSync(newest(), "utf8")).not.toContain("# my title");
      expect(readFileSync(older(), "utf8")).toContain("# my title");
      expect(readFileSync(older(), "utf8")).toContain("mine.txt");
      expect(statSync(older()).mode & 0o777).toBe(0o600);
    });

    it("tells the next run about the older patch, and puts it in the worktree to read", async () => {
      await twoQuestions();
      scenario({ events: [init, finished], read: READ });
      expect((await runner().run(make({ answerCommentIds: [502] }), never)).outcome).toBe("done");
      const ran = seen();
      expect(ran.argv[1]).toBe(`${prompt} saved=restored older=kept answers=502`);
      expect(ran.status).toEqual(["?? second.txt"]);
      expect(ran.contents["second.txt"]).toBe("redone\n");
      expect(ran.contents["README.md"]).toBe("# their title\n");
      expect(ran.contents["mine.txt"]).toBeNull();
      expect(ran.contents[SAVED_COPY]).toBeNull();
      expect(ran.contents[SAVED_OLDER_COPY]).toContain("# my title");
      expect(ran.contents[SAVED_OLDER_COPY]).toContain("mine.txt");
      expect(said()).toContain(`${key.command} #12 has older saved edits that never applied`);
    });

    it("keeps both when the run told of the conflict crashes with edits of its own (#124)", async () => {
      scenario({ events: [init, QUESTION], files: { "README.md": "# my title\n", "mine.txt": "mine\n" } });
      expect((await runner().run(make(), never)).outcome).toBe("question");
      moveBranch();
      scenario({ events: [init], exitCode: 1, files: { "second.txt": "redone\n" } });
      expect(await runner().run(make(), never)).toMatchObject({ outcome: "failed", editsKept: true });
      expect(readFileSync(newest(), "utf8")).toContain("second.txt");
      expect(readFileSync(older(), "utf8")).toContain("# my title");
    });

    it("leaves the patch that didn't apply when the run told of the conflict hits the usage limit with no edits (#153)", async () => {
      scenario({ events: [init, QUESTION], files: { "README.md": "# my title\n", "mine.txt": "mine\n" } });
      expect((await runner().run(make(), never)).outcome).toBe("question");
      moveBranch();
      const before = readFileSync(newest(), "utf8");
      scenario({ events: [init, result("You've hit your weekly limit · resets 10pm", { is_error: true })], exitCode: 1 });
      const outcome = await runner().run(make(), never);
      expect(outcome).toMatchObject({ outcome: "failed", failureCode: "usage-limit" });
      expect(outcome).not.toHaveProperty("editsKept");
      expect(readFileSync(newest(), "utf8")).toBe(before);
    });

    it("removes both patches when a run of that step ends done", async () => {
      await twoQuestions();
      scenario({ events: [init, finished] });
      expect((await runner().run(make(), never)).outcome).toBe("done");
      expect(left()).toEqual([]);
    });

    it("keeps both through a run that fails, times out or is cancelled", async () => {
      await twoQuestions();
      const before = [readFileSync(newest(), "utf8"), readFileSync(older(), "utf8")];
      scenario({ events: [init], exitCode: 1 });
      expect((await runner().run(make(), never)).outcome).toBe("failed");
      scenario({ events: [init], hang: true });
      expect((await runner({ timeoutMs: 1500 }).run(make(), never)).outcome).toBe("timeout");
      expect([readFileSync(newest(), "utf8"), readFileSync(older(), "utf8")]).toEqual(before);
    });

    it("still tells the run when the newest edits were all undone and only the older patch is left", async () => {
      await twoQuestions();
      scenario({ events: [init, QUESTION], files: { "second.txt": null }, read: READ });
      expect((await runner().run(make(), never)).outcome).toBe("question");
      expect(existsSync(newest())).toBe(false);
      expect(existsSync(older())).toBe(true);
      scenario({ events: [init, finished], read: READ });
      await runner().run(make(), never);
      const ran = seen();
      expect(ran.argv[1]).toBe(`${prompt} older=kept`);
      expect(ran.status).toEqual([]);
      expect(ran.contents[SAVED_COPY]).toBeNull();
      expect(ran.contents[SAVED_OLDER_COPY]).toContain("# my title");
      expect(left()).toEqual([]);
    });

    it("keeps every patch that never applied when the branch moves a second time", async () => {
      await twoQuestions();
      const first = readFileSync(older(), "utf8");
      // The second run's edits touch a file the branch changes next.
      scenario({ events: [init, QUESTION], files: { "README.md": "# second title\n" } });
      expect((await runner().run(make(), never)).outcome).toBe("question");
      const second = readFileSync(newest(), "utf8");
      expect(second).toContain("# second title");
      const other = join(own.root, "other-again");
      git(own.root, "clone", own.origin, other);
      git(other, "switch", branch);
      writeFileSync(join(other, "README.md"), "# their later title\n");
      git(other, "add", ".");
      git(other, "commit", "-m", "change README.md again");
      git(other, "push", "origin", branch);
      scenario({ events: [init, QUESTION], files: { "third.txt": "three\n" }, read: [SAVED_OLDER_COPY, "third.txt"] });
      expect((await runner().run(make(), never)).outcome).toBe("question");
      expect(seen().argv[1]).toBe(`${prompt} saved=conflict older=kept`);
      expect(readFileSync(older(), "utf8")).toBe(first + second);
      expect(readFileSync(newest(), "utf8")).toContain("third.txt");
    });

    it("never logs what is in a patch", async () => {
      await twoQuestions();
      scenario({ events: [init, finished], read: READ });
      await runner().run(make(), never);
      expect(said()).not.toContain("# my title");
      expect(said()).not.toContain("mine.txt");
      expect(said()).not.toContain("redone");
    });
  });
});

describe("validateAllowedTools", () => {
  it.each([
    ["Read"],
    ["Bash(git status:*)"],
    ["Bash(git push origin:*)"],
    ["Bash(git push -u origin:*)"],
    ["Bash(git push --set-upstream origin:*)"],
    ["Bash(git fetch origin:*)"],
    ["Bash(git fetch origin)"],
    ["Bash(gh issue view:*)"],
    ["Bash(pnpm test)"],
    ["Bash(pnpm install --frozen-lockfile)"],
    ["Bash(pnpm run build:*)"],
    ["mcp__docs__search"],
    ["Edit"],
  ])("accepts %s", (rule) => {
    expect(() => validateAllowedTools([rule])).not.toThrow();
  });

  it.each(["env:*", "sudo:*", "xargs:*", "sh -c:*", "zsh:*", "eval:*", "?:*", "[a]b:*"])("rejects Bash(%s)", (spec) => {
    expect(() => validateAllowedTools([`Bash(${spec})`])).toThrow(RunnerConfigError);
  });

  it("rejects a Bash rule whatever its case", () => {
    expect(() => validateAllowedTools(["bash"])).toThrow(RunnerConfigError);
  });

  it.each(["node:*", "npx:*", "python:*", "perl:*", "ruby:*", "bun:*", "docker:*", "curl:*", "wget:*", "ssh:*", "make:*"])(
    "rejects Bash(%s), which runs any code or sends data anywhere",
    (spec) => {
      expect(() => validateAllowedTools([`Bash(${spec})`])).toThrow(RunnerConfigError);
    },
  );

  it("allows the example config's list", () => {
    const text = readFileSync(new URL("../../config/project.example.yaml", import.meta.url), "utf8");
    const tools = [...text.matchAll(/^ {2}- (.+)$/gm)].map((m) => m[1] ?? "").filter((rule) => /^(Read|Grep|Glob|Write|Edit|Agent|Bash\()/.test(rule));
    expect(tools.length).toBeGreaterThan(5);
    expect(() => validateAllowedTools(tools)).not.toThrow();
  });
});
