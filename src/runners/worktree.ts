import { execFile } from "node:child_process";
import { appendFile, mkdir, readFile, rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { scrubbedEnv } from "../github/token.js";
import { isSafeBranchName, type RunBranch } from "../runner.js";
import { withCloneLock } from "./clone-lock.js";

const execFileAsync = promisify(execFile);

/** Where per-ticket worktrees live, under the project's workdir. */
export const WORKTREE_DIR = ".krispy/worktrees";

export class WorktreeError extends Error {
  override name = "WorktreeError";
}

/** The clone has a local branch of the PR's name that the run didn't make, and won't take over (#74). */
export class BranchInTheWayError extends WorktreeError {
  override name = "BranchInTheWayError";
}

export interface Worktree {
  /** Absolute path of the checkout. */
  path: string;
  /** The local branch checked out in it: the runner's own for a new branch, the PR's head branch for an existing one. */
  branch: string;
  /** The origin ref the worktree started from (`refs/remotes/origin/<branch>`). Saved work is measured against it (#77). */
  base: string;
}

/**
 * Runs `git` with no shell, in `cwd`, without any token-bearing variable. Resolves with stdout, trimmed and capped at
 * 8 MB: a command with more output than that, a patch say, has to write it to a file with git's own `--output`.
 * `extraEnv` is added last, for variables such as `GIT_INDEX_FILE`. Aborting `signal` kills git (#124).
 */
export async function git(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  extraEnv: NodeJS.ProcessEnv = {},
  signal?: AbortSignal,
): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      const { stdout } = await execFileAsync("git", [...args], {
        cwd,
        // `LC_ALL=C` keeps git's wording fixed, so a locked file can be told from any other failure.
        env: { ...scrubbedEnv(env), GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...extraEnv },
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
        ...(signal === undefined ? {} : { signal, killSignal: "SIGKILL" as const }),
      });
      return stdout.trim();
    } catch (err) {
      if (signal?.aborted === true) throw new WorktreeError(`git ${args[0] ?? ""}: ${TIME_LIMIT_PASSED}`);
      // The child error carries stdout, stderr and the command line, so only git's first stderr line is kept.
      const stderr = typeof (err as { stderr?: unknown }).stderr === "string" ? (err as { stderr: string }).stderr : "";
      const reason = stderr.split("\n").find((line) => line.trim() !== "")?.trim() ?? "git failed";
      // An agent's own git in the same clone can hold a lock for a moment (#174), so that one failure is tried again.
      const wait = LOCK_RETRY_MS[attempt];
      if (wait === undefined || !LOCKED.test(reason)) throw new WorktreeError(`git ${args[0] ?? ""}: ${reason}`);
      await delay(wait);
    }
  }
}

/** The first line git prints when a ref, config or index lock is taken. */
const LOCKED = /cannot lock ref|could not lock config file|Unable to create '.*\.lock': File exists/;

/** The waits before each new try of a command that found a lock. */
const LOCK_RETRY_MS: readonly number[] = [50, 100, 200, 400, 800];

/** A stop came while the launcher waited for the clone's lock, so nothing was made. */
export class StoppedWhileWaitingError extends WorktreeError {
  override name = "StoppedWhileWaitingError";
}

function checkStopped(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new StoppedWhileWaitingError("stopped while waiting for the clone");
}

/** What a `WorktreeError` says when an aborted signal cut work short (#124). */
export const TIME_LIMIT_PASSED = "the time limit passed";

/** Receives a line about a branch the cleanup kept, and why. */
export type Log = (message: string) => void;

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

