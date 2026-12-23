import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { projectSchema, type Project } from "../config.js";
import { TokenUnavailableError, type TokenProvider } from "../github/token.js";
import { failureCodeOf, type RunRequest } from "../runner.js";
import type { ProcessRef } from "../state.js";
import { makeRepoFixture, type RepoFixture } from "../testing/repo-fixture.js";
import { LocalRunner, type LocalRunnerOptions } from "./local.js";
import { SAVED_COPY, SAVED_DIR, savedPath } from "./saved.js";
import { runShellCommand } from "./setup.js";
import { removeWorktree, worktreePath } from "./worktree.js";

// The project's `setup` commands (#76), run by `LocalRunner` with real `sh` and the fake Claude.

describe("runShellCommand (#117)", () => {
  it("gives the command exactly the environment it was passed, so no SLOT unless the caller adds one", async () => {
    const { exit, stdout } = await runShellCommand({
      command: 'echo "slot=$SLOT only=$ONLY"',
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? "", ONLY: "this" },
      timeoutMs: 10_000,
      graceMs: 300,
      signal: new AbortController().signal,
      redactText: (text) => text,
      log: () => undefined,
    });
    expect(exit.code).toBe(0);
    expect(stdout).toBe("slot= only=this\n");
  });
});

const FAKE_CLAUDE = fileURLToPath(new URL("../testing/fake-claude.mjs", import.meta.url));
// Built at run time: a token-shaped literal in the source is what gitleaks looks for.
const TOKEN = ["ghp", "FAKE" + "0".repeat(32)].join("_");
const SESSION = "11111111-2222-3333-4444-555555555555";
const init = { type: "system", subtype: "init", session_id: SESSION };
const result = (text: string): unknown => ({ type: "result", is_error: false, result: text, session_id: SESSION });
const BUILT = result("PR.\n<!-- krispy:result=pr pr=32 -->");
const tokens: TokenProvider = { getToken: async () => TOKEN };

let repo: RepoFixture;
let scenarioPath: string;
let recordPath: string;
let logFile: string;
let pidFile: string;
let logs: string[];

beforeAll(() => {
  repo = makeRepoFixture();
  scenarioPath = join(repo.root, "scenario.json");
  recordPath = join(repo.root, "record.json");
  logFile = join(repo.root, "setup.log");
  pidFile = join(repo.root, "setup.pid");
});
afterAll(() => repo.cleanup());
beforeEach(async () => {
  logs = [];
  for (const file of [recordPath, logFile, pidFile]) rmSync(file, { force: true });
  await removeWorktree(repo.workdir, 12, { PATH: process.env.PATH ?? "" });
});

const scenario = (value: object): void => writeFileSync(scenarioPath, JSON.stringify(value));
const seen = (): { hasToken: boolean; tokenVars: string[]; pid: number } => JSON.parse(readFileSync(recordPath, "utf8")) as never;
const written = (): string => (existsSync(logFile) ? readFileSync(logFile, "utf8") : "");
const lines = (): string[] => written().split("\n").filter((line) => line !== "");
const said = (): string => logs.join("\n");

