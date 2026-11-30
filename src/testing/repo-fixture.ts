import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Runs git with a fixed identity and no user or system config, so tests behave the same on every machine. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

export interface RepoFixture {
  /** The directory everything lives in. */
  root: string;
  /** A clone of `origin`, standing in for the project's workdir. */
  workdir: string;
  /** A bare repo whose default branch is `trunk`, not `main`, and which also has the branch `krispy/12-widgets`. */
  origin: string;
  /** Tip of `trunk` and of `krispy/12-widgets` on origin. They differ. */
  trunkSha: string;
  prSha: string;
  cleanup(): void;
}

export function makeRepoFixture(): RepoFixture {
  const root = mkdtempSync(join(tmpdir(), "krispy-repo-"));
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  const workdir = join(root, "workdir");
  mkdirSync(origin);
  git(origin, "init", "--bare", "-b", "trunk");
  mkdirSync(seed);
  git(seed, "init", "-b", "trunk");
  git(seed, "remote", "add", "origin", origin);
  writeFileSync(join(seed, "README.md"), "# widgets\n");
  git(seed, "add", ".");
  git(seed, "commit", "-m", "first");
  git(seed, "push", "origin", "trunk");
  const trunkSha = git(seed, "rev-parse", "HEAD");
  git(seed, "switch", "-c", "krispy/12-widgets");
  writeFileSync(join(seed, "feature.txt"), "feature\n");
  git(seed, "add", ".");
  git(seed, "commit", "-m", "feature");
  git(seed, "push", "origin", "krispy/12-widgets");
  const prSha = git(seed, "rev-parse", "HEAD");
  git(root, "clone", origin, workdir);
  return { root, workdir, origin, trunkSha, prSha, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
