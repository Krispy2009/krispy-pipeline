import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { git, makeRepoFixture, type RepoFixture } from "../testing/repo-fixture.js";
import { createWorktree, originMatches, originUrl, removeWorktree, runBranch, worktreePath } from "./worktree.js";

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

describe("createWorktree", () => {
  it("starts a new branch from the default branch, whatever it is called", async () => {
    const tree = await createWorktree(repo.workdir, 12, { kind: "new" }, env);
    expect(tree).toEqual({ path: worktreePath(repo.workdir, 12), branch: "krispy-run/12" });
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

  it("starts at the tip of an existing branch", async () => {
    const tree = await createWorktree(repo.workdir, 12, { kind: "existing", name: "krispy/12-widgets" }, env);
    expect(git(tree.path, "rev-parse", "HEAD")).toBe(repo.prSha);
    expect(existsSync(join(tree.path, "feature.txt"))).toBe(true);
  });

  it.each(["-x", "--upload-pack=x", "a b", "a;b", "$(id)", ""])("refuses the branch name %j", async (name) => {
    await expect(createWorktree(repo.workdir, 12, { kind: "existing", name }, env)).rejects.toThrow(/unsafe branch name/);
  });

  it("fails clearly when the branch doesn't exist", async () => {
    await expect(createWorktree(repo.workdir, 12, { kind: "existing", name: "nope" }, env)).rejects.toThrow(/worktree|invalid|not a|unknown/i);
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

describe("removeWorktree", () => {
  it("removes the directory and the runner's branch, and is quiet when there is nothing", async () => {
    const tree = await createWorktree(repo.workdir, 12, { kind: "new" }, env);
    await removeWorktree(repo.workdir, 12, env);
    expect(existsSync(tree.path)).toBe(false);
    expect(git(repo.workdir, "branch", "--list", runBranch(12))).toBe("");
    expect(git(repo.workdir, "worktree", "list", "--porcelain")).not.toContain("issue-12");
    await expect(removeWorktree(repo.workdir, 12, env)).resolves.toBeUndefined();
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
