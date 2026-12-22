import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { git, makeRepoFixture, type RepoFixture } from "../testing/repo-fixture.js";
import {
  copyOlder,
  discardWork,
  olderPath,
  pruneSavedWork,
  restoreWork,
  SAVED_COPY,
  SAVED_DIR,
  SAVED_OLDER_COPY,
  SAVED_WORK_DAYS,
  saveWork,
  savedPath,
  snapshotSetup,
  type SavedKey,
} from "./saved.js";
import { createWorktree, removeWorktree, type Worktree } from "./worktree.js";

// Saved edits (#77), on real git: a run that stopped to ask something leaves its edits as a patch, and the next run of that
// step puts them on its fresh worktree.

const env = { PATH: process.env.PATH ?? "", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const PR_BRANCH = "krispy/12-widgets";
const BUILD: SavedKey = { ticket: 12, command: "build" };
const FIX: SavedKey = { ticket: 12, command: "fix", pr: 32 };
/** Every byte value, so a binary file that is mangled by text handling shows up. */
const BYTES = Buffer.from([0, 1, 2, 255, 254, 13, 10, 0, 128, 200, 0, 7]);

let repo: RepoFixture;
beforeEach(() => {
  repo = makeRepoFixture();
});
afterEach(() => repo.cleanup());

const start = (kind: "new" | "pr" = "new"): Promise<Worktree> =>
  createWorktree(repo.workdir, 12, kind === "new" ? { kind: "new" } : { kind: "existing", name: PR_BRANCH }, env);
const write = (tree: Worktree, path: string, text: string | Buffer): void => {
  mkdirSync(join(tree.path, path, ".."), { recursive: true });
  writeFileSync(join(tree.path, path), text);
};
const lines = (text: string): string[] => text.split("\n").filter((line) => line !== "");
/** What a tree has changed since its commit, by kind. The fixture's `git` trims, so this reads names, not columns. */
const changes = (tree: Worktree): { modified: string[]; deleted: string[]; untracked: string[]; staged: string[] } => ({
  modified: lines(git(tree.path, "ls-files", "--modified")).filter((name) => existsSync(join(tree.path, name))),
  deleted: lines(git(tree.path, "ls-files", "--deleted")),
  untracked: lines(git(tree.path, "ls-files", "--others", "--exclude-standard")),
  staged: lines(git(tree.path, "diff", "--cached", "--name-only")),
});
/** A trunk commit from a second clone, so the next worktree starts from a default branch that has moved. */
function moveTrunk(file: string, text: string): void {
  const other = join(repo.root, "other");
  if (!existsSync(other)) git(repo.root, "clone", repo.origin, other);
  writeFileSync(join(other, file), text);
  git(other, "add", ".");
  git(other, "commit", "-m", `change ${file}`);
  git(other, "push", "origin", "trunk");
}

describe("saveWork and restoreWork", () => {
  it("hands modified, new, deleted, binary and locally committed files to the next worktree, uncommitted", async () => {
    const tree = await start("pr");
    // A commit that was never pushed, then edits on top of it.
    write(tree, "local.txt", "committed here\n");
    git(tree.path, "add", "local.txt");
    git(tree.path, "commit", "-m", "local only");
    write(tree, "README.md", "# widgets\nmore\n");
    write(tree, "new.txt", "brand new\n");
    write(tree, "deep/er/new.txt", "in a folder\n");
    write(tree, "bin.dat", BYTES);
    rmSync(join(tree.path, "feature.txt"));
    const before = changes(tree);

    expect(await saveWork(repo.workdir, tree, FIX, env)).toBe("saved");
    // Saving left the kept worktree as it was: nothing staged, the same edits.
    expect(changes(tree)).toEqual(before);
    expect(changes(tree).staged).toEqual([]);
    const patch = savedPath(repo.workdir, FIX);
    expect(statSync(patch).mode & 0o777).toBe(0o600);
    expect(statSync(join(repo.workdir, SAVED_DIR)).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(repo.workdir, SAVED_DIR))).toEqual(["issue-12-fix-32.patch"]);

    // The next run: a fresh copy, which is how createWorktree replaces the kept one.
    const fresh = await start("pr");
    expect(existsSync(join(fresh.path, "new.txt"))).toBe(false);
    expect(await restoreWork(repo.workdir, fresh, FIX, env)).toBe("restored");
    expect(readFileSync(join(fresh.path, "README.md"), "utf8")).toBe("# widgets\nmore\n");
    expect(existsSync(join(fresh.path, "feature.txt"))).toBe(false);
    expect(readFileSync(join(fresh.path, "new.txt"), "utf8")).toBe("brand new\n");
    expect(readFileSync(join(fresh.path, "deep/er/new.txt"), "utf8")).toBe("in a folder\n");
    expect(readFileSync(join(fresh.path, "local.txt"), "utf8")).toBe("committed here\n");
    expect(readFileSync(join(fresh.path, "bin.dat")).equals(BYTES)).toBe(true);
    // As the run left them: nothing staged, nothing committed, new files untracked.
    expect(git(fresh.path, "rev-parse", "HEAD")).toBe(repo.prSha);
    expect(changes(fresh)).toEqual({
      modified: ["README.md"],
      deleted: ["feature.txt"],
      untracked: ["bin.dat", "deep/er/new.txt", "local.txt", "new.txt"],
      staged: [],
    });
  });

  it("is the same for a build on a new branch", async () => {
    const tree = await start();
    write(tree, "README.md", "# widgets\nedited\n");
    write(tree, "added.txt", "added\n");
    expect(await saveWork(repo.workdir, tree, BUILD, env)).toBe("saved");
    const fresh = await start();
    expect(await restoreWork(repo.workdir, fresh, BUILD, env)).toBe("restored");
    expect(readFileSync(join(fresh.path, "README.md"), "utf8")).toBe("# widgets\nedited\n");
    expect(readFileSync(join(fresh.path, "added.txt"), "utf8")).toBe("added\n");
    expect(git(fresh.path, "rev-parse", "HEAD")).toBe(repo.trunkSha);
  });

  it("leaves out ignored files and the run's own .krispy folder", async () => {
    appendFileSync(join(repo.workdir, ".git/info/exclude"), "ignored.log\nnode_modules/\n");
    const tree = await start();
    write(tree, "kept.txt", "kept\n");
    write(tree, "ignored.log", "noise\n");
    write(tree, "node_modules/pkg/index.js", "module.exports = 1;\n");
    write(tree, ".krispy/plan-12.md", "a plan\n");
    expect(await saveWork(repo.workdir, tree, BUILD, env)).toBe("saved");
    const text = readFileSync(savedPath(repo.workdir, BUILD), "utf8");
    expect(text).toContain("kept.txt");
    for (const left of ["ignored.log", "node_modules", "plan-12"]) expect(text).not.toContain(left);
    const fresh = await start();
    expect(await restoreWork(repo.workdir, fresh, BUILD, env)).toBe("restored");
    expect(existsSync(join(fresh.path, "ignored.log"))).toBe(false);
    expect(existsSync(join(fresh.path, "kept.txt"))).toBe(true);
  });

  it("rejects when its time is up (#124), keeps the earlier patch and leaves no partial file", async () => {
    const tree = await start();
    write(tree, "new.txt", "x\n");
    await saveWork(repo.workdir, tree, BUILD, env);
    const earlier = readFileSync(savedPath(repo.workdir, BUILD), "utf8");
    write(tree, "more.txt", "y\n");
    await expect(saveWork(repo.workdir, tree, BUILD, env, { signal: AbortSignal.abort() })).rejects.toThrow("the time limit passed");
    expect(readFileSync(savedPath(repo.workdir, BUILD), "utf8")).toBe(earlier);
    expect(readdirSync(join(repo.workdir, SAVED_DIR))).toEqual(["issue-12-build.patch"]);
  });

  it("makes no commit, ref, stash or change to the clone", async () => {
    const tree = await start();
    write(tree, "new.txt", "x\n");
    git(tree.path, "add", "new.txt");
    const refs = git(repo.workdir, "for-each-ref");
    const head = git(tree.path, "rev-parse", "HEAD");
    await saveWork(repo.workdir, tree, BUILD, env);
    expect(git(repo.workdir, "for-each-ref")).toBe(refs);
    expect(git(tree.path, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo.workdir, "stash", "list")).toBe("");
    // The clone's own working tree stays clean, and the patch is where `.krispy/` is ignored.
    expect(git(repo.workdir, "status", "--porcelain")).toBe("");
    // What the run had staged is still staged: saving used a temporary index.
    expect(changes(tree).staged).toEqual(["new.txt"]);
  });

  describe("with nothing to save", () => {
    it("removes an older patch", async () => {
      const tree = await start();
      write(tree, "new.txt", "x\n");
      expect(await saveWork(repo.workdir, tree, BUILD, env)).toBe("saved");
      git(tree.path, "clean", "-fdq");
      expect(await saveWork(repo.workdir, tree, BUILD, env)).toBe("empty");
      expect(existsSync(savedPath(repo.workdir, BUILD))).toBe(false);
      expect(readdirSync(join(repo.workdir, SAVED_DIR))).toEqual([]);
    });

    it("keeps an older patch when told the edits are still only there", async () => {
      const tree = await start();
      write(tree, "new.txt", "x\n");
      await saveWork(repo.workdir, tree, BUILD, env);
      git(tree.path, "clean", "-fdq");
      expect(await saveWork(repo.workdir, tree, BUILD, env, { unapplied: true })).toBe("empty");
      expect(existsSync(savedPath(repo.workdir, BUILD))).toBe(true);
    });

    it("restores nothing, and says none", async () => {
      const tree = await start();
      expect(await restoreWork(repo.workdir, tree, BUILD, env)).toBe("none");
      expect(changes(tree)).toEqual({ modified: [], deleted: [], untracked: [], staged: [] });
      expect(existsSync(join(tree.path, SAVED_COPY))).toBe(false);
    });
  });

  describe("when the default branch has moved", () => {
    it("still restores edits that don't touch what changed", async () => {
      const tree = await start();
      write(tree, "mine.txt", "mine\n");
      write(tree, "README.md", "# widgets\nmy line\n");
      await saveWork(repo.workdir, tree, BUILD, env);
      moveTrunk("elsewhere.txt", "someone else\n");
      const fresh = await start();
      expect(git(fresh.path, "rev-parse", "HEAD")).not.toBe(repo.trunkSha);
      expect(await restoreWork(repo.workdir, fresh, BUILD, env)).toBe("restored");
      expect(readFileSync(join(fresh.path, "mine.txt"), "utf8")).toBe("mine\n");
      expect(existsSync(join(fresh.path, "elsewhere.txt"))).toBe(true);
    });

    it("merges an edit to a file that changed elsewhere when the changes don't overlap", async () => {
      // The 3-way apply is what makes this work.
      const numbered = (first: string, last: string): string => [first, ...Array.from({ length: 8 }, (_, i) => `line ${i + 2}`), last].join("\n") + "\n";
      moveTrunk("notes.txt", numbered("line 1", "line 10"));
      const tree = await start();
      write(tree, "notes.txt", numbered("line 1", "my last line"));
      await saveWork(repo.workdir, tree, BUILD, env);
      moveTrunk("notes.txt", numbered("their first line", "line 10"));
      const fresh = await start();
      expect(await restoreWork(repo.workdir, fresh, BUILD, env)).toBe("restored");
      expect(readFileSync(join(fresh.path, "notes.txt"), "utf8")).toBe(numbered("their first line", "my last line"));
    });

    it("says conflict when it doesn't apply, leaving a clean tree, no markers, setup's files and a copy of the patch", async () => {
      appendFileSync(join(repo.workdir, ".git/info/exclude"), "node_modules/\n");
      const tree = await start();
      write(tree, "README.md", "# my title\n");
      write(tree, "mine.txt", "mine\n");
      await saveWork(repo.workdir, tree, BUILD, env);
      moveTrunk("README.md", "# their title\n");
      const fresh = await start();
      // What `setup` left: ignored, so it must survive.
      write(fresh, "node_modules/pkg/index.js", "module.exports = 1;\n");

      expect(await restoreWork(repo.workdir, fresh, BUILD, env)).toBe("conflict");
      expect(readFileSync(join(fresh.path, "README.md"), "utf8")).toBe("# their title\n");
      expect(existsSync(join(fresh.path, "mine.txt"))).toBe(false);
      expect(changes(fresh)).toEqual({ modified: [], deleted: [], untracked: [], staged: [] });
      expect(git(fresh.path, "status", "--porcelain")).toBe("");
      expect(readFileSync(join(fresh.path, "README.md"), "utf8")).not.toContain("<<<<<<<");
      expect(existsSync(join(fresh.path, "node_modules/pkg/index.js"))).toBe(true);
      // The patch for the agent to read, and the one on disk, both still whole.
      const original = readFileSync(savedPath(repo.workdir, BUILD), "utf8");
      expect(readFileSync(join(fresh.path, SAVED_COPY), "utf8")).toBe(original);
      expect(original).toContain("# my title");
      // A run that saves nothing afterwards must not lose it.
      await saveWork(repo.workdir, fresh, BUILD, env, { unapplied: true });
      expect(readFileSync(savedPath(repo.workdir, BUILD), "utf8")).toBe(original);
      expect(existsSync(olderPath(repo.workdir, BUILD))).toBe(false);
    });
  });

  describe("a second question after a conflict (#83)", () => {
    /** Saves `README.md` edited, moves trunk under it, and restores into a fresh tree: a conflict. */
    async function conflict(title: string): Promise<Worktree> {
      const tree = await start();
      write(tree, "README.md", `# ${title}\n`);
      write(tree, `${title.replace(/ /g, "-")}.txt`, "mine\n");
      await saveWork(repo.workdir, tree, BUILD, env);
      moveTrunk("README.md", `# their ${title}\n`);
      const fresh = await start();
      expect(await restoreWork(repo.workdir, fresh, BUILD, env)).toBe("conflict");
      return fresh;
    }

    it("keeps the patch that didn't apply beside the new one", async () => {
      const original = await (async () => {
        const fresh = await conflict("first");
        const text = readFileSync(savedPath(repo.workdir, BUILD), "utf8");
        write(fresh, "second.txt", "redone\n");
        expect(await saveWork(repo.workdir, fresh, BUILD, env, { unapplied: true })).toBe("saved");
        return text;
      })();
      const dir = join(repo.workdir, SAVED_DIR);
      expect(readdirSync(dir).sort()).toEqual(["issue-12-build-older.patch", "issue-12-build.patch"]);
      expect(readFileSync(olderPath(repo.workdir, BUILD), "utf8")).toBe(original);
      expect(readFileSync(savedPath(repo.workdir, BUILD), "utf8")).toContain("second.txt");
      expect(readFileSync(savedPath(repo.workdir, BUILD), "utf8")).not.toContain("first.txt");
      expect(statSync(olderPath(repo.workdir, BUILD)).mode & 0o777).toBe(0o600);
    });

    it("keeps every patch that didn't apply, in order, after a second conflict", async () => {
      const first = await conflict("first");
      const one = readFileSync(savedPath(repo.workdir, BUILD), "utf8");
      write(first, "README.md", "# second\n");
      await saveWork(repo.workdir, first, BUILD, env, { unapplied: true });
      const two = readFileSync(savedPath(repo.workdir, BUILD), "utf8");
      // Trunk moves again, so the second patch doesn't apply either.
      moveTrunk("README.md", "# their second\n");
      const fresh = await start();
      expect(await restoreWork(repo.workdir, fresh, BUILD, env)).toBe("conflict");
      write(fresh, "third.txt", "three\n");
      expect(await saveWork(repo.workdir, fresh, BUILD, env, { unapplied: true })).toBe("saved");
      expect(readFileSync(olderPath(repo.workdir, BUILD), "utf8")).toBe(one + two);
      expect(readFileSync(savedPath(repo.workdir, BUILD), "utf8")).toContain("third.txt");
    });

    it("fails and keeps the patch when the older file can't be read", async () => {
      const fresh = await conflict("first");
      const patch = readFileSync(savedPath(repo.workdir, BUILD), "utf8");
      mkdirSync(olderPath(repo.workdir, BUILD));
      write(fresh, "second.txt", "redone\n");
      // The error must come from reading the older file. Without that, the failure would come later, from the rename.
      await expect(saveWork(repo.workdir, fresh, BUILD, env, { unapplied: true })).rejects.toMatchObject({ code: "EISDIR", syscall: "read" });
      expect(readFileSync(savedPath(repo.workdir, BUILD), "utf8")).toBe(patch);
      expect(statSync(olderPath(repo.workdir, BUILD)).isDirectory()).toBe(true);
    });

    it("leaves both alone when the run saved nothing", async () => {
      const fresh = await conflict("first");
      write(fresh, "second.txt", "redone\n");
      await saveWork(repo.workdir, fresh, BUILD, env, { unapplied: true });
      const older = readFileSync(olderPath(repo.workdir, BUILD), "utf8");
      const newest = readFileSync(savedPath(repo.workdir, BUILD), "utf8");
      git(fresh.path, "clean", "-fdq");
      expect(await saveWork(repo.workdir, fresh, BUILD, env, { unapplied: true })).toBe("empty");
      expect(readFileSync(olderPath(repo.workdir, BUILD), "utf8")).toBe(older);
      expect(readFileSync(savedPath(repo.workdir, BUILD), "utf8")).toBe(newest);
    });

    it("keeps the older patches when a run whose edits applied saves nothing", async () => {
      const fresh = await conflict("first");
      write(fresh, "second.txt", "redone\n");
      await saveWork(repo.workdir, fresh, BUILD, env, { unapplied: true });
      const older = readFileSync(olderPath(repo.workdir, BUILD), "utf8");
      const next = await start();
      expect(await restoreWork(repo.workdir, next, BUILD, env)).toBe("restored");
      git(next.path, "clean", "-fdq");
      git(next.path, "checkout", "--", ".");
      expect(await saveWork(repo.workdir, next, BUILD, env)).toBe("empty");
      expect(existsSync(savedPath(repo.workdir, BUILD))).toBe(false);
      expect(readFileSync(olderPath(repo.workdir, BUILD), "utf8")).toBe(older);
    });

    it("hands the older patches to the worktree, whether or not the newest applied", async () => {
      const fresh = await conflict("first");
      write(fresh, "second.txt", "redone\n");
      await saveWork(repo.workdir, fresh, BUILD, env, { unapplied: true });
      const older = readFileSync(olderPath(repo.workdir, BUILD), "utf8");
      const next = await start();
      expect(await restoreWork(repo.workdir, next, BUILD, env)).toBe("restored");
      expect(await copyOlder(repo.workdir, next, BUILD)).toBe(true);
      expect(readFileSync(join(next.path, SAVED_OLDER_COPY), "utf8")).toBe(older);
      // The copy is inside `.krispy/`, which git ignores, so it is no change of the run's.
      expect(changes(next).untracked).not.toContain(SAVED_OLDER_COPY);
      expect(git(next.path, "status", "--porcelain")).not.toContain("saved-work-older");
    });

    it("copies nothing when there are no older patches", async () => {
      const tree = await start();
      expect(await copyOlder(repo.workdir, tree, BUILD)).toBe(false);
      expect(existsSync(join(tree.path, SAVED_OLDER_COPY))).toBe(false);
    });

    it("names them by ticket, command and PR", () => {
      const names = [BUILD, FIX, { ...FIX, pr: 33 }, { ...BUILD, ticket: 13 }].map((key) => olderPath(repo.workdir, key));
      expect(new Set(names).size).toBe(4);
      expect(names.every((name) => name.endsWith("-older.patch"))).toBe(true);
      expect(names).not.toContain(savedPath(repo.workdir, BUILD));
    });
  });

  describe("what setup changed (#93)", () => {
    const numbered = (first: string, last: string): string => [first, ...Array.from({ length: 8 }, (_, i) => `line ${i + 2}`), last].join("\n") + "\n";

    it("is noted without a commit, a ref, a stash or anything staged", async () => {
      const tree = await start();
      write(tree, "README.md", "# changed by setup\n");
      write(tree, "generated.txt", "generated\n");
      const refs = git(repo.workdir, "for-each-ref");
      const before = changes(tree);
      const noted = await snapshotSetup(tree, env);
      expect(noted.head).toBe(repo.trunkSha);
      expect(noted.tree).toMatch(/^[0-9a-f]{40}$/);
      expect(git(repo.workdir, "for-each-ref")).toBe(refs);
      expect(git(repo.workdir, "stash", "list")).toBe("");
      expect(changes(tree)).toEqual(before);
      expect(changes(tree).staged).toEqual([]);
    });

    it("leaves out a file setup rewrote, deleted or made, and keeps what the run did", async () => {
      const tree = await start();
      write(tree, "README.md", "# stamped by setup\n");
      write(tree, "generated.txt", "generated\n");
      write(tree, "bin.dat", BYTES);
      const afterSetup = await snapshotSetup(tree, env);
      write(tree, "mine.txt", "mine\n");
      expect(await saveWork(repo.workdir, tree, BUILD, env, { afterSetup })).toBe("saved");
      const text = readFileSync(savedPath(repo.workdir, BUILD), "utf8");
      expect(text).toContain("mine.txt");
      for (const left of ["README.md", "generated.txt", "bin.dat", "stamped by setup"]) expect(text, left).not.toContain(left);
    });

    it("leaves out a tracked file setup deleted", async () => {
      const tree = await start("pr");
      rmSync(join(tree.path, "feature.txt"));
      const afterSetup = await snapshotSetup(tree, env);
      write(tree, "mine.txt", "mine\n");
      await saveWork(repo.workdir, tree, FIX, env, { afterSetup });
      const text = readFileSync(savedPath(repo.workdir, FIX), "utf8");
      expect(text).toContain("mine.txt");
      expect(text).not.toContain("feature.txt");
    });

    it("saves nothing when only setup changed anything, and removes an older patch", async () => {
      const tree = await start();
      write(tree, "mine.txt", "mine\n");
      await saveWork(repo.workdir, tree, BUILD, env);
      const fresh = await start();
      write(fresh, "README.md", "# stamped by setup\n");
      const afterSetup = await snapshotSetup(fresh, env);
      expect(await saveWork(repo.workdir, fresh, BUILD, env, { afterSetup })).toBe("empty");
      expect(existsSync(savedPath(repo.workdir, BUILD))).toBe(false);
    });

    it("restores an edit to another part of a file setup also changed", async () => {
      moveTrunk("notes.txt", numbered("line 1", "line 10"));
      const tree = await start();
      write(tree, "notes.txt", numbered("setup one", "line 10"));
      const afterSetup = await snapshotSetup(tree, env);
      write(tree, "notes.txt", numbered("setup one", "my last line"));
      expect(await saveWork(repo.workdir, tree, BUILD, env, { afterSetup })).toBe("saved");
      const text = readFileSync(savedPath(repo.workdir, BUILD), "utf8");
      expect(text).toContain("my last line");
      expect(text).not.toContain("setup one");

      // The next run: setup stamps the first line again, differently.
      const fresh = await start();
      write(fresh, "notes.txt", numbered("setup two", "line 10"));
      expect(await restoreWork(repo.workdir, fresh, BUILD, env)).toBe("restored");
      expect(readFileSync(join(fresh.path, "notes.txt"), "utf8")).toBe(numbered("setup two", "my last line"));
      // As the run left them: unstaged.
      expect(changes(fresh).staged).toEqual([]);
      expect(changes(fresh).modified).toEqual(["notes.txt"]);
    });

    it("restores an edit to a file setup made", async () => {
      const tree = await start();
      write(tree, "generated.txt", "one\ntwo\nthree\n");
      const afterSetup = await snapshotSetup(tree, env);
      write(tree, "generated.txt", "one\ntwo\nmine\n");
      await saveWork(repo.workdir, tree, BUILD, env, { afterSetup });
      const fresh = await start();
      write(fresh, "generated.txt", "one\ntwo\nthree\n");
      expect(await restoreWork(repo.workdir, fresh, BUILD, env)).toBe("restored");
      expect(readFileSync(join(fresh.path, "generated.txt"), "utf8")).toBe("one\ntwo\nmine\n");
    });

    it("still says conflict when setup and the edits change the same lines", async () => {
      moveTrunk("notes.txt", numbered("line 1", "line 10"));
      const tree = await start();
      write(tree, "notes.txt", numbered("setup one", "line 10"));
      const afterSetup = await snapshotSetup(tree, env);
      write(tree, "notes.txt", numbered("my first line", "line 10"));
      await saveWork(repo.workdir, tree, BUILD, env, { afterSetup });
      const fresh = await start();
      write(fresh, "notes.txt", numbered("setup two", "line 10"));
      expect(await restoreWork(repo.workdir, fresh, BUILD, env)).toBe("conflict");
      // Clean checkout, as before: what setup changed in a tracked file is dropped, and the patch is there to read.
      expect(readFileSync(join(fresh.path, "notes.txt"), "utf8")).toBe(numbered("line 1", "line 10"));
      expect(git(fresh.path, "status", "--porcelain")).toBe("");
      expect(readFileSync(join(fresh.path, SAVED_COPY), "utf8")).toContain("my first line");
    });

    it("leaves out setup's change but not work the run had already pushed", async () => {
      const tree = await start("pr");
      write(tree, "README.md", "# stamped by setup\n");
      const afterSetup = await snapshotSetup(tree, env);
      // The run commits and pushes a file, so the base the patch is measured from moves.
      write(tree, "pushed.txt", "pushed\n");
      git(tree.path, "add", "pushed.txt");
      git(tree.path, "commit", "-m", "pushed");
      git(tree.path, "push", "origin", `HEAD:${PR_BRANCH}`);
      git(tree.path, "fetch", "origin");
      write(tree, "after.txt", "after\n");
      expect(await saveWork(repo.workdir, tree, FIX, env, { afterSetup })).toBe("saved");
      const text = readFileSync(savedPath(repo.workdir, FIX), "utf8");
      expect(text).toContain("after.txt");
      for (const left of ["pushed.txt", "README.md", "stamped by setup"]) expect(text, left).not.toContain(left);
    });

    it("still saves the run's edits, setup's changes included, when the note can't be read", async () => {
      const tree = await start();
      write(tree, "README.md", "# stamped by setup\n");
      const afterSetup = { head: repo.trunkSha, tree: "0".repeat(40) };
      write(tree, "mine.txt", "mine\n");
      const failures: unknown[] = [];
      expect(await saveWork(repo.workdir, tree, BUILD, env, { afterSetup, onSetupNoteFailed: (err) => failures.push(err) })).toBe("saved");
      expect(failures).toHaveLength(1);
      const text = readFileSync(savedPath(repo.workdir, BUILD), "utf8");
      expect(text).toContain("mine.txt");
      expect(text).toContain("README.md");
    });

    it("keeps today's result, setup's changes included, when no note was taken", async () => {
      const tree = await start();
      write(tree, "README.md", "# stamped by setup\n");
      write(tree, "mine.txt", "mine\n");
      await saveWork(repo.workdir, tree, BUILD, env);
      const text = readFileSync(savedPath(repo.workdir, BUILD), "utf8");
      expect(text).toContain("mine.txt");
      expect(text).toContain("stamped by setup");
    });
  });

  it("keeps a patch to its own ticket, command and PR", async () => {
    const tree = await start("pr");
    write(tree, "new.txt", "x\n");
    await saveWork(repo.workdir, tree, FIX, env);
    expect(new Set([savedPath(repo.workdir, BUILD), savedPath(repo.workdir, FIX), savedPath(repo.workdir, { ...FIX, pr: 33 }), savedPath(repo.workdir, { ...BUILD, ticket: 13 })]).size).toBe(4);
    const fresh = await start("pr");
    expect(await restoreWork(repo.workdir, fresh, { ...FIX, pr: 33 }, env)).toBe("none");
    expect(await restoreWork(repo.workdir, fresh, BUILD, env)).toBe("none");
    expect(await restoreWork(repo.workdir, fresh, { ...FIX, ticket: 13 }, env)).toBe("none");
    expect(existsSync(join(fresh.path, "new.txt"))).toBe(false);
  });

  it("refuses a key that isn't made of positive whole numbers", () => {
    for (const key of [
      { ticket: 0, command: "build" },
      { ticket: 1.5, command: "build" },
      { ticket: -1, command: "build" },
      { ticket: 12, command: "fix" },
      { ticket: 12, command: "fix", pr: 0 },
      { ticket: Number.NaN, command: "build" },
    ] as SavedKey[]) {
      expect(() => savedPath(repo.workdir, key), JSON.stringify(key)).toThrow(/positive integer/);
    }
  });

  it("lets a run drop restored edits with the commands it is allowed: add everything, then switch with --discard-changes", async () => {
    const tree = await start();
    write(tree, "README.md", "# widgets\nedited\n");
    write(tree, "added.txt", "added\n");
    write(tree, "deep/added.txt", "deep\n");
    await saveWork(repo.workdir, tree, BUILD, env);
    const fresh = await start();
    expect(await restoreWork(repo.workdir, fresh, BUILD, env)).toBe("restored");
    git(fresh.path, "add", "-A");
    git(fresh.path, "switch", "--discard-changes", fresh.branch);
    expect(git(fresh.path, "status", "--porcelain")).toBe("");
    expect(existsSync(join(fresh.path, "added.txt"))).toBe(false);
    expect(existsSync(join(fresh.path, "deep"))).toBe(false);
    expect(readFileSync(join(fresh.path, "README.md"), "utf8")).toBe("# widgets\n");
  });
});

