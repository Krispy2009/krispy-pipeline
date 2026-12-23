import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { configDir, loadProjects, type Project } from "./config.js";
import { redact } from "./github/errors.js";
import type { TokenProvider } from "./github/token.js";
import { checkLauncherConfig, launcherConfigPath, loadLauncherConfig } from "./launcher-config.js";
import { redactSecrets } from "./log.js";
import { checkParts } from "./main.js";
import { commandCoverage } from "./runners/command-coverage.js";
import { runSetup, runShellCommand } from "./runners/setup.js";
import { createCheckWorktree, ignoresKrispyDir, originMatches, originUrl, removeCheckWorktree } from "./runners/worktree.js";

/**
 * `pnpm check-project <id>` (#117): tries a project's settings before its first ticket, and prints one line per check. It
 * fixes nothing and never starts Claude Code. It runs the project's real `setup` and `checks` commands, so it can start
 * containers and run migrations, as a build does.
 *
 * Output goes to stdout only and names real repos, so it is never written into this repo (ADR 0002). The token is read
 * only to mask it: no command gets it in its environment (ADR 0008 rule 3).
 */

export const USAGE = "usage: pnpm check-project <project id>";

/** The `git rm` a build may need, with a file name after it, and the rule that allows it. */
const REMOVE_COMMAND = "git rm README.md";
const REMOVE_RULE = "Bash(git rm:*)";

/** How many lines of a failed command's output are shown, for stdout and for stderr each. */
const SHOWN_LINES = 20;

export interface DoctorIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface DoctorDeps {
  io: DoctorIo;
  env?: NodeJS.ProcessEnv;
  tokens?: TokenProvider;
  /** Whether `origin` of the workdir is the project's repo. Defaults to a GitHub URL check. */
  checkOrigin?: (url: string, repo: string) => boolean;
  /** Aborting it stops the command that is running. The worktree is still removed. */
  signal?: AbortSignal;
  now?: () => number;
  /** Overrides the project's `runMinutes`, in milliseconds. For tests. */
  timeoutMs?: number;
  graceMs?: number;
  /** This repo's folder, whose tools are taken off the `PATH`. */
  ownRoot?: string;
}

/**
 * `env` without what running through a package script added: this repo's `node_modules/.bin` on the `PATH` and the
 * `npm_*` variables. With them a tool a project lacks could be found here, and its check would pass.
 */
export function cleanEnv(env: NodeJS.ProcessEnv, ownRoot: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith("npm_") || key === "PNPM_SCRIPT_SRC_DIR" || key === "INIT_CWD") continue;
    out[key] = value;
  }
  const root = resolve(ownRoot);
  if (out.PATH !== undefined) {
    out.PATH = out.PATH.split(delimiter)
      .filter((entry) => !(entry.endsWith("node-gyp-bin") || (resolve(entry).startsWith(root + sep) && entry.includes("node_modules"))))
      .join(delimiter);
  }
  return out;
}

