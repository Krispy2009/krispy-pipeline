import { realpathSync } from "node:fs";
import { resolve } from "node:path";

/**
 * A lock per clone (#174). Steps of one project can run at once (two plans, a review beside a build), and they share one
 * clone, so the launcher's own git operations that change it (fetch, adding, removing and pruning worktrees, branches and
 * config) go through here one at a time. It is never held while `setup` or Claude runs, and it reaches only this process:
 * an agent's own git, or `pnpm check-project`, doesn't take it.
 */

/** The last work queued on each clone, by the clone's real path. */
const tails = new Map<string, Promise<void>>();

function cloneKey(workdir: string): string {
  const path = resolve(workdir);
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Runs `work` once every earlier work on this clone has ended. Not reentrant: `work` must not take the same lock again. */
export async function withCloneLock<T>(workdir: string, work: () => Promise<T>): Promise<T> {
  const key = cloneKey(workdir);
  const result = (tails.get(key) ?? Promise.resolve()).then(work);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  tails.set(key, tail);
  try {
    return await result;
  } finally {
    if (tails.get(key) === tail) tails.delete(key);
  }
}