async function localBranchExists(workdir: string, name: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    await git(workdir, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`], env);
    return true;
  } catch {
    return false;
  }
}

/**
 * Makes a fresh worktree for `ticket`. For `new` it is on the runner's own branch `krispy-run/<ticket>`, started from
 * the default branch. For `existing` it is on the branch itself (a PR's head), started at its tip on origin, with that
 * origin branch as its upstream, so `git push` from the run updates the PR.
 *
 * An existing branch is never taken over: if the clone already has a local branch of that name (a person may be working
 * on it, checked out or not) this throws instead of resetting it. A worktree left by an earlier run of the same ticket
 * is replaced, and so is the local branch that run created.
 *
 * Holds the clone's lock (#174). An aborted `signal` found once the lock is held makes nothing.
 */
export async function createWorktree(
  workdir: string,
  ticket: number,
  branch: RunBranch,
  env: NodeJS.ProcessEnv,
  log: Log = () => undefined,
  signal?: AbortSignal,
): Promise<Worktree> {
  if (branch.kind === "existing" && !isSafeBranchName(branch.name)) {
    throw new WorktreeError("unsafe branch name");
  }
  return withCloneLock(workdir, async () => {
    checkStopped(signal);
    return addWorktree(workdir, ticket, branch, env, log);
  });
}

async function addWorktree(workdir: string, ticket: number, branch: RunBranch, env: NodeJS.ProcessEnv, log: Log): Promise<Worktree> {
  const path = worktreePath(workdir, ticket);
  await dropWorktree(workdir, ticket, env, log);
  await excludeWorktreeDir(workdir, env);
  await git(workdir, ["fetch", "--quiet", "origin"], env);
  const base = branch.kind === "new" ? await defaultBranch(workdir, env) : branch.name;
  const ref = `refs/remotes/origin/${base}`;
  await mkdir(join(resolve(workdir), WORKTREE_DIR), { recursive: true });
  if (branch.kind === "existing") {
    if (await localBranchExists(workdir, branch.name, env)) {
      throw new BranchInTheWayError(`the clone already has a local branch ${branch.name}; move it away so the run can use its own copy`);
    }
    await git(workdir, ["worktree", "add", "--quiet", "--track", "-b", branch.name, path, ref], env);
    await git(workdir, ["config", "--local", branchKey(ticket), branch.name], env);
    return { path, branch: branch.name, base: ref };
  }
  const own = runBranch(ticket);
  await git(workdir, ["worktree", "add", "--quiet", "-B", own, path, ref], env);
  await git(workdir, ["config", "--local", branchKey(ticket), own], env);
  return { path, branch: own, base: ref };
}

/** The git config key that records the local branch `createWorktree` made for a ticket. */
function branchKey(ticket: number): string {
  return `krispy.branch-${ticket}`;
}

/** The git config key that lists the local branches a ticket's runs created themselves. It can hold several values. */
function runCreatedKey(ticket: number): string {
  return `krispy.run-created-${ticket}`;
}

/** The git config key that holds the branches the clone had when a ticket's run started, until the run's end is recorded. */
function startedWithKey(ticket: number): string {
  return `krispy.branches-at-start-${ticket}`;
}

/** Stands for "no branches" in the saved list, since git config can't hold a list with nothing in it. No branch can be named this. */
const NO_BRANCH = ".";

/**
 * Writes down the branches the clone has as a run starts (#64). `recordRunBranch` works from the same list in memory when
 * the run ends, but a launcher that dies mid-run never gets there: the branch the run made would stay in the clone and,
 * if it is a PR's branch, block that PR's next `fix` (#60). `removeWorktree` reads this list for the run that never ended.
 */
export async function rememberBranches(
  workdir: string,
  ticket: number,
  before: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const key = startedWithKey(ticket);
  await withCloneLock(workdir, async () => {
    await git(workdir, ["config", "--local", "--unset-all", key], env).catch(() => undefined);
    await git(workdir, ["config", "--local", "--add", key, NO_BRANCH], env);
    for (const name of before) {
      if (name !== "") await git(workdir, ["config", "--local", "--add", key, name], env);
    }
  });
}

/**
 * For a run that was cut off: the branch its worktree has checked out, if it isn't one the clone already had when the run
 * started, goes on the list `removeRunBranches` works through, which deletes it only when origin has all of its commits.
 * Quiet when there is no saved list, which is every run that ended normally.
 */
async function recordInterruptedBranch(workdir: string, ticket: number, env: NodeJS.ProcessEnv): Promise<void> {
  const key = startedWithKey(ticket);
  const saved = await git(workdir, ["config", "--local", "--get-all", key], env).catch(() => undefined);
  if (saved === undefined) return;
  const before = new Set(saved.split("\n"));
  const name = await git(worktreePath(workdir, ticket), ["symbolic-ref", "--quiet", "--short", "HEAD"], env).catch(() => "");
  if (name !== "" && !before.has(name)) await git(workdir, ["config", "--local", "--add", runCreatedKey(ticket), name], env);
  await git(workdir, ["config", "--local", "--unset-all", key], env).catch(() => undefined);
}

/** Every local branch in the clone. Taken before a run starts, it tells a branch the run creates from one that was there. */
export async function localBranches(workdir: string, env: NodeJS.ProcessEnv): Promise<ReadonlySet<string>> {
  return new Set((await git(workdir, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"], env)).split("\n"));
}

/**
 * Called once, when a run ends: records the branch checked out in its worktree if the run created it (it isn't in
 * `before`), so `removeWorktree` can delete it. `/build` makes the PR's branch this way, and left in the clone it would
 * block the next `fix` run (#60). It is recorded now, not worked out at cleanup, because a person may switch branches in
 * a worktree that was kept.
 */
export async function recordRunBranch(
  workdir: string,
  ticket: number,
  before: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  // Fails on a detached HEAD or a missing worktree: no branch to record.
  const name = await git(worktreePath(workdir, ticket), ["symbolic-ref", "--quiet", "--short", "HEAD"], env).catch(() => "");
  await withCloneLock(workdir, async () => {
    // The run ended, so the list saved at its start has done its job.
    await git(workdir, ["config", "--local", "--unset-all", startedWithKey(ticket)], env).catch(() => undefined);
    if (name === "" || before.has(name)) return;
    await git(workdir, ["config", "--local", "--add", runCreatedKey(ticket), name], env);
  });
}

/** Why deleting the local branch `name` could lose work, or `undefined` when origin's branch of that name has all of it. */
async function unsafeToDelete(workdir: string, name: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const remote = `refs/remotes/origin/${name}`;
  try {
    // Asks origin now: the last known state may be out of date, after a force-push say.
    await git(workdir, ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${name}:${remote}`], env);
  } catch {
    return "it couldn't be checked against origin";
  }
  try {
    await git(workdir, ["merge-base", "--is-ancestor", `refs/heads/${name}`, remote], env);
    return undefined;
  } catch {
    return "it has commits that aren't on origin";
  }
}

