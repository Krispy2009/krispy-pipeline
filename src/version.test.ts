import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { git } from "./testing/repo-fixture.js";
import { readVersion } from "./version.js";

const SCRIPT = fileURLToPath(new URL("../scripts/write-version.mjs", import.meta.url));
const SHA = "a".repeat(40);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "krispy-version-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs the build's version step in `dir`, and reads back what the launcher would. */
function build() {
  mkdirSync(join(dir, "scripts"), { recursive: true });
  copyFileSync(SCRIPT, join(dir, "scripts", "write-version.mjs"));
  execFileSync(process.execPath, [join(dir, "scripts", "write-version.mjs")], {
    env: { PATH: process.env.PATH ?? "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: tmpdir() },
  });
  return readVersion(join(dir, "dist", "version.json"));
}

/** A clone with the script committed, as the real repo has it. */
function commit(): string {
  mkdirSync(join(dir, "scripts"));
  copyFileSync(SCRIPT, join(dir, "scripts", "write-version.mjs"));
  writeFileSync(join(dir, ".gitignore"), "dist/\n");
  git(dir, "init", "-b", "main");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "first");
  return git(dir, "rev-parse", "HEAD");
}

describe("the version a build records (#129)", () => {
  it("is the commit that was built", () => {
    const sha = commit();
    expect(build()).toEqual({ commit: sha, dirty: false });
  });

  it("says so when the tree had uncommitted changes", () => {
    const sha = commit();
    writeFileSync(join(dir, "new.txt"), "x\n");
    expect(build()).toEqual({ commit: sha, dirty: true });
  });

  it("builds outside a clone, with an unknown commit", () => {
    expect(build()).toEqual({ commit: "unknown", dirty: false });
    expect(JSON.parse(readFileSync(join(dir, "dist", "version.json"), "utf8"))).toEqual({ commit: null, dirty: false });
  });
});

describe("readVersion", () => {
  const read = (text: string) => {
    writeFileSync(join(dir, "version.json"), text);
    return readVersion(join(dir, "version.json"));
  };

  it("reads a good file", () => {
    expect(read(JSON.stringify({ commit: SHA, dirty: true }))).toEqual({ commit: SHA, dirty: true });
  });

  it.each(["", "not json", "{}", '{"commit":"abc","dirty":false}', `{"commit":"${SHA}"}`])("takes %j as unknown", (text) => {
    expect(read(text)).toEqual({ commit: "unknown", dirty: false });
  });

  it("takes a missing file as unknown", () => {
    expect(readVersion(join(dir, "none.json"))).toEqual({ commit: "unknown", dirty: false });
  });
});
