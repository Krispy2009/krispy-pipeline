import { appendFile, chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { SavedWork } from "../runner.js";
import { git, TIME_LIMIT_PASSED, WorktreeError, type Log, type Worktree } from "./worktree.js";

/**
 * Edits a run left when it stopped to ask a question (#77), ran out of time or crashed (#124), hit the usage limit or was
 * refused a command (#153), kept as a patch so the next run of that step can pick them up.
 *
 * A patch is a file, not a commit or a stash: no ref is made, so nothing can be pushed by accident, and the next
 * `createWorktree` (which resets the run's branch) can't touch it. The files live in the project's clone under
 * `.krispy/saved/`, which `.git/info/exclude` already keeps out of `git status`, readable only by their owner. A patch can
 * hold private code (ADR 0002): its contents are never logged, only its file name, which is made of numbers.
 */

/** Where saved patches live, under the project's workdir. */
export const SAVED_DIR = ".krispy/saved";
/** Where a patch that didn't apply is copied to, inside the fresh worktree, for the run to read. */
export const SAVED_COPY = ".krispy/saved-work.patch";
/**
 * Where the older patches, the ones that never applied (#83), are copied to inside the worktree. A patch that didn't apply
 * is moved to the older file when the run that was told to redo it asks another question, so it isn't lost.
 */
export const SAVED_OLDER_COPY = ".krispy/saved-work-older.patch";
/** How long saved work is kept. A patch not written to for longer than this is removed when a later run starts. */
export const SAVED_WORK_DAYS = 14;
const DAY_MS = 86_400_000;

/** What a patch belongs to: a ticket's `build`, or a `fix` of one PR, so edits for one PR never land on another. */
export interface SavedKey {
  ticket: number;
  command: "build" | "fix";
  /** The PR number. Required for `fix`. */
  pr?: number;
}

function positive(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new WorktreeError(`${what} must be a positive integer`);
  return value;
}

/** The name of the patch for `key`, without its `.patch`. Built from numbers only. */
function savedStem(key: SavedKey): string {
  const ticket = positive(key.ticket, "ticket");
  return key.command === "fix" ? `issue-${ticket}-fix-${positive(key.pr, "pr")}` : `issue-${ticket}-build`;
}

/** The path of the patch for `key`. The name is built from numbers only. */
export function savedPath(workdir: string, key: SavedKey): string {
  return join(resolve(workdir), SAVED_DIR, `${savedStem(key)}.patch`);
}

/** The path of the older patches for `key` (#83): the ones that didn't apply. The name is built from numbers only. */
export function olderPath(workdir: string, key: SavedKey): string {
  return join(resolve(workdir), SAVED_DIR, `${savedStem(key)}-older.patch`);
}

/**
 * What the worktree looked like once the project's `setup` commands had run (#93), before Claude started: the commit it was
 * on, and a tree of everything in it, untracked files included and ignored ones not. A patch is measured from this, for the
 * paths setup changed, so setup's own changes are not saved as the run's: the next run's setup makes them again, and a
 * saved copy would clash with them.
 */
export interface SetupSnapshot {
  /** The commit the worktree was on. */
  head: string;
  /** The tree of the working files, as `git add -A` would stage them. */
  tree: string;
}

export interface SaveOptions {
  /**
   * The run's saved edits didn't apply (`conflict`), so the patch on disk is only there, and the run started from a clean
   * tree. An empty diff then doesn't mean the work is gone, so the patch stays. A diff with edits in it is saved as the
   * new patch, and the one that didn't apply is moved to the older file (#83), after any that are already there.
   */
  unapplied?: boolean;
  /**
   * The worktree as setup left it (#93). With it, a path setup changed is measured from the snapshot, not from the start,
   * so the patch holds only what the run did. Leave it out after a `conflict`: the clean-up that follows one has already
   * dropped what setup changed, so there is nothing to subtract.
   */
  afterSetup?: SetupSnapshot;
  /**
   * The save's time limit (#124). Once it is aborted the save rejects and an earlier patch is left as it was. It is checked
   * last just before that patch is moved or replaced, never after.
   */
  signal?: AbortSignal;
  /** Called when `afterSetup` couldn't be used and the patch was measured from the merge base, so it includes setup's changes. */
  onSetupNoteFailed?: (error: unknown) => void;
}

/** The object name git gives a path that isn't there. */
const NO_OBJECT = /^0+$/;
/** How many paths go to one `git update-index`, so a long list can't overflow the command line. */
const PATHS_PER_COMMAND = 100;

/**
 * Notes what the worktree holds after `setup` (#93), for `saveWork` to subtract. It works from a temporary index and makes
 * no commit or ref, so the worktree's own index and files are left as they are. Resolves with the objects it wrote, which
 * only the repository's own clean-up ever removes.
 */
export async function snapshotSetup(tree: Worktree, env: NodeJS.ProcessEnv): Promise<SetupSnapshot> {
  const scratch = await mkdtemp(join(tmpdir(), "krispy-index-"));
  try {
    const index = { GIT_INDEX_FILE: join(scratch, "index") };
    await git(tree.path, ["read-tree", "HEAD"], env, index);
    await git(tree.path, ["add", "-A"], env, index);
    return {
      head: await git(tree.path, ["rev-parse", "HEAD"], env),
      tree: await git(tree.path, ["write-tree"], env, index),
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** The records of `git diff-tree --raw -z`: `:<old mode> <new mode> <old id> <new id> <status>`, then the path. */
function rawRecords(output: string): Array<{ mode: string; id: string; path: string }> {
  const parts = output.split("\0");
  const records: Array<{ mode: string; id: string; path: string }> = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const fields = (parts[i] ?? "").replace(/^:/, "").split(" ");
    const [, mode, , id] = fields;
    const path = parts[i + 1];
    if (mode !== undefined && id !== undefined && path !== undefined && path !== "") records.push({ mode, id, path });
  }
  return records;
}

/**
 * The tree a patch is measured from. It is the merge base, except that every path setup changed holds what setup left
 * (#93), so that change isn't in the patch. A path the merge base has already moved on from the start (the run pushed to
 * it) keeps the merge base's version: its patch is measured as before. Resolves with something `git diff` accepts as the
 * "before" side.
 */
async function treeBeforeRun(
  tree: Worktree,
  snapshot: SetupSnapshot,
  mergeBase: string,
  env: NodeJS.ProcessEnv,
  scratch: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  const run = (args: readonly string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<string> => git(tree.path, args, env, extraEnv, signal);
  const changed = rawRecords(await run(["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", snapshot.head, snapshot.tree]));
  if (changed.length === 0) return mergeBase;
  // Paths the merge base has moved from where the run started: nothing to subtract there.
  const moved =
    mergeBase === snapshot.head
      ? new Set<string>()
      : new Set((await run(["diff-tree", "-r", "-z", "--name-only", "--no-renames", snapshot.head, mergeBase])).split("\0"));
  const index = { GIT_INDEX_FILE: join(scratch, "before-index") };
  await run(["read-tree", mergeBase], index);
  const left = changed.filter((record) => !moved.has(record.path));
  const removed = left.filter((record) => NO_OBJECT.test(record.id)).map((record) => record.path);
  const set = left.filter((record) => !NO_OBJECT.test(record.id));
  for (let i = 0; i < removed.length; i += PATHS_PER_COMMAND) {
    await run(["update-index", "--force-remove", "--", ...removed.slice(i, i + PATHS_PER_COMMAND)], index);
  }
  for (let i = 0; i < set.length; i += PATHS_PER_COMMAND) {
    const args = set.slice(i, i + PATHS_PER_COMMAND).flatMap((record) => ["--cacheinfo", record.mode, record.id, record.path]);
    await run(["update-index", "--add", "--replace", ...args], index);
  }
  return run(["write-tree"], index);
}

/**
 * Writes every change in `tree` since it started, as a patch: committed locally but not pushed, edited, new, deleted and
 * binary files, and not ignored ones. Resolves `empty`, and removes an earlier patch (unless `unapplied`), when there is none.
 * With `unapplied` and edits to save, the earlier patch is not lost either: it goes to the older file (#83). With `afterSetup`,
 * what the project's `setup` commands changed is not part of the patch (#93).
 *
 * It works from a temporary index, so the kept worktree's own index and files are left as they are, and it makes no
 * commit or ref. The patch is written by git itself with `--output`, because `git()` caps what it returns at 8 MB.
 */
export async function saveWork(
  workdir: string,
  tree: Worktree,
  key: SavedKey,
  env: NodeJS.ProcessEnv,
  options: SaveOptions = {},
): Promise<"saved" | "empty"> {
  const target = savedPath(workdir, key);
  const dir = resolve(target, "..");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const scratch = await mkdtemp(join(tmpdir(), "krispy-index-"));
  const partial = join(dir, `${basename(target)}.${process.pid}.tmp`);
  const olderPartial = join(dir, `${basename(olderPath(workdir, key))}.${process.pid}.tmp`);
  try {
    const index = { GIT_INDEX_FILE: join(scratch, "index") };
    const { signal } = options;
    const run = (args: readonly string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<string> => git(tree.path, args, env, extraEnv, signal);
    const inTime = (): void => {
      if (signal?.aborted === true) throw new WorktreeError(`saving the edits: ${TIME_LIMIT_PASSED}`);
    };
    await run(["read-tree", "HEAD"], index);
    await run(["add", "-A"], index);
    const mergeBase = await run(["merge-base", "HEAD", tree.base]);
    let before = mergeBase;
    if (options.afterSetup !== undefined) {
      // A failure here (say, a listing over git()'s output cap) must not lose the run's work: measure from the merge base, as
      // before #93, so the patch also holds setup's changes, and tell the caller.
      before = await treeBeforeRun(tree, options.afterSetup, mergeBase, env, scratch, signal).catch((err: unknown) => {
        // Out of time is not a note that can't be used: the save is given up.
        if (signal?.aborted === true) throw err;
        options.onSetupNoteFailed?.(err);
        return mergeBase;
      });
    }
    await run(
      [
        "diff",
        "--cached",
        "--binary",
        "--full-index",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        `--output=${partial}`,
        before,
        "--",
      ],
      index,
    );
    if ((await stat(partial)).size === 0) {
      inTime();
      if (options.unapplied !== true) await rm(target, { force: true });
      return "empty";
    }
    await chmod(partial, 0o600);
    inTime();
    // The patch that didn't apply moves to the older file before the new one replaces it. The older file is written first,
    // so an error or a crash between the two steps leaves the patch in both places, never in neither.
    if (options.unapplied === true) await moveToOlder(workdir, key, olderPartial);
    await rename(partial, target);
    return "saved";
  } finally {
    await rm(partial, { force: true });
    await rm(olderPartial, { force: true });
    await rm(scratch, { recursive: true, force: true });
  }
}

/** For `.catch`: a file that isn't there gives `value`; any other error (a read failure, a directory) is rethrown, so no patch is lost. */
function missingAs<T>(value: T): (error: unknown) => T {
  return (error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return value;
    throw error;
  };
}

/**
 * Adds the patch for `key`, if there is one, to the end of the older file for `key` (#83), and leaves the patch itself where
 * it is. What is already in the older file stays, so a second patch that didn't apply loses none of the first. Both are only
 * ever read, never applied: the agent compares them with the code and redoes by hand what is missing. Written to `partial`
 * and renamed, readable only by its owner.
 */
async function moveToOlder(workdir: string, key: SavedKey, partial: string): Promise<void> {
  const current = await readFile(savedPath(workdir, key)).catch(missingAs(undefined));
  if (current === undefined || current.length === 0) return;
  const older = olderPath(workdir, key);
  const before = await readFile(older).catch(missingAs(Buffer.alloc(0)));
  await writeFile(partial, before, { mode: 0o600 });
  // A patch ends with a line break, but a file cut short must not run into the next one.
  if (before.length > 0 && before[before.length - 1] !== 0x0a) await appendFile(partial, "\n");
  await appendFile(partial, current);
  await chmod(partial, 0o600);
  await rename(partial, older);
}

/**
 * Puts the saved patch for `key`, if there is one, on the fresh worktree `tree`. Resolves:
 * - `none`: nothing was saved;
 * - `restored`: it applied, and the edits are in the working tree, uncommitted and unstaged, new files untracked;
 * - `conflict`: it didn't apply. The usual cause is that the default branch moved under it; a `setup` command that changed a
 *   file the patch also touches, on the same lines, does the same (#83, #93). The tree is put back to a clean checkout, with no conflict markers,
 *   and the patch is copied to `SAVED_COPY` inside it for the run to read. That drops what `setup` changed in tracked
 *   files and any unignored files it created. Ignored files, such as the packages `setup` installed, are left alone.
 * It throws only when git itself can't do what it was asked, which the caller reports as a failure to prepare the worktree.
 */
export async function restoreWork(
  workdir: string,
  tree: Worktree,
  key: SavedKey,
  env: NodeJS.ProcessEnv,
): Promise<"none" | SavedWork> {
  const patch = savedPath(workdir, key);
  const found = await stat(patch).catch(() => undefined);
  if (found === undefined || !found.isFile() || found.size === 0) return "none";
  // `--3way` works on the index and refuses a file whose copy on disk differs from it, as one `setup` changed does (#93).
  // Staging what is there makes the two match, so an edit to another part of that file applies. It is undone below.
  await git(tree.path, ["add", "-A"], env);
  try {
    await git(tree.path, ["apply", "--3way", "--whitespace=nowarn", patch], env);
  } catch {
    // A 3-way apply can leave some files applied and others with conflict markers.
    await git(tree.path, ["reset", "--hard", "--quiet"], env);
    await git(tree.path, ["clean", "-fdq"], env);
    await mkdir(join(tree.path, ".krispy"), { recursive: true });
    await copyFile(patch, join(tree.path, SAVED_COPY));
    return "conflict";
  }
  // `--3way` stages what it applied. Unstage it, so the edits are as the run left them: for the run to commit.
  await git(tree.path, ["reset", "--quiet"], env);
  return "restored";
}

/**
 * Copies the older patches for `key` (#83) to `SAVED_OLDER_COPY` inside the fresh worktree, for the run to read. Resolves
 * `true` when there were some, `false` when there are none. It doesn't depend on `restoreWork`: the older file can be
 * there when the newest patch applied, or when it is the only thing left.
 */
export async function copyOlder(workdir: string, tree: Worktree, key: SavedKey): Promise<boolean> {
  const older = olderPath(workdir, key);
  const found = await stat(older).catch(() => undefined);
  if (found === undefined || !found.isFile() || found.size === 0) return false;
  await mkdir(join(tree.path, ".krispy"), { recursive: true });
  await copyFile(older, join(tree.path, SAVED_OLDER_COPY));
  return true;
}

/** Removes the saved patch for `key`, and its older patches, if any. */
export async function discardWork(workdir: string, key: SavedKey): Promise<void> {
  await rm(savedPath(workdir, key), { force: true });
  await rm(olderPath(workdir, key), { force: true });
}

/**
 * Removes the patches that were last written more than `SAVED_WORK_DAYS` ago, and says which in `log`. Nothing else in the
 * folder is touched. Resolves with how many it removed.
 */
export async function pruneSavedWork(workdir: string, nowMs: number, log: Log = () => undefined): Promise<number> {
  const dir = join(resolve(workdir), SAVED_DIR);
  const names = await readdir(dir).catch(() => [] as string[]);
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith("issue-")) continue;
    const file = join(dir, name);
    const info = await stat(file).catch(() => undefined);
    if (info === undefined || !info.isFile() || nowMs - info.mtimeMs <= SAVED_WORK_DAYS * DAY_MS) continue;
    await rm(file, { force: true });
    removed += 1;
    log(`removed saved work ${name}: older than ${SAVED_WORK_DAYS} days`);
  }
  return removed;
}
