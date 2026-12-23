import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { git, makeRepoFixture, type RepoFixture } from "../testing/repo-fixture.js";
import {
  BranchInTheWayError,
  changedFiles,
  createCheckWorktree,
  createWorktree,
  ignoresKrispyDir,
  removeCheckWorktree,
  localBranches,
  originMatches,
  originUrl,
  recordRunBranch,
  rememberBranches,
  removeWorktree,
  runBranch,
  worktreePath,
  WorktreeError,
} from "./worktree.js";

const env = { PATH: process.env.PATH ?? "", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

let repo: RepoFixture;
beforeEach(() => {
  repo = makeRepoFixture();
});
afterEach(() => repo.cleanup());

describe("originMatches", () => {
  it.each([
    "https://github.com/acme/widgets",
    "https://github.com/acme/widgets.git",
    "https://github.com/ACME/Widgets/",
    "https://user@github.com/acme/widgets.git",
    "git@github.com:acme/widgets.git",
    "ssh://git@github.com/acme/widgets.git",
  ])("accepts %s", (url) => {
    expect(originMatches(url, "acme/widgets")).toBe(true);
  });

  it.each([
    "https://github.com/acme/gadgets",
    "https://github.com/acme/widgets-extra",
    "https://github.com/other/acme/widgets",
    "https://evil.example/github.com/acme/widgets",
    "https://github.com.evil.example/acme/widgets",
    "git@evil.example:acme/widgets.git",
    "/srv/git/widgets.git",
    "",
  ])("rejects %s", (url) => {
    expect(originMatches(url, "acme/widgets")).toBe(false);
  });
});

describe("the project check's worktree (#117)", () => {
  it("is detached at the default branch, makes no branch, and is removed", async () => {
    const before = await localBranches(repo.workdir, env);
    const path = await createCheckWorktree(repo.workdir, env);
    expect(git(path, "rev-parse", "HEAD")).toBe(repo.trunkSha);
    expect(git(path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
    expect(await localBranches(repo.workdir, env)).toEqual(before);
    await removeCheckWorktree(repo.workdir, env);
    expect(existsSync(path)).toBe(false);
  });

  it("says whether .krispy/ is ignored, with or without the folder, and never adds the line", async () => {
    expect(await ignoresKrispyDir(repo.workdir, env)).toBe(false);
    await createCheckWorktree(repo.workdir, env);
    expect(await ignoresKrispyDir(repo.workdir, env)).toBe(false);
    writeFileSync(join(repo.workdir, ".git", "info", "exclude"), ".krispy/\n");
    expect(await ignoresKrispyDir(repo.workdir, env)).toBe(true);
    await removeCheckWorktree(repo.workdir, env);
    expect(await ignoresKrispyDir(repo.workdir, env)).toBe(true);
  });
});

describe("steps of one clone at once (#174)", () => {
  it("creates and removes several worktrees in parallel, all of them successfully", async () => {
    const tickets = [1, 2, 3, 4, 5, 6];
    const made = await Promise.all(tickets.map((ticket) => createWorktree(repo.workdir, ticket, { kind: "new" }, env)));
    for (const tree of made) expect(existsSync(tree.path)).toBe(true);
    await Promise.all(tickets.map((ticket) => removeWorktree(repo.workdir, ticket, env)));
    for (const tree of made) expect(existsSync(tree.path)).toBe(false);
    expect([...(await localBranches(repo.workdir, env))].filter((name) => name.startsWith("krispy-run/"))).toEqual([]);
  });

  it("waits out a lock another git holds for a moment", async () => {
    const lock = join(repo.workdir, ".git", "config.lock");
    writeFileSync(lock, "");
    setTimeout(() => rmSync(lock), 120);
    await rememberBranches(repo.workdir, 12, new Set(["main"]), env);
    expect(git(repo.workdir, "config", "--local", "--get-all", "krispy.branches-at-start-12")).toContain("main");
  });

  /** A stand-in `git` that fails with `message` and counts how often it was run. */
  const failingGit = (message: string): { path: string; calls: () => number } => {
    const bin = join(repo.root, "bin");
    mkdirSync(bin, { recursive: true });
    const log = join(bin, "calls");
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho call >> '${log}'\necho "${message}" >&2\nexit 1\n`, { mode: 0o755 });
    return { path: bin, calls: () => readFileSync(log, "utf8").trim().split("\n").length };
  };

  it("tries a locked ref again a few times, then says why it failed", async () => {
    const fake = failingGit("error: cannot lock ref 'refs/remotes/origin/main': is at a but expected b");
    await expect(originUrl(repo.workdir, { ...env, PATH: fake.path })).rejects.toThrow("cannot lock ref");
    expect(fake.calls()).toBe(6);
  });

  it("runs any other failure once", async () => {
    const fake = failingGit("fatal: not a git repository");
    await expect(originUrl(repo.workdir, { ...env, PATH: fake.path })).rejects.toThrow("not a git repository");
    expect(fake.calls()).toBe(1);
  });
});

describe("createWorktree", () => {
  it("starts a new branch from the default branch, whatever it is called", async () => {
    const tree = await createWorktree(repo.workdir, 12, { kind: "new" }, env);
    expect(tree).toEqual({ path: worktreePath(repo.workdir, 12), branch: "krispy-run/12", base: "refs/remotes/origin/trunk" });
    expect(git(tree.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("krispy-run/12");
    expect(git(tree.path, "rev-parse", "HEAD")).toBe(repo.trunkSha);
  });

  it("sees commits pushed to origin since the clone was made", async () => {
    git(repo.workdir, "switch", "-c", "scratch");
    const other = join(repo.root, "other");
    git(repo.root, "clone", repo.origin, other);
    git(other, "commit", "--allow-empty", "-m", "newer");
    git(other, "push", "origin", "trunk");
    const tree = await createWorktree(repo.workdir, 12, { kind: "new" }, env);
    expect(git(tree.path, "rev-parse", "HEAD")).toBe(git(other, "rev-parse", "HEAD"));
  });

  it("starts on an existing branch itself, at its tip, tracking it on origin", async () => {
    const tree = await createWorktree(repo.workdir, 12, { kind: "existing", name: "krispy/12-widgets" }, env);
    expect(tree.branch).toBe("krispy/12-widgets");
    expect(tree.base).toBe("refs/remotes/origin/krispy/12-widgets");
    expect(git(tree.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("krispy/12-widgets");
    expect(git(tree.path, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/krispy/12-widgets");
    expect(git(tree.path, "rev-parse", "HEAD")).toBe(repo.prSha);
    expect(existsSync(join(tree.path, "feature.txt"))).toBe(true);
  });

  it("pushes from an existing-branch worktree to that branch on origin", async () => {
    const tree = await createWorktree(repo.workdir, 12, { kind: "existing", name: "krispy/12-widgets" }, env);
    git(tree.path, "commit", "--allow-empty", "-m", "fix");
    git(tree.path, "push");
    expect(git(repo.origin, "rev-parse", "krispy/12-widgets")).toBe(git(tree.path, "rev-parse", "HEAD"));
  });

  it.each([
    ["not checked out", (): void => undefined],
    [
      "checked out in the clone",
      (): void => {
        git(repo.workdir, "switch", "krispy/12-widgets");
      },
    ],
  ])("refuses to take over a local branch of that name that is %s", async (_name, arrange) => {
    git(repo.workdir, "branch", "krispy/12-widgets", "origin/krispy/12-widgets");
    arrange();
    const refusal = await createWorktree(repo.workdir, 12, { kind: "existing", name: "krispy/12-widgets" }, env).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(BranchInTheWayError);
    expect(refusal).toBeInstanceOf(WorktreeError);
    expect((refusal as Error).message).toMatch(/already has a local branch krispy\/12-widgets/);
    expect(existsSync(worktreePath(repo.workdir, 12))).toBe(false);
  });

  it.each(["-x", "--upload-pack=x", "a b", "a;b", "$(id)", ""])("refuses the branch name %j", async (name) => {
    const refusal = await createWorktree(repo.workdir, 12, { kind: "existing", name }, env).catch((e: unknown) => e);
    expect((refusal as Error).message).toMatch(/unsafe branch name/);
    // Not the old-branch refusal: that one has its own comment.
    expect(refusal).not.toBeInstanceOf(BranchInTheWayError);
  });

  it("fails clearly when the branch doesn't exist, and that isn't the old-branch refusal", async () => {
    const failure = await createWorktree(repo.workdir, 12, { kind: "existing", name: "nope" }, env).catch((e: unknown) => e);
    expect((failure as Error).message).toMatch(/worktree|invalid|not a|unknown/i);
    expect(failure).toBeInstanceOf(WorktreeError);
    expect(failure).not.toBeInstanceOf(BranchInTheWayError);
  });

  it("replaces the worktree an earlier run of the same ticket left", async () => {
    const first = await createWorktree(repo.workdir, 12, { kind: "new" }, env);
    await import("node:fs/promises").then((fs) => fs.writeFile(join(first.path, "leftover.txt"), "x"));
    const second = await createWorktree(repo.workdir, 12, { kind: "new" }, env);
    expect(second.path).toBe(first.path);
    expect(existsSync(join(second.path, "leftover.txt"))).toBe(false);
  });

  it("keeps other tickets' worktrees apart", async () => {
    const a = await createWorktree(repo.workdir, 12, { kind: "new" }, env);
    const b = await createWorktree(repo.workdir, 13, { kind: "new" }, env);
    expect(a.path).not.toBe(b.path);
    expect(existsSync(a.path) && existsSync(b.path)).toBe(true);
  });

  it("keeps .krispy/ out of git status in the clone, without editing a tracked file", async () => {
    await createWorktree(repo.workdir, 12, { kind: "new" }, env);
    await createWorktree(repo.workdir, 13, { kind: "new" }, env);
    expect(git(repo.workdir, "status", "--porcelain")).toBe("");
    const exclude = readFileSync(join(repo.workdir, ".git", "info", "exclude"), "utf8");
    expect(exclude.split("\n").filter((l) => l === ".krispy/")).toHaveLength(1);
  });
});

describe("a conflict fix on the PR's branch (#66)", () => {
  /** The default branch gains a `feature.txt` of its own, which the PR branch has too: the two can't merge without help. */
  function trunkMoves(): string {
    const other = join(repo.root, "other");
    git(repo.root, "clone", repo.origin, other);
    writeFileSync(join(other, "feature.txt"), "from trunk\n");
    git(other, "add", ".");
    git(other, "commit", "-m", "trunk adds feature.txt");
    git(other, "push", "origin", "trunk");
    return git(other, "rev-parse", "HEAD");
  }

  it("gets a worktree at the PR's head, where the default branch conflicts, and a resolved merge pushes without force", async () => {
    const trunkTip = trunkMoves();
    const tree = await createWorktree(repo.workdir, 12, { kind: "existing", name: "krispy/12-widgets" }, env);
    expect(git(tree.path, "rev-parse", "HEAD")).toBe(repo.prSha);

    // The merge the prompt runs stops on the conflict and leaves the files for the agent.
    expect(() => git(tree.path, "merge", "--no-edit", "origin/trunk")).toThrow();
    expect(git(tree.path, "diff", "--name-only", "--diff-filter=U")).toBe("feature.txt");

    // The check the prompt runs before it commits catches a file that still holds a marker, even once it is staged.
    git(tree.path, "add", "feature.txt");
    expect(() => git(tree.path, "diff", "--check", "HEAD")).toThrow();

    writeFileSync(join(tree.path, "feature.txt"), "feature and trunk\n");
    git(tree.path, "add", "feature.txt");
    expect(() => git(tree.path, "diff", "--check", "HEAD")).not.toThrow();
    git(tree.path, "commit", "--no-edit");

    // A merge commit: the PR's own commit first, the default branch's tip second, so the reviewed commits are kept.
    const merged = git(tree.path, "rev-parse", "HEAD");
    expect(git(tree.path, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toEqual([merged, repo.prSha, trunkTip]);

    git(tree.path, "push", "origin", "HEAD");
    expect(git(repo.origin, "rev-parse", "krispy/12-widgets")).toBe(merged);
    // A push that only adds to the branch: the old head is an ancestor of the new one, so no force was needed.
    expect(() => git(repo.origin, "merge-base", "--is-ancestor", repo.prSha, merged)).not.toThrow();
  });

  it("replaces a worktree an earlier run left in the middle of a merge", async () => {
    trunkMoves();
    const first = await createWorktree(repo.workdir, 12, { kind: "existing", name: "krispy/12-widgets" }, env);
    expect(() => git(first.path, "merge", "--no-edit", "origin/trunk")).toThrow();
    const second = await createWorktree(repo.workdir, 12, { kind: "existing", name: "krispy/12-widgets" }, env);
    expect(second.path).toBe(first.path);
    expect(git(second.path, "status", "--porcelain")).toBe("");
    expect(git(second.path, "rev-parse", "HEAD")).toBe(repo.prSha);
  });
});

describe("removeWorktree", () => {
  it("removes the PR branch it made, but not a branch that was already there", async () => {
    await createWorktree(repo.workdir, 12, { kind: "existing", name: "krispy/12-widgets" }, env);
    await removeWorktree(repo.workdir, 12, env);
    expect(git(repo.workdir, "branch", "--list", "krispy/12-widgets")).toBe("");
    expect(git(repo.workdir, "branch", "--list", "trunk")).toContain("trunk");
  });

  it.each([
    ["a new branch", { kind: "new" } as const, "krispy-run/12"],
    ["an existing branch", { kind: "existing", name: "krispy/12-widgets" } as const, "krispy/12-widgets"],
  ])("keeps a local branch of the person's own that the run switched to, after %s", async (_name, branch, made) => {
    git(repo.workdir, "branch", "keep-me");
    git(repo.workdir, "branch", "unpushed", "trunk");
    const tree = await createWorktree(repo.workdir, 12, branch, env);
    git(tree.path, "switch", "unpushed");
    git(tree.path, "commit", "--allow-empty", "-m", "work that exists nowhere else");
    git(tree.path, "switch", "keep-me");
    await removeWorktree(repo.workdir, 12, env);
    expect(git(repo.workdir, "branch", "--list", "keep-me")).toContain("keep-me");
    expect(git(repo.workdir, "branch", "--list", "unpushed")).toContain("unpushed");
    expect(git(repo.workdir, "log", "-1", "--format=%s", "unpushed")).toBe("work that exists nowhere else");
    expect(git(repo.workdir, "branch", "--list", made)).toBe("");
  });

  it("removes the branch it made even when the run switched away from it, and forgets the record", async () => {
    const tree = await createWorktree(repo.workdir, 12, { kind: "existing", name: "krispy/12-widgets" }, env);
    git(tree.path, "switch", "--detach");
    await removeWorktree(repo.workdir, 12, env);
    expect(git(repo.workdir, "branch", "--list", "krispy/12-widgets")).toBe("");
    // git config exits non-zero when no key matches.
    expect(() => git(repo.workdir, "config", "--local", "--get-regexp", "^krispy\\.branch-")).toThrow();
  });

  it("doesn't delete a branch of the same name that a person made after the record was cleared", async () => {
    await createWorktree(repo.workdir, 12, { kind: "existing", name: "krispy/12-widgets" }, env);
    await removeWorktree(repo.workdir, 12, env);
    git(repo.workdir, "branch", "krispy/12-widgets", "origin/krispy/12-widgets");
    await removeWorktree(repo.workdir, 12, env);
    expect(git(repo.workdir, "branch", "--list", "krispy/12-widgets")).toContain("krispy/12-widgets");
  });

  it("leaves the clone's own branch alone when the worktree path is only a folder", async () => {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(worktreePath(repo.workdir, 12), { recursive: true });
    git(repo.workdir, "branch", "keep-me");
    await removeWorktree(repo.workdir, 12, env);
    expect(git(repo.workdir, "branch", "--list", "keep-me")).toContain("keep-me");
    expect(git(repo.workdir, "branch", "--show-current")).toBe("trunk");
  });

  it("removes the directory and the runner's branch, and is quiet when there is nothing", async () => {
    const tree = await createWorktree(repo.workdir, 12, { kind: "new" }, env);
    await removeWorktree(repo.workdir, 12, env);
    expect(existsSync(tree.path)).toBe(false);
    expect(git(repo.workdir, "branch", "--list", runBranch(12))).toBe("");
    expect(git(repo.workdir, "worktree", "list", "--porcelain")).not.toContain("issue-12");
    await expect(removeWorktree(repo.workdir, 12, env)).resolves.toBeUndefined();
  });
});

describe("a run that was cut off (#64)", () => {
  /** Starts a run the way `LocalRunner` does: the worktree, then the branches the clone has, saved. */
  async function startRun(branch: Parameters<typeof createWorktree>[2]): Promise<string> {
    const tree = await createWorktree(repo.workdir, 12, branch, env);
    await rememberBranches(repo.workdir, 12, await localBranches(repo.workdir, env), env);
    return tree.path;
  }

  it("a branch the run made, already on origin, is removed by the next createWorktree, so a fix on it can start", async () => {
    const path = await startRun({ kind: "new" });
    git(path, "switch", "-c", "krispy/12-widgets", "origin/krispy/12-widgets");
    // The launcher died here: no `recordRunBranch`. The next run of the ticket starts a fix on that PR's branch.
    const tree = await createWorktree(repo.workdir, 12, { kind: "existing", name: "krispy/12-widgets" }, env);
    expect(tree.branch).toBe("krispy/12-widgets");
    expect(git(tree.path, "rev-parse", "HEAD")).toBe(repo.prSha);
  });

  it("the same branch with commits that aren't on origin is kept, and the log says why", async () => {
    const path = await startRun({ kind: "new" });
    git(path, "switch", "-c", "krispy/12-widgets", "origin/krispy/12-widgets");
    git(path, "commit", "--allow-empty", "-m", "work that exists nowhere else");
    const lines: string[] = [];
    await removeWorktree(repo.workdir, 12, env, (line) => lines.push(line));
    expect(git(repo.workdir, "log", "-1", "--format=%s", "krispy/12-widgets")).toBe("work that exists nowhere else");
    expect(lines.join("\n")).toMatch(/kept the local branch krispy\/12-widgets.*aren't on origin/);
  });

  it("a branch that existed before the run and is checked out in the worktree is never put on the list", async () => {
    git(repo.workdir, "branch", "keep-me", "origin/krispy/12-widgets");
    const path = await startRun({ kind: "new" });
    git(path, "switch", "keep-me");
    await removeWorktree(repo.workdir, 12, env);
    expect(git(repo.workdir, "branch", "--list", "keep-me")).toContain("keep-me");
    expect(() => git(repo.workdir, "config", "--local", "--get-all", "krispy.run-created-12")).toThrow();
  });

  it("after a normal end the saved list is gone, and a later cleanup records nothing", async () => {
    const path = await startRun({ kind: "new" });
    git(path, "switch", "-c", "krispy/12-widgets", "origin/krispy/12-widgets");
    await recordRunBranch(repo.workdir, 12, await localBranches(repo.workdir, env).then((all) => new Set([...all].filter((n) => n !== "krispy/12-widgets"))), env);
    expect(() => git(repo.workdir, "config", "--local", "--get-all", "krispy.branches-at-start-12")).toThrow();
    await removeWorktree(repo.workdir, 12, env);
    expect(git(repo.workdir, "branch", "--list", "krispy/12-widgets")).toBe("");
    expect(() => git(repo.workdir, "config", "--local", "--get-all", "krispy.branches-at-start-12")).toThrow();
  });

  it("a run that ended normally leaves nothing for a cleanup to add", async () => {
    await createWorktree(repo.workdir, 12, { kind: "new" }, env);
    await removeWorktree(repo.workdir, 12, env);
    expect(() => git(repo.workdir, "config", "--local", "--get-all", "krispy.run-created-12")).toThrow();
  });
});

describe("changedFiles (#96)", () => {
  it("lists both the old and the new path of a moved file, whatever diff.renames says", async () => {
    const other = join(repo.root, "other");
    git(repo.root, "clone", repo.origin, other);
    git(other, "switch", "-c", "mover");
    mkdirSync(join(other, "docs"));
    git(other, "mv", "README.md", "docs/README.md");
    git(other, "commit", "-m", "move the readme");
    git(other, "push", "origin", "mover");
    const sha = git(other, "rev-parse", "HEAD");
    git(repo.workdir, "fetch", "origin");
    expect((await changedFiles(repo.workdir, sha, env)).sort()).toEqual(["README.md", "docs/README.md"]);
  });
});

describe("originUrl", () => {
  it("reads the origin of the clone", async () => {
    expect(await originUrl(repo.workdir, env)).toBe(repo.origin);
  });

  it("throws for a directory that isn't a clone", async () => {
    await expect(originUrl(repo.root, env)).rejects.toThrow();
  });
});
