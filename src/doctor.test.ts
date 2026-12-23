import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { cleanEnv, runDoctor, USAGE, type DoctorDeps } from "./doctor.js";
import { TokenUnavailableError, type TokenProvider } from "./github/token.js";
import { checkWorktreePath } from "./runners/worktree.js";
import { makeRepoFixture, type RepoFixture } from "./testing/repo-fixture.js";

// Not shaped like a GitHub token, so only masking the exact value can hide it.
const TOKEN = "sekret-value-0123456789";
const ALLOWED = ["Read", "Bash(true)", "Bash(git merge --no-edit origin/*)", "Bash(git rm:*)", "Bash(gh run view:*)"];

let repo: RepoFixture;
let config: string;
let bin: string;
let env: NodeJS.ProcessEnv;
let out: string;
let err: string;

const exclude = (): string => join(repo.workdir, ".git", "info", "exclude");

beforeEach(() => {
  repo = makeRepoFixture();
  config = join(repo.root, "config");
  bin = join(repo.root, "bin");
  mkdirSync(config);
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(bin, "claude"), 0o755);
  writeFileSync(exclude(), ".krispy/\n");
  writeFileSync(join(repo.root, "token"), `${TOKEN}\n`);
  env = {
    PATH: [bin, process.env.PATH ?? ""].join(delimiter),
    HOME: repo.root,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    KRISPY_CONFIG_DIR: config,
    KRISPY_LAUNCHER_CONFIG: join(repo.root, "launcher.yaml"),
    GH_TOKEN: "inherited",
  };
  out = "";
  err = "";
});
afterEach(() => repo.cleanup());

function settings(over: Record<string, unknown> = {}): void {
  writeFileSync(
    join(config, "widgets.yaml"),
    stringify({
      id: "widgets",
      repo: "acme/widgets",
      auth: "byo-token",
      workdir: repo.workdir,
      commandUserIds: [1001],
      allowedTools: ALLOWED,
      setup: ["true"],
      checks: ["true"],
      ...over,
    }),
  );
}

const tokens: TokenProvider = { getToken: async () => TOKEN };

async function doctor(over: Partial<DoctorDeps> = {}, argv: string[] = ["widgets"]): Promise<number> {
  out = "";
  return runDoctor(argv, {
    env,
    tokens,
    checkOrigin: () => true,
    graceMs: 300,
    timeoutMs: 20_000,
    io: { stdout: (text) => void (out += text), stderr: (text) => void (err += text) },
    ...over,
  });
}

const lines = (): string[] => out.split("\n").filter((line) => line !== "" && !line.startsWith("    "));
const line = (text: string): string => lines().find((entry) => entry.includes(text)) ?? `no line with ${text}`;