/**
 * Deletes the branches `recordRunBranch` listed, each only when all its commits are on origin. One that is kept stays on
 * the list, so the next cleanup of this ticket checks it again.
 */
async function removeRunBranches(workdir: string, ticket: number, env: NodeJS.ProcessEnv, log: Log): Promise<void> {
  const key = runCreatedKey(ticket);
  const listed = await git(workdir, ["config", "--local", "--get-all", key], env).catch(() => "");
  for (const name of new Set(listed.split("\n").filter((line) => line !== ""))) {
    if (await localBranchExists(workdir, name, env)) {
      let kept = await unsafeToDelete(workdir, name, env);
      if (kept === undefined) {
        kept = await git(workdir, ["branch", "-D", "--", name], env).then(
          () => undefined,
          (err: unknown) => (err instanceof Error ? err.message : "git couldn't delete it"),
        );
      }
      if (kept !== undefined) {
        log(`kept the local branch ${name} that a run of #${ticket} created: ${kept}`);
        continue;
      }
    }
    await git(workdir, ["config", "--local", "--fixed-value", "--unset-all", key, name], env).catch(() => undefined);
  }
}

/**
 * Removes a ticket's worktree and the local branches the pipeline made for it, and nothing else:
 * - the branch `createWorktree` made, recorded in the clone's git config (the runner's own, or a PR's head branch that
 *   `createWorktree` refused to take over from the clone);
 * - a branch a run created itself (`recordRunBranch`), only when all its commits are on origin. Otherwise it is kept and
 *   `log` says why.
 *
 * It never goes by whichever branch the worktree happens to have checked out, because a run, or a person looking at a
 * kept worktree, may have switched to a branch of their own. Quiet when there is nothing to remove.
 */
export async function removeWorktree(
  workdir: string,
  ticket: number,
  env: NodeJS.ProcessEnv,
  log: Log = () => undefined,
): Promise<void> {
  await withCloneLock(workdir, () => dropWorktree(workdir, ticket, env, log));
}

async function dropWorktree(workdir: string, ticket: number, env: NodeJS.ProcessEnv, log: Log): Promise<void> {
  const path = worktreePath(workdir, ticket);
  const root = join(resolve(workdir), WORKTREE_DIR) + sep;
  if (!path.startsWith(root)) throw new WorktreeError("worktree path escapes the workdir");
  // Before the worktree goes: a run that was cut off left its branch there and no record of it (#64).
  await recordInterruptedBranch(workdir, ticket, env).catch(() => undefined);
  const made = await git(workdir, ["config", "--local", "--get", branchKey(ticket)], env).catch(() => undefined);
  await git(workdir, ["worktree", "remove", "--force", path], env).catch(() => undefined);
  await rm(path, { recursive: true, force: true });
  await git(workdir, ["worktree", "prune"], env).catch(() => undefined);
  for (const name of new Set([runBranch(ticket), made])) {
    if (name !== undefined && name !== "") await git(workdir, ["branch", "-D", name], env).catch(() => undefined);
  }
  await git(workdir, ["config", "--local", "--unset", branchKey(ticket)], env).catch(() => undefined);
  await removeRunBranches(workdir, ticket, env, log);
}

// ---- A preview's worktree (#96) ----