/** Whether `name` is an executable file in a folder of `path`. It is looked up, never run. */
function onPath(name: string, path: string): boolean {
  return path.split(delimiter).some((folder) => {
    if (!isAbsolute(folder)) return false;
    try {
      const file = join(folder, name);
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

type Mark = "✅" | "❌" | "⏭️";

class Report {
  passed = true;
  /** Set once the token is read, so every later line is masked. */
  secrets: string[] = [];

  constructor(private readonly io: DoctorIo) {}

  #print(line: string): void {
    this.io.stdout(`${redactSecrets(line, this.secrets)}\n`);
  }

  line(mark: Mark, name: string, detail?: string): void {
    if (mark !== "✅") this.passed = false;
    this.#print(`${mark} ${name}${detail === undefined ? "" : `: ${detail}`}`);
  }

  ok(name: string, detail?: string): void {
    this.line("✅", name, detail);
  }

  fail(name: string, detail: string): void {
    this.line("❌", name, detail);
  }

  skip(name: string, why: string): void {
    this.line("⏭️", name, `skipped, ${why}`);
  }

  /** Extra lines under a check: the end of what a command printed. */
  output(label: string, text: string): void {
    const lines = text.trimEnd().split("\n").slice(-SHOWN_LINES);
    if (text.trim() === "") return;
    for (const line of lines) this.#print(`    ${label}: ${line}`);
  }
}

/** The project's settings, as the launcher would load them, or why it wouldn't start with them. */
function loadProject(id: string, env: NodeJS.ProcessEnv): Project | { problem: string } {
  try {
    const projects = loadProjects(configDir(env));
    checkLauncherConfig(loadLauncherConfig(launcherConfigPath(env)), projects);
    return projects.find((project) => project.id === id) ?? { problem: `no project has the id ${JSON.stringify(id)}` };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : "unexpected error" };
  }
}

function coverageLine(report: Report, name: string, command: string, allow: readonly string[], add?: string): void {
  const coverage = commandCoverage(command, allow);
  switch (coverage.kind) {
    case "covered":
      return report.ok(name, `allowed by ${coverage.rule}`);
    case "denied":
      return report.fail(name, `the launcher always denies it (${coverage.rule}), so no rule can help`);
    case "compound":
      return report.fail(name, "it is more than one command; use one command or a package script");
    case "uncovered":
      return report.fail(name, `no rule allows it; add "${add ?? coverage.add}" to allowedTools`);
    case "unallowable":
      return report.fail(name, "no rule may allow it; use a package script and allow that instead");
  }
}

/** Returns the exit code: 0 every check passed, 1 one failed or was skipped, 2 bad arguments. */
export async function runDoctor(argv: readonly string[], deps: DoctorDeps): Promise<number> {
  const [id, ...rest] = argv;
  if (id === undefined || id.startsWith("-") || rest.length > 0) {
    deps.io.stderr(`${USAGE}\n`);
    return 2;
  }
  const report = new Report(deps.io);
  const env = cleanEnv(deps.env ?? process.env, deps.ownRoot ?? fileURLToPath(new URL("..", import.meta.url)));

  const project = loadProject(id, env);
  if ("problem" in project) {
    const [first = "", ...more] = project.problem.split("\n");
    report.fail("settings", first);
    report.output("settings", more.join("\n"));
    for (const name of ["clone", ".krispy/ is ignored", "token", "claude on PATH", "allowedTools", "sync merge rule", "check log rule", "worktree", "setup", "checks"]) {
      report.skip(name, "the settings didn't load");
    }
    return 1;
  }
  report.ok("settings");

  let cloned = false;
  try {
    const url = await originUrl(project.workdir, env);
    // The URL isn't printed: it can hold a password.
    if ((deps.checkOrigin ?? originMatches)(url, project.repo)) {
      cloned = true;
      report.ok("clone", `${project.workdir} is a clone of ${project.repo}`);
    } else {
      report.fail("clone", `the origin of ${project.workdir} isn't ${project.repo}`);
    }
  } catch {
    report.fail("clone", `${project.workdir} isn't a git clone with an origin remote`);
  }

  if (!cloned) report.skip(".krispy/ is ignored", "there is no clone");
  else if (await ignoresKrispyDir(project.workdir, env)) report.ok(".krispy/ is ignored");
  else report.fail(".krispy/ is ignored", "add .krispy/ to the clone's .git/info/exclude (the launcher also adds it on its first run)");

  const parts = checkParts(env);
  try {
    report.secrets = [await (deps.tokens ?? parts.tokens).getToken()];
    report.ok("token");
  } catch {
    // Fixed words: a provider's own error text could hold anything.
    report.fail("token", "couldn't read it; run `gh auth login`, or unlock the keyring");
  }

  if (onPath("claude", env.PATH ?? "")) report.ok("claude on PATH");
  else report.fail("claude on PATH", "not found; install Claude Code, or fix the PATH (the service has its own)");

  try {
    parts.validateAllowedTools(project.allowedTools);
    report.ok("allowedTools");
  } catch (error) {
    report.fail("allowedTools", error instanceof Error ? error.message : "unexpected error");
  }
  if (parts.allowsSyncMerge(project.allowedTools)) report.ok("sync merge rule");
  else report.fail("sync merge rule", `add "${parts.syncMergeRule}" to allowedTools`);
  if (parts.allowsChecksLog(project.allowedTools)) report.ok("check log rule");
  else report.fail("check log rule", `add "${parts.checksLogRule}" to allowedTools`);

  if (cloned) {
    await runCommands(report, project, env, deps);
  } else {
    for (const name of ["worktree", "setup", ...project.checks.map((command) => `check \`${command}\` runs`)]) {
      report.skip(name, "there is no clone");
    }
  }

  if (project.checks.length === 0) report.fail("checks", "the list is empty, so nothing was shown to work; list the commands a build must run");
  for (const command of project.checks) coverageLine(report, `rule for \`${command}\``, command, project.allowedTools);
  coverageLine(report, "rule for `git rm`", REMOVE_COMMAND, project.allowedTools, REMOVE_RULE);

  return report.passed ? 0 : 1;
}

/** The worktree, `setup` and each of `checks`, inside it. The worktree is removed however this ends. */
async function runCommands(report: Report, project: Project, env: NodeJS.ProcessEnv, deps: DoctorDeps): Promise<void> {
  const checkName = (command: string): string => `check \`${command}\` runs`;
  const skipChecks = (why: string): void => {
    for (const command of project.checks) report.skip(checkName(command), why);
  };
  const now = deps.now ?? Date.now;
  const graceMs = deps.graceMs ?? 5000;
  const signal = deps.signal ?? new AbortController().signal;
  const redactText = (text: string): string => redact(text, report.secrets);
  const log = (): void => undefined;

  try {
    let worktree: string;
    try {
      worktree = await createCheckWorktree(project.workdir, env);
    } catch (error) {
      report.fail("worktree", error instanceof Error ? error.message : "unexpected error");
      report.skip("setup", "there is no worktree");
      skipChecks("there is no worktree");
      return;
    }
    report.ok("worktree");

    // Setup and the checks share the time a run gets.
    const deadline = now() + (deps.timeoutMs ?? project.limits.runMinutes * 60_000);
    const setup = await runSetup({ commands: project.setup, cwd: worktree, baseEnv: env, deadline, now, graceMs, signal, redactText, log });
    if (setup.kind !== "ok") {
      const how =
        setup.kind === "stopped"
          ? setup.reason === "timeout"
            ? "ran out of time"
            : "was stopped"
          : setup.code === null
            ? "was ended by a signal or couldn't start"
            : `failed (exit ${setup.code})`;
      report.fail("setup", `command ${setup.position} of ${setup.total} ${how}: ${setup.command}`);
      report.output("stdout", setup.stdout);
      report.output("stderr", setup.stderr);
      skipChecks("setup didn't finish");
      return;
    }
    report.ok("setup", project.setup.length === 0 ? "no commands" : `${project.setup.length} of ${project.setup.length} commands`);

    for (const command of project.checks) {
      const left = deadline - now();
      if (signal.aborted) {
        report.skip(checkName(command), "the check was stopped");
        continue;
      }
      if (left <= 0) {
        report.fail(checkName(command), "no time was left (limits.runMinutes)");
        continue;
      }
      // No `SLOT`: a build's agent, which runs these, doesn't have it.
      const { exit, stdout, stderr } = await runShellCommand({
        command,
        cwd: worktree,
        env: checkParts(env).scrubbedEnv(env),
        timeoutMs: left,
        graceMs,
        signal,
        redactText,
        log,
      });
      if (exit.stopped === undefined && exit.code === 0 && exit.spawnError === undefined) {
        report.ok(checkName(command));
        continue;
      }
      const how =
        exit.stopped === "timeout"
          ? "ran out of time"
          : exit.stopped === "cancelled"
            ? "was stopped"
            : exit.code === null
              ? "was ended by a signal or couldn't start"
              : `failed (exit ${exit.code})`;
      report.fail(checkName(command), how);
      report.output("stdout", stdout);
      report.output("stderr", stderr);
    }
  } finally {
    await removeCheckWorktree(project.workdir, env).catch(() => {
      report.fail("worktree removed", "couldn't remove .krispy/worktrees/check-project; delete it by hand");
    });
  }
}

// ---- Entry point ----

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  // A command runs in its own process group, so Ctrl-C reaches only us: stop it, then remove the worktree.
  const stop = new AbortController();
  process.on("SIGINT", () => stop.abort());
  process.on("SIGTERM", () => stop.abort());
  runDoctor(process.argv.slice(2), {
    signal: stop.signal,
    io: { stdout: (text) => void process.stdout.write(text), stderr: (text) => void process.stderr.write(text) },
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`check-project failed: ${redactSecrets(error instanceof Error ? error.message : "unknown error")}\n`);
      process.exitCode = 1;
    },
  );
}