describe("discardWork", () => {
  it("removes the patch, and is quiet when there is none", async () => {
    const tree = await start();
    write(tree, "new.txt", "x\n");
    await saveWork(repo.workdir, tree, BUILD, env);
    await saveWork(repo.workdir, tree, { ...BUILD, ticket: 13 }, env);
    await discardWork(repo.workdir, BUILD);
    expect(existsSync(savedPath(repo.workdir, BUILD))).toBe(false);
    expect(existsSync(savedPath(repo.workdir, { ...BUILD, ticket: 13 }))).toBe(true);
    await expect(discardWork(repo.workdir, BUILD)).resolves.toBeUndefined();
  });

  it("removes the older patches too (#83), and only that step's", async () => {
    mkdirSync(join(repo.workdir, SAVED_DIR), { recursive: true });
    for (const key of [BUILD, FIX]) {
      writeFileSync(savedPath(repo.workdir, key), "newest");
      writeFileSync(olderPath(repo.workdir, key), "older");
    }
    await discardWork(repo.workdir, BUILD);
    expect(readdirSync(join(repo.workdir, SAVED_DIR)).sort()).toEqual(["issue-12-fix-32-older.patch", "issue-12-fix-32.patch"]);
  });

  it("is not undone by removing the worktree", async () => {
    const tree = await start();
    write(tree, "new.txt", "x\n");
    await saveWork(repo.workdir, tree, BUILD, env);
    await removeWorktree(repo.workdir, 12, env);
    expect(existsSync(savedPath(repo.workdir, BUILD))).toBe(true);
  });
});