/** The path of a PR's preview worktree. Its own name, so it never touches a ticket's worktree or any branch. */
export function previewWorktreePath(workdir: string, pr: number): string {
  return join(resolve(workdir), WORKTREE_DIR, `preview-${pr}`);
}

/**
 * A fresh, detached worktree at exactly `sha`, for a preview. No branch is made or moved, so nothing the ticket's own runs
 * use is touched, and the preview can't be left holding a branch name a later `fix` needs. An earlier preview worktree of
 * the same PR is replaced.
 */
export async function createPreviewWorktree(
  workdir: string,
  pr: number,
  sha: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string> {
  if (!/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(sha)) throw new WorktreeError("not a commit SHA");
  return withCloneLock(workdir, async () => {
    checkStopped(signal);
    const path = previewWorktreePath(workdir, pr);
    await dropPreviewWorktree(workdir, pr, env);
    await excludeWorktreeDir(workdir, env);
    await git(workdir, ["fetch", "--quiet", "origin"], env);
    await mkdir(join(resolve(workdir), WORKTREE_DIR), { recursive: true });
    await git(workdir, ["worktree", "add", "--quiet", "--detach", path, sha], env);
    return path;
  });
}

/** Removes a PR's preview worktree. Quiet when there is none. */
export async function removePreviewWorktree(workdir: string, pr: number, env: NodeJS.ProcessEnv): Promise<void> {
  await withCloneLock(workdir, () => dropPreviewWorktree(workdir, pr, env));
}

async function dropPreviewWorktree(workdir: string, pr: number, env: NodeJS.ProcessEnv): Promise<void> {
  const path = previewWorktreePath(workdir, pr);
  if (!path.startsWith(join(resolve(workdir), WORKTREE_DIR) + sep)) throw new WorktreeError("worktree path escapes the workdir");
  await git(workdir, ["worktree", "remove", "--force", path], env).catch(() => undefined);
  await rm(path, { recursive: true, force: true });
  await git(workdir, ["worktree", "prune"], env).catch(() => undefined);
}

// ---- `pnpm check-project`'s worktree (#117) ----

/** The path of the worktree a project check runs in. Its own name, so it never touches a ticket's or a preview's. */
export function checkWorktreePath(workdir: string): string {
  return join(resolve(workdir), WORKTREE_DIR, "check-project");
}

/**
 * A fresh, detached worktree at the tip of the default branch on origin. No branch is made or moved. Unlike the other
 * worktrees it doesn't add `.krispy/` to the clone's exclude file: a check reports that line as missing, so it mustn't
 * repair it first.
 */
export async function createCheckWorktree(workdir: string, env: NodeJS.ProcessEnv): Promise<string> {
  return withCloneLock(workdir, async () => {
    const path = checkWorktreePath(workdir);
    await dropCheckWorktree(workdir, env);
    await git(workdir, ["fetch", "--quiet", "origin"], env);
    const base = await defaultBranch(workdir, env);
    await mkdir(join(resolve(workdir), WORKTREE_DIR), { recursive: true });
    await git(workdir, ["worktree", "add", "--quiet", "--detach", path, `refs/remotes/origin/${base}`], env);
    return path;
  });
}

/** Removes the check's worktree. Quiet when there is none. */
export async function removeCheckWorktree(workdir: string, env: NodeJS.ProcessEnv): Promise<void> {
  await withCloneLock(workdir, () => dropCheckWorktree(workdir, env));
}

async function dropCheckWorktree(workdir: string, env: NodeJS.ProcessEnv): Promise<void> {
  const path = checkWorktreePath(workdir);
  await git(workdir, ["worktree", "remove", "--force", path], env).catch(() => undefined);
  await rm(path, { recursive: true, force: true });
  await git(workdir, ["worktree", "prune"], env).catch(() => undefined);
}

/** True when git ignores what is under `.krispy/` in the clone. A path inside it is asked about, so the folder needn't exist. */
export async function ignoresKrispyDir(workdir: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  return git(workdir, ["check-ignore", "--quiet", ".krispy/probe"], env).then(
    () => true,
    () => false,
  );
}

/** The repo paths a PR head changes against the default branch (everything since the merge base), as git reports them. */
export async function changedFiles(workdir: string, sha: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  let base: string;
  try {
    // The lookup can write (`remote set-head`), so it takes the clone's lock. The diff only reads.
    base = await withCloneLock(workdir, () => defaultBranch(workdir, env));
  } catch {
    throw new WorktreeError("the default branch couldn't be found");
  }
  const out = await git(workdir, ["diff", "--name-only", "--no-renames", "-z", `refs/remotes/origin/${base}...${sha}`], env);
  return out.split("\0").filter((line) => line !== "");
}