describe("pnpm check-project (#117)", () => {
  it("is the package script", () => {
    const scripts = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> }).scripts;
    expect(scripts["check-project"]).toBe("tsc -p tsconfig.build.json && node dist/doctor.js");
  });

  it("prints one line per check and exits 0 when all pass", async () => {
    settings();
    expect(await doctor()).toBe(0);
    expect(lines()).toHaveLength(13);
    for (const entry of lines()) expect(entry).toMatch(/^✅ /);
    expect(existsSync(checkWorktreePath(repo.workdir))).toBe(false);
  });

  it("exits 1 when a check fails, and still runs the next one", async () => {
    settings({ checks: ["false", "true"], allowedTools: [...ALLOWED, "Bash(false)"] });
    expect(await doctor()).toBe(1);
    expect(line("check `false` runs")).toBe("❌ check `false` runs: failed (exit 1)");
    expect(line("check `true` runs")).toMatch(/^✅/);
    expect(lines()).toHaveLength(15);
    expect(existsSync(checkWorktreePath(repo.workdir))).toBe(false);
  });

  it("names the rule to add for a check no rule allows", async () => {
    settings({ checks: ["echo hi"] });
    expect(await doctor()).toBe(1);
    expect(line("rule for `echo hi`")).toContain('add "Bash(echo hi)" to allowedTools');
  });

  it("names the rule for git rm", async () => {
    settings({ allowedTools: ALLOWED.filter((rule) => !rule.includes("git rm")) });
    expect(await doctor()).toBe(1);
    expect(line("rule for `git rm`")).toContain('add "Bash(git rm:*)"');
  });

  it("reports a failing setup command with its position and skips what needs it", async () => {
    settings({ setup: ["true", "exit 3", "true"] });
    expect(await doctor()).toBe(1);
    expect(line("setup")).toBe("❌ setup: command 2 of 3 failed (exit 3): exit 3");
    expect(line("check `true` runs")).toBe("⏭️ check `true` runs: skipped, setup didn't finish");
    expect(line("rule for `true`")).toMatch(/^✅/);
    expect(existsSync(checkWorktreePath(repo.workdir))).toBe(false);
  });

  it("reports a missing sync merge rule", async () => {
    settings({ allowedTools: ALLOWED.filter((rule) => !rule.includes("merge")) });
    expect(await doctor()).toBe(1);
    expect(line("sync merge rule")).toContain('add "Bash(git merge --no-edit origin/*)"');
  });

  it("reports a missing check log rule", async () => {
    settings({ allowedTools: ALLOWED.filter((rule) => !rule.includes("gh run view")) });
    expect(await doctor()).toBe(1);
    expect(line("check log rule")).toBe('❌ check log rule: add "Bash(gh run view:*)" to allowedTools');
  });

  it("reports an unignored .krispy/ and leaves the exclude file alone", async () => {
    settings();
    writeFileSync(exclude(), "");
    expect(await doctor()).toBe(1);
    expect(line(".krispy/ is ignored")).toMatch(/^❌/);
    expect(readFileSync(exclude(), "utf8")).toBe("");
  });

  it.each([
    ["a passing", ""],
    ["a failing", "; exit 1"],
  ])("never prints the token from %s command", async (_name, end) => {
    const print = `cat ${join(repo.root, "token")}; cat ${join(repo.root, "token")} >&2${end}`;
    settings({ setup: [print], checks: [print] });
    await doctor();
    expect(out + err).not.toContain(TOKEN);
    if (end !== "") expect(out).toContain("[redacted]");
  });

  it("never prints the token from a failing check", async () => {
    settings({ checks: [`cat ${join(repo.root, "token")}; exit 1`] });
    await doctor();
    expect(out).toContain("stdout: [redacted]");
    expect(out).not.toContain(TOKEN);
  });

  it("keeps the token variables and SLOT out of a check", async () => {
    settings({ setup: ['test "$SLOT" = 1'], checks: ['test -z "$SLOT$GH_TOKEN"'] });
    await doctor();
    expect(line("setup")).toMatch(/^✅/);
    expect(line("check `test -z")).toMatch(/^✅/);
  });

  it("skips the rest when the settings don't load", async () => {
    writeFileSync(join(config, "widgets.yaml"), "id: widgets\n");
    expect(await doctor()).toBe(1);
    expect(line("settings")).toMatch(/^❌/);
    expect(line("setup")).toBe("⏭️ setup: skipped, the settings didn't load");
    expect(line("check log rule")).toBe("⏭️ check log rule: skipped, the settings didn't load");
  });

  it("reports an unknown id", async () => {
    settings();
    expect(await doctor({}, ["gadgets"])).toBe(1);
    expect(line("settings")).toContain('no project has the id "gadgets"');
  });

  it("reports settings the launcher would refuse", async () => {
    settings({ auth: "app", reviewerBotUserId: 2002 });
    expect(await doctor()).toBe(1);
    expect(out).toContain("byo-token");
  });

  it("reports a wrong origin and skips what needs the clone", async () => {
    settings();
    expect(await doctor({ checkOrigin: () => false })).toBe(1);
    expect(line("clone")).toMatch(/^❌/);
    expect(line("worktree")).toMatch(/^⏭️/);
    expect(line("check `true` runs")).toMatch(/^⏭️/);
  });

  it("reports a token it can't read", async () => {
    settings();
    const locked: TokenProvider = { getToken: () => Promise.reject(new TokenUnavailableError()) };
    expect(await doctor({ tokens: locked })).toBe(1);
    expect(line("token")).toMatch(/^❌/);
    expect(line("check `true` runs")).toMatch(/^✅/);
  });

  it("reports a missing claude", async () => {
    settings();
    rmSync(join(bin, "claude"));
    // Only system folders, so a claude installed for this user isn't found.
    expect(await doctor({ env: { ...env, PATH: [bin, "/usr/bin", "/bin"].join(delimiter) } })).toBe(1);
    expect(line("claude on PATH")).toMatch(/^❌/);
  });

  it("fails an empty checks list", async () => {
    settings({ checks: [] });
    expect(await doctor()).toBe(1);
    expect(line("checks:")).toMatch(/^❌/);
  });

  it("stops a check that runs out of time", async () => {
    settings({ checks: ["sleep 30"] });
    expect(await doctor({ timeoutMs: 1500 })).toBe(1);
    expect(line("check `sleep 30` runs")).toContain("ran out of time");
    expect(existsSync(checkWorktreePath(repo.workdir))).toBe(false);
  });

  it("stops on an abort and still removes the worktree", async () => {
    settings({ setup: ["sleep 30"] });
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 500);
    expect(await doctor({ signal: stop.signal })).toBe(1);
    expect(line("setup")).toContain("was stopped");
    expect(existsSync(checkWorktreePath(repo.workdir))).toBe(false);
  });

  it.each([[[]], [["--all"]], [["a", "b"]]])("exits 2 on bad arguments %j", async (argv) => {
    expect(await doctor({}, argv)).toBe(2);
    expect(err).toContain(USAGE);
  });

  it("takes this repo's own tools off the PATH", () => {
    const cleaned = cleanEnv(
      { PATH: ["/own/node_modules/.bin", "/x/node-gyp-bin", "/usr/bin", "/other/node_modules/.bin"].join(delimiter), npm_lifecycle_event: "x", LANG: "C" },
      "/own",
    );
    expect(cleaned).toEqual({ PATH: ["/usr/bin", "/other/node_modules/.bin"].join(delimiter), LANG: "C" });
  });
});