describe("pruneSavedWork", () => {
  const NOW = 1_800_000_000_000;
  const DAY = 86_400_000;
  const make = (name: string, ageMs: number): string => {
    const dir = join(repo.workdir, SAVED_DIR);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    writeFileSync(file, "patch");
    utimesSync(file, (NOW - ageMs) / 1000, (NOW - ageMs) / 1000);
    return file;
  };

  it(`removes patches written more than ${SAVED_WORK_DAYS} days ago, keeps newer ones, and says which`, async () => {
    expect(SAVED_WORK_DAYS).toBe(14);
    const old = make("issue-1-build.patch", 14 * DAY + 1000);
    const edge = make("issue-2-build.patch", 14 * DAY);
    const recent = make("issue-3-fix-9.patch", 13 * DAY);
    const olderOld = make("issue-5-build-older.patch", 15 * DAY);
    const olderRecent = make("issue-6-fix-9-older.patch", 1 * DAY);
    const leftover = make("issue-4-build.patch.99.tmp", 20 * DAY);
    const other = make("notes.txt", 30 * DAY);
    const said: string[] = [];
    expect(await pruneSavedWork(repo.workdir, NOW, (line) => said.push(line))).toBe(3);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(olderOld)).toBe(false);
    expect(existsSync(olderRecent)).toBe(true);
    expect(existsSync(leftover)).toBe(false);
    expect(existsSync(edge)).toBe(true);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(said.sort()).toEqual([
      "removed saved work issue-1-build.patch: older than 14 days",
      "removed saved work issue-4-build.patch.99.tmp: older than 14 days",
      "removed saved work issue-5-build-older.patch: older than 14 days",
    ]);
  });

  it("is quiet when nothing was ever saved", async () => {
    await expect(pruneSavedWork(repo.workdir, NOW)).resolves.toBe(0);
  });
});