function project(setup: string[]): Project {
  return projectSchema.parse({
    id: "widgets",
    repo: "acme/widgets",
    workdir: repo.workdir,
    commandUserIds: [1001],
    reviewerBotUserId: 2002,
    allowedTools: ["Read", "Bash(git status:*)"],
    setup,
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
      // Variables no child may inherit.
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

const request = (command: RunRequest["command"], setup: string[]): RunRequest => {
  const base = { project: project(setup), ticket: 12 };
  switch (command) {
    case "pickup":
      return { ...base, command, branch: { kind: "new" } };
    case "build":
      return { ...base, command, branch: { kind: "new" } };
    case "review":
      return { ...base, command, pr: 32, branch: { kind: "new" } };
    case "fix":
    case "sync":
      return { ...base, command, pr: 32, branch: { kind: "existing", name: "krispy/12-widgets" } };
  }
};

const live = (pid: number): boolean => {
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
const quoted = (path: string): string => `"${path}"`;
const note = (text: string): string => `echo ${text} >> ${quoted(logFile)}`;

describe("setup commands (#76)", () => {
  describe.each(["build", "fix"] as const)("before a %s", (command) => {
    it("run in order, in the worktree, before Claude starts", async () => {
      scenario({ events: [init, BUILT] });
      const outcome = await runner().run(
        request(command, [
          `pwd -P >> ${quoted(logFile)}`,
          `test ! -e ${quoted(recordPath)} && ${note("first-before-claude")}`,
          note("second"),
          `test ! -e ${quoted(recordPath)} && ${note("third-before-claude")}`,
        ]),
        never,
      );
      expect(outcome.outcome).toBe("done");
      expect(lines()).toEqual([
        join(realpathSync(repo.workdir), ".krispy/worktrees/issue-12"),
        "first-before-claude",
        "second",
        "third-before-claude",
      ]);
      // Claude ran after them, in the same worktree.
      expect(existsSync(recordPath)).toBe(true);
    });
  });

  describe.each(["pickup", "review"] as const)("before a %s", (command) => {
    it("don't run, even a list that would fail", async () => {
      scenario({ events: [init, result(command === "pickup" ? "Plan.\n<!-- krispy:plan id=p12-202611290648 -->" : "Reviewed.")] });
      const outcome = await runner().run(request(command, [`${note("ran")}; exit 1`]), never);
      expect(outcome.outcome).toBe("done");
      expect(written()).toBe("");
      expect(existsSync(recordPath)).toBe(true);
    });
  });

  it("get no token in their environment, and SLOT is 1, while Claude still gets the token", async () => {
    scenario({ events: [init, BUILT] });
    const names = join(repo.root, "setup-env.txt");
    const slot = join(repo.root, "setup-slot.txt");
    const outcome = await runner().run(
      request("build", [`env | cut -d= -f1 > ${quoted(names)}`, `echo "slot=\${SLOT}" > ${quoted(slot)}`]),
      never,
    );
    expect(outcome.outcome).toBe("done");
    const vars = readFileSync(names, "utf8").split("\n");
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GH_HOST", "GH_ENTERPRISE_TOKEN"]) expect(vars).not.toContain(name);
    expect(vars.filter((name) => /^(GH|GITHUB)_/.test(name))).toEqual([]);
    expect(vars).toContain("SLOT");
    expect(readFileSync(slot, "utf8").trim()).toBe("slot=1");
    expect(seen().hasToken).toBe(true);
    expect(seen().tokenVars).toContain("GH_TOKEN");
    rmSync(names);
    rmSync(slot);
  });

  it("a failing command stops the run: later commands and Claude never run, and the log names it", async () => {
    scenario({ events: [init, BUILT] });
    const outcome = await runner().run(
      request("build", [note("one"), "echo out-text; echo err-text >&2; exit 1", note("three")]),
      never,
    );
    expect(outcome.outcome).toBe("failed");
    expect(outcome.failureCode).toBe("setup-command");
    expect(lines()).toEqual(["one"]);
    expect(existsSync(recordPath)).toBe(false);
    expect(existsSync(worktreePath(repo.workdir, 12))).toBe(true);
    const log = said();
    expect(log).toContain("setup command 2 of 3: echo out-text; echo err-text >&2; exit 1");
    expect(log).toContain("failed (exit 1)");
    expect(log).toContain("stdout: out-text");
    expect(log).toContain("stderr: err-text");
    expect(log).toContain("Claude Code was not started");
  });

  it("a command ended by a signal is a failure too", async () => {
    scenario({ events: [init, BUILT] });
    const outcome = await runner().run(request("build", ["kill -9 $$"]), never);
    expect(outcome).toMatchObject({ outcome: "failed", failureCode: "setup-command" });
    expect(said()).toContain("was ended by a signal");
    expect(existsSync(recordPath)).toBe(false);
  });

  it("redacts the token from the output, whole and split across two writes", async () => {
    scenario({ events: [init, BUILT] });
    const half = Math.floor(TOKEN.length / 2);
    for (const command of [
      `echo ${TOKEN}; echo ${TOKEN} >&2; exit 1`,
      `printf %s ${TOKEN.slice(0, half)}; sleep 0.3; printf %s ${TOKEN.slice(half)}; exit 1`,
    ]) {
      logs.length = 0;
      const outcome = await runner().run(request("build", [command]), never);
      expect(outcome.outcome).toBe("failed");
      // The command's own text may hold pieces of the token here; what it printed may not.
      const printed = said().slice(said().indexOf("stdout:"));
      expect(printed).toContain("[redacted]");
      expect(printed).not.toContain("ghp_");
      expect(printed).not.toMatch(/0{8}/);
      expect(JSON.stringify(outcome)).not.toContain("ghp_");
    }
  });

  it("redacts the token when the 4096-character cut would split it", async () => {
    scenario({ events: [init, BUILT] });
    // The token comes first and 4090 more characters follow, so a cut made before redacting would leave part of it.
    const outcome = await runner().run(
      request("build", [`echo ${TOKEN}; head -c 4090 /dev/zero | tr '\\0' B; exit 1`]),
      never,
    );
    expect(outcome.outcome).toBe("failed");
    const log = said();
    expect(log).toContain("stdout: ");
    expect(log).not.toContain("ghp_");
    expect(log).not.toMatch(/0{8}/);
    expect(log).toContain("B".repeat(4000));
  });

  it("a hanging command ends the run as timeout at the limit, and its whole process group dies", async () => {
    scenario({ events: [init, BUILT] });
    const outcome = await runner({ timeoutMs: 600 }).run(
      request("build", [`echo waiting-for-db; echo db-not-ready >&2; sleep 300 & echo $! > ${quoted(pidFile)}; wait`]),
      never,
    );
    expect(outcome.outcome).toBe("timeout");
    expect(existsSync(recordPath)).toBe(false);
    expect(said()).toContain("ran out of time during setup command 1 of 1");
    // What it printed before the limit is in the log: a hung command is where the last output helps most.
    expect(said()).toContain("stdout: waiting-for-db");
    expect(said()).toContain("stderr: db-not-ready");
    const grandchild = Number(readFileSync(pidFile, "utf8").trim());
    await until(() => !live(grandchild));
    // A run that timed out leaves nothing behind.
    expect(existsSync(worktreePath(repo.workdir, 12))).toBe(false);
  });

  it("a command that leaves a process in its own session holding the output doesn't hang the run", async ({ onTestFinished }) => {
    scenario({ events: [init, BUILT] });
    const abort = new AbortController();
    const strayPid = (): number => {
      const text = existsSync(pidFile) ? readFileSync(pidFile, "utf8").trim() : "";
      return /^\d+$/.test(text) ? Number(text) : 0;
    };
    // Without the bounded wait after `exit` in `child.ts`, the run never settles and this test ends by vitest's own
    // timeout. A `finally` wouldn't run then, so the clean-up is registered here: stop the stray first (its open pipes are
    // what keeps the run going), then end the run and wait for it, so it can't touch the next test's files.
    let running: Promise<unknown> = Promise.resolve();
    onTestFinished(async () => {
      const stray = strayPid();
      if (stray > 0 && live(stray)) process.kill(stray, "SIGKILL");
      abort.abort();
      await running.catch(() => undefined);
    });

    const started = Date.now();
    // The child writes its own PID once it is in its own session, and the shell stays until then. A shell that exited
    // sooner could have its group killed before `setsid` ran, and the run would pass without meeting a detached stray.
    // It still holds the shell's output pipes, which is the situation that used to hang.
    const command = `setsid sh -c 'echo $$ > ${quoted(pidFile)}; exec sleep 300' & until test -s ${quoted(pidFile)}; do kill -0 $! || exit 1; sleep 0.02; done`;
    const pending = runner({ timeoutMs: 20_000 }).run(request("build", [command]), abort.signal);
    running = pending;
    const outcome = await pending;
    // The command itself succeeded, so the run went on to Claude, and it didn't wait for the stray or for the limit.
    expect(outcome.outcome).toBe("done");
    expect(existsSync(recordPath)).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
    // The stray outlived its command: the run stopped waiting for it, and didn't stop it.
    const stray = strayPid();
    expect(stray).toBeGreaterThan(0);
    expect(live(stray)).toBe(true);
  });

  it("an abort during setup ends the run as cancelled and Claude never starts", async () => {
    scenario({ events: [init, BUILT] });
    const abort = new AbortController();
    const running = runner().run(request("build", [`echo $$ > ${quoted(pidFile)}; sleep 300`, note("after")]), abort.signal);
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
    abort.abort();
    expect((await running).outcome).toBe("cancelled");
    expect(existsSync(recordPath)).toBe(false);
    expect(written()).toBe("");
    expect(existsSync(worktreePath(repo.workdir, 12))).toBe(false);
  });

  it("an abort that is already in effect before setup starts runs no command", async () => {
    scenario({ events: [init, BUILT] });
    const abort = new AbortController();
    abort.abort();
    expect((await runner().run(request("build", [note("never")]), abort.signal)).outcome).toBe("cancelled");
    expect(written()).toBe("");
  });

  it("setup and Claude share one time limit", async () => {
    // Setup takes 0.8 s of a 1.2 s limit, so a Claude that never ends is stopped after about 0.4 s, not 1.2 s more.
    scenario({ events: [init], hang: true });
    const outcome = await runner({ timeoutMs: 1200 }).run(request("build", ["sleep 0.8"]), never);
    expect(outcome.outcome).toBe("timeout");
    expect(existsSync(recordPath)).toBe(true);
    expect(outcome.durationMs).toBeGreaterThanOrEqual(1100);
    expect(outcome.durationMs).toBeLessThan(1900);
  });

  it("a run whose setup used all of its time ends as timeout without starting Claude", async () => {
    scenario({ events: [init, BUILT] });
    const outcome = await runner({ timeoutMs: 500 }).run(request("build", ["sleep 0.45; sleep 0.2"]), never);
    expect(outcome.outcome).toBe("timeout");
    expect(existsSync(recordPath)).toBe(false);
  });

  describe("onProcess", () => {
    it("is called for a setup command and then for Claude", async () => {
      scenario({ events: [init, BUILT], hang: true });
      const reported: ProcessRef[] = [];
      const abort = new AbortController();
      const running = runner().run(request("build", ["sleep 0.3", "sleep 0.3"]), abort.signal, {
        onProcess: async (ref) => {
          reported.push(ref);
        },
      });
      await until(() => existsSync(recordPath));
      // Two setup commands, then Claude. The latest is Claude's: the one a restart would look for.
      expect(reported).toHaveLength(3);
      expect(reported.at(-1)?.pgid).toBe(seen().pid);
      expect(new Set(reported.map((ref) => ref.pgid)).size).toBe(3);
      abort.abort();
      expect((await running).outcome).toBe("cancelled");
    });

    it("lets stopLeftover stop a setup command a dead launcher left running", async () => {
      scenario({ events: [init, BUILT] });
      const reported: ProcessRef[] = [];
      const running = runner().run(request("build", [`echo $$ > ${quoted(pidFile)}; sleep 300`]), never, {
        onProcess: async (ref) => {
          reported.push(ref);
        },
      });
      await until(() => reported.length > 0 && existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
      const child = Number(readFileSync(pidFile, "utf8").trim());
      expect(live(child)).toBe(true);
      await expect(runner().stopLeftover(reported[0] as ProcessRef)).resolves.toBe("stopped");
      await until(() => !live(child));
      // It was killed from outside, so it is a failed command and Claude never starts.
      expect(await running).toMatchObject({ outcome: "failed", failureCode: "setup-command" });
      expect(existsSync(recordPath)).toBe(false);
    });

    it("when it rejects during setup, the command is stopped, Claude never starts and the run ends failed with no code", async () => {
      scenario({ events: [init, BUILT] });
      let child: number | null = null;
      const outcome = await runner().run(request("build", [`echo $$ > ${quoted(pidFile)}; sleep 300`]), never, {
        onProcess: async (ref) => {
          child = ref.pgid;
          throw new Error("disk full");
        },
      });
      expect(outcome.outcome).toBe("failed");
      expect(outcome.failureCode).toBeUndefined();
      expect(existsSync(recordPath)).toBe(false);
      expect(child).not.toBeNull();
      await until(() => child !== null && !live(child));
      expect(said()).toContain("could not record the run's process");
    });
  });

  describe("and the edits an earlier run saved (#77)", () => {
    const QUESTION = result("Which one?\n<!-- krispy:result=question -->");
    const patch = (): string => savedPath(repo.workdir, { ticket: 12, command: "build" });
    const seenStatus = (): { status: string[]; contents: { [path: string]: string | null }; argv: string[] } => JSON.parse(readFileSync(recordPath, "utf8")) as never;
    const base = { PATH: process.env.PATH ?? "" };

    afterEach(() => {
      rmSync(join(repo.workdir, SAVED_DIR), { recursive: true, force: true });
    });

    it("go on after setup: setup sees a clean tree and Claude sees the edits", async () => {
      scenario({ events: [init, QUESTION], files: { "new.txt": "kept\n", "README.md": "# widgets\nedited\n" } });
      expect((await runner().run(request("build", []), never)).outcome).toBe("question");
      expect(existsSync(patch())).toBe(true);

      const during = join(repo.root, "setup-status.txt");
      scenario({ events: [init, BUILT], read: ["new.txt", "README.md"] });
      const outcome = await runner().run(
        request("build", [`git status --porcelain -uall > ${quoted(during)}`, `ls new.txt >> ${quoted(during)} 2>&1; true`]),
        never,
      );
      expect(outcome.outcome).toBe("done");
      // Setup ran on the fresh copy: nothing changed, and the saved file wasn't there yet.
      const text = readFileSync(during, "utf8");
      expect(text).toMatch(/^ls: cannot access 'new.txt'|No such file/m);
      expect(text).not.toContain("README.md");
      // Claude ran after the edits were put back.
      expect(seenStatus().argv[1]).toBe("/build 12 saved=restored");
      expect(seenStatus().status.sort()).toEqual([" M README.md", "?? new.txt"]);
      expect(seenStatus().contents["new.txt"]).toBe("kept\n");
      rmSync(during);
    });

    it("a setup that fails keeps the patch for the next run", async () => {
      scenario({ events: [init, QUESTION], files: { "new.txt": "kept\n" } });
      await runner().run(request("build", []), never);
      const earlier = readFileSync(patch(), "utf8");
      rmSync(recordPath);

      scenario({ events: [init, BUILT] });
      const failed = await runner().run(request("build", ["exit 1"]), never);
      expect(failed).toMatchObject({ outcome: "failed", failureCode: "setup-command" });
      expect(existsSync(recordPath)).toBe(false);
      expect(readFileSync(patch(), "utf8")).toBe(earlier);

      scenario({ events: [init, BUILT], read: ["new.txt"] });
      await runner().run(request("build", []), never);
      expect(seenStatus().argv[1]).toBe("/build 12 saved=restored");
      expect(seenStatus().contents["new.txt"]).toBe("kept\n");
    });

    it("a setup that is out of time keeps the patch too", async () => {
      scenario({ events: [init, QUESTION], files: { "new.txt": "kept\n" } });
      await runner().run(request("build", []), never);
      scenario({ events: [init, BUILT] });
      expect((await runner({ timeoutMs: 500 }).run(request("build", ["sleep 0.45; sleep 0.2"]), never)).outcome).toBe("timeout");
      expect(existsSync(patch())).toBe(true);
    });

    it("the packages setup installed survive a restore that doesn't apply", async () => {
      appendFileSync(join(repo.workdir, ".git/info/exclude"), "node_modules/\n");
      scenario({ events: [init, QUESTION], files: { "README.md": "# mine\n" } });
      await runner().run(request("build", []), never);
      // The default branch moves under the saved edit.
      const other = join(repo.root, "other");
      execFileSync("git", ["clone", "--quiet", repo.origin, other], { env: base });
      writeFileSync(join(other, "README.md"), "# theirs\n");
      for (const args of [["add", "."], ["commit", "-qm", "theirs"], ["push", "-q", "origin", "trunk"]]) {
        execFileSync("git", args, { cwd: other, env: { ...base, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" } });
      }
      scenario({ events: [init, BUILT], read: ["node_modules/pkg/index.js", "README.md"] });
      await runner().run(request("build", ["mkdir -p node_modules/pkg && echo installed > node_modules/pkg/index.js"]), never);
      const ran = seenStatus();
      expect(ran.argv[1]).toBe("/build 12 saved=conflict");
      expect(ran.contents["node_modules/pkg/index.js"]).toBe("installed\n");
      expect(ran.contents["README.md"]).toBe("# theirs\n");
      expect(ran.status).toEqual([]);
      rmSync(other, { recursive: true, force: true });
    });

    describe.each(["build", "fix"] as const)("what setup changed is not saved as the run's edits, for a %s (#93)", (command) => {
      const key = (): string => savedPath(repo.workdir, command === "build" ? { ticket: 12, command } : { ticket: 12, command, pr: 32 });
      const setup = (round: string): string[] => [`echo 'setup ${round}' > README.md`, `echo ${round} > generated.txt`, `echo "line 1\nline 2\nline 3" > notes.txt`];

      it("restores the edits and leaves setup's own files as the new run's setup made them, with no conflict", async () => {
        scenario({ events: [init, QUESTION], files: { "mine.txt": "mine\n" } });
        expect((await runner().run(request(command, setup("one")), never)).outcome).toBe("question");
        // The patch holds the run's file only. Setup rewrote a tracked file and made two others, none of them the run's.
        const saved = readFileSync(key(), "utf8");
        expect(saved).toContain("mine.txt");
        for (const left of ["README.md", "generated.txt", "notes.txt", "setup one"]) expect(saved).not.toContain(left);

        // The next setup makes different content, as a project that stamps a file on every run does.
        scenario({ events: [init, BUILT], read: ["README.md", "generated.txt", "mine.txt"] });
        await runner().run(request(command, setup("two")), never);
        const ran = seenStatus();
        expect(ran.argv[1]).toMatch(/ saved=restored$/);
        expect(ran.contents["README.md"]).toBe("setup two\n");
        expect(ran.contents["generated.txt"]).toBe("two\n");
        expect(ran.contents["mine.txt"]).toBe("mine\n");
        expect(ran.status.sort()).toEqual([" M README.md", "?? generated.txt", "?? mine.txt", "?? notes.txt"]);
      });

      it("keeps a run's edit to a file setup made, and puts it back on the file the next setup makes", async () => {
        scenario({ events: [init, QUESTION], files: { "notes.txt": "line 1\nline 2\nmy line\n" } });
        expect((await runner().run(request(command, setup("one")), never)).outcome).toBe("question");
        const saved = readFileSync(key(), "utf8");
        expect(saved).toContain("my line");
        expect(saved).not.toContain("README.md");

        scenario({ events: [init, BUILT], read: ["README.md", "notes.txt"] });
        await runner().run(request(command, setup("two")), never);
        const ran = seenStatus();
        expect(ran.argv[1]).toMatch(/ saved=restored$/);
        expect(ran.contents["notes.txt"]).toBe("line 1\nline 2\nmy line\n");
        expect(ran.contents["README.md"]).toBe("setup two\n");
      });

      it("saves nothing when the run changed nothing, though setup did", async () => {
        scenario({ events: [init, QUESTION] });
        expect((await runner().run(request(command, setup("one")), never)).outcome).toBe("question");
        expect(existsSync(key())).toBe(false);
        expect(said()).toContain("left no edits to save");
      });
    });

    it("a setup command that changes a file the edits touch causes a conflict, with no branch moved (#83)", async () => {
      appendFileSync(join(repo.workdir, ".git/info/exclude"), "node_modules/\n");
      scenario({ events: [init, QUESTION], files: { "README.md": "# mine\n" } });
      await runner().run(request("build", []), never);

      scenario({ events: [init, BUILT], read: ["README.md", "generated.txt", "node_modules/pkg/index.js", SAVED_COPY] });
      await runner().run(
        request("build", [
          "echo '# changed by setup' > README.md",
          "echo generated > generated.txt",
          "mkdir -p node_modules/pkg && echo installed > node_modules/pkg/index.js",
        ]),
        never,
      );
      const ran = seenStatus();
      expect(ran.argv[1]).toBe("/build 12 saved=conflict");
      // The cleanup dropped what setup changed in a tracked file and the unignored file it made, and left the ignored ones.
      // The file is as the default branch has it, not as setup left it (an earlier test may have moved that branch).
      const onTrunk = execFileSync("git", ["show", "origin/trunk:README.md"], { cwd: repo.workdir, env: base, encoding: "utf8" });
      expect(ran.contents["README.md"]).toBe(onTrunk);
      expect(ran.contents["README.md"]).not.toContain("changed by setup");
      expect(ran.contents["generated.txt"]).toBeNull();
      expect(ran.contents["node_modules/pkg/index.js"]).toBe("installed\n");
      expect(ran.status).toEqual([]);
      // The patch was handed over whole, for the run to read.
      expect(ran.contents[SAVED_COPY]).toContain("# mine");
    });
  });

  it("with no setup list, nothing extra runs and the run is as before", async () => {
    scenario({ events: [init, BUILT] });
    expect((await runner().run(request("build", []), never)).outcome).toBe("done");
    expect(written()).toBe("");
  });

  it("a run that can't get a token still throws before any command runs", async () => {
    const failing: TokenProvider = {
      getToken: async () => {
        throw new TokenUnavailableError();
      },
    };
    const error: unknown = await runner({ tokens: failing })
      .run(request("build", [note("never")]), never)
      .catch((err: unknown) => err);
    expect(failureCodeOf(error)).toBe("no-token");
    expect(written()).toBe("");
  });
});
