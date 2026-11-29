import { execFile } from "node:child_process";
import { appendFile, mkdir, readFile, rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { scrubbedEnv } from "../github/token.js";
import type { RunBranch } from "../runner.js";

const execFileAsync = promisify(execFile);

/** Where per-ticket worktrees live, under the project's workdir. */
export const WORKTREE_DIR = ".krispy/worktrees";

export class WorktreeError extends Error {
  override name = "WorktreeError";
}

export interface Worktree {
  /** Absolute path of the checkout. */
  path: string;
  /** The runner's own local branch in it. */
  branch: string;
}

/** Runs `git` with no shell, in `cwd`, without any token-bearing variable. Resolves with stdout. */
async function git(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      env: { ...scrubbedEnv(env), GIT_TERMINAL_PROMPT: "0" },
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
    return stdout.trim();
  } catch (err) {
    // The child error carries stdout, stderr and the command line, so only git's first stderr line is kept.
    const stderr = typeof (err as { stderr?: unknown }).stderr === "string" ? (err as { stderr: string }).stderr : "";
    const reason = stderr.split("\n").find((line) => line.trim() !== "")?.trim() ?? "git failed";
    throw new WorktreeError(`git ${args[0] ?? ""}: ${reason}`);
  }
}

/** The path of a ticket's worktree. One per ticket, so a later run of the same ticket works in the same directory. */
export function worktreePath(workdir: string, ticket: number): string {
  return join(resolve(workdir), WORKTREE_DIR, `issue-${ticket}`);
}

/** The runner's own branch name for a ticket's worktree. It is never one a person works on. */
export function runBranch(ticket: number): string {
  return `krispy-run/${ticket}`;
}

/** True when `url` is a GitHub remote for `repo` (`owner/name`) in https, ssh or scp form. */
export function originMatches(url: string, repo: string): boolean {
  const match = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return match?.[1]?.toLowerCase() === repo.toLowerCase();
}

async function defaultBranch(workdir: string, env: NodeJS.ProcessEnv): Promise<string> {
  const read = async (): Promise<string> => (await git(workdir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], env)).replace(/^origin\//, "");
  try {
    return await read();
  } catch {
    await git(workdir, ["remote", "set-head", "origin", "--auto"], env);
    return await read();
  }
}

/** Keeps `.krispy/` out of `git status` in the clone, without touching a tracked file. */
async function excludeWorktreeDir(workdir: string, env: NodeJS.ProcessEnv): Promise<void> {
  const file = resolve(workdir, await git(workdir, ["rev-parse", "--git-path", "info/exclude"], env));
  const current = await readFile(file, "utf8").catch(() => "");
  if (current.split("\n").includes(".krispy/")) return;
  await mkdir(resolve(file, ".."), { recursive: true });
  await appendFile(file, `${current === "" || current.endsWith("\n") ? "" : "\n"}.krispy/\n`);
}

/** The origin URL of the clone at `workdir`. */
export async function originUrl(workdir: string, env: NodeJS.ProcessEnv): Promise<string> {
  return git(workdir, ["remote", "get-url", "origin"], env);
}

/**
 * Makes a fresh worktree for `ticket`, on the runner's own branch: from the default branch for `new`, from the named
 * branch's tip for `existing`. A worktree left by an earlier run of the same ticket is replaced.
 */
export async function createWorktree(
  workdir: string,
  ticket: number,
  branch: RunBranch,
  env: NodeJS.ProcessEnv,
): Promise<Worktree> {
  if (branch.kind === "existing" && (!/^[A-Za-z0-9._/-]+$/.test(branch.name) || branch.name.startsWith("-"))) {
    throw new WorktreeError("unsafe branch name");
  }
  const path = worktreePath(workdir, ticket);
  await removeWorktree(workdir, ticket, env);
  await excludeWorktreeDir(workdir, env);
  await git(workdir, ["fetch", "--quiet", "origin"], env);
  const base = branch.kind === "new" ? await defaultBranch(workdir, env) : branch.name;
  const own = runBranch(ticket);
  await mkdir(join(resolve(workdir), WORKTREE_DIR), { recursive: true });
  await git(workdir, ["worktree", "add", "--quiet", "-B", own, path, `refs/remotes/origin/${base}`], env);
  return { path, branch: own };
}

/** Removes a ticket's worktree and the runner's branch for it. Quiet when there is nothing to remove. */
export async function removeWorktree(workdir: string, ticket: number, env: NodeJS.ProcessEnv): Promise<void> {
  const path = worktreePath(workdir, ticket);
  const root = join(resolve(workdir), WORKTREE_DIR) + sep;
  if (!path.startsWith(root)) throw new WorktreeError("worktree path escapes the workdir");
  await git(workdir, ["worktree", "remove", "--force", path], env).catch(() => undefined);
  await rm(path, { recursive: true, force: true });
  await git(workdir, ["worktree", "prune"], env).catch(() => undefined);
  await git(workdir, ["branch", "-D", runBranch(ticket)], env).catch(() => undefined);
}
