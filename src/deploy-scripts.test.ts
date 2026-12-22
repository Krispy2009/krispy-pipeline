import { execFile, execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { git } from "./testing/repo-fixture.js";

/**
 * The real install and update scripts (#129), run with `bash` against a bare fixture repo and a temporary `HOME`. `pnpm`
 * and `systemctl` are fakes first on `PATH`, so nothing here touches the network, the real `~/.claude` or systemd.
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));

const FAKE_PNPM = `#!/usr/bin/env bash
echo "$*" >>"$FAKE_PNPM_LOG"
if [ "$1" = build ]; then
  [ ! -e fail-build ] || exit 1
  mkdir -p dist
  echo "// $(git rev-parse HEAD)" >dist/main.js
  [ -z "\${FAKE_CLAIM_AT_BUILD:-}" ] || cp "$FAKE_CLAIM_AT_BUILD" "$HOME/.local/state/krispy-pipeline/active.json"
fi
`;

const FAKE_SYSTEMCTL = `#!/usr/bin/env bash
echo "$*" >>"$FAKE_SYSTEMCTL_LOG"
if [ "$2" = is-active ]; then
  state="$(cat "$FAKE_STATE")"
  echo "$state"
  [ "$state" = active ]
fi
`;

interface Fixture {
  root: string;
  home: string;
  seed: string;
  /** The clone a person works in, where the scripts are run from. */
  work: string;
  app: string;
  env: Record<string, string>;
  first: string;
}

let f: Fixture;

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** Commits what `change` does in the seed and pushes it to `main`. */
function publish(change: (seed: string) => void): string {
  change(f.seed);
  git(f.seed, "add", "-A");
  git(f.seed, "commit", "-m", "change");
  git(f.seed, "push", "origin", "main");
  return git(f.seed, "rev-parse", "HEAD");
}

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "krispy-deploy-"));
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  const work = join(root, "work");
  const home = join(root, "home");
  const bin = join(root, "bin");
  for (const path of [origin, seed, home, bin]) mkdirSync(path);
  git(origin, "init", "--bare", "-b", "main");
  git(seed, "init", "-b", "main");
  git(seed, "remote", "add", "origin", origin);
  cpSync(join(ROOT, "scripts"), join(seed, "scripts"), { recursive: true });
  cpSync(join(ROOT, "deploy"), join(seed, "deploy"), { recursive: true });
  write(join(seed, ".gitignore"), "dist/\nnode_modules/\n");
  write(join(seed, "claude", "commands", "pickup.md"), "pickup\n");
  write(join(seed, "claude", "agents", "pr-reviewer.md"), "reviewer\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-m", "first");
  git(seed, "push", "origin", "main");
  git(root, "clone", origin, work);
  for (const [name, text] of [["pnpm", FAKE_PNPM], ["systemctl", FAKE_SYSTEMCTL]] as const) {
    write(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  write(join(root, "state"), "inactive\n");
  f = {
    root,
    home,
    seed,
    work,
    app: join(home, ".local", "share", "krispy-pipeline", "app"),
    first: git(seed, "rev-parse", "HEAD"),
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: home,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      FAKE_PNPM_LOG: join(root, "pnpm.log"),
      FAKE_SYSTEMCTL_LOG: join(root, "systemctl.log"),
      FAKE_STATE: join(root, "state"),
    },
  };
});
afterEach(() => rmSync(f.root, { recursive: true, force: true }));

interface Result {
  code: number;
  output: string;
}

async function run(script: string, args: string[] = [], env: Record<string, string> = {}): Promise<Result> {
  try {
    const { stdout, stderr } = await promisify(execFile)("bash", [join(f.work, "scripts", script), ...args], {
      env: { ...f.env, ...env },
    });
    return { code: 0, output: stdout + stderr };
  } catch (error) {
    const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string };
    return { code, output: stdout + stderr };
  }
}

async function ok(script: string, args: string[] = [], env: Record<string, string> = {}): Promise<string> {
  const result = await run(script, args, env);
  expect(result.code, result.output).toBe(0);
  return result.output;
}

const head = (): string => git(f.app, "rev-parse", "HEAD");
const built = (): string => readFileSync(join(f.app, "dist", "main.js"), "utf8").trim();
const link = (kind: string, name: string): string => readlinkSync(join(f.home, ".claude", kind, name));
const lines = (path: string): string[] => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : []);
const restarts = (): number => lines(join(f.root, "systemctl.log")).filter((line) => line === "--user restart krispy-launcher").length;
const unitPath = (): string => join(f.home, ".config", "systemd", "user", "krispy-launcher.service");
const activeFile = (): string => join(f.home, ".local", "state", "krispy-pipeline", "active.json");
const CLAIMS = JSON.stringify({ version: 1, claims: [{ runId: "one" }] });
const running = (): void => write(join(f.root, "state"), "active\n");

/** An install, then a new commit on `main` for the update to move to. */
async function installed(): Promise<string> {
  await ok("install.sh");
  return publish((seed) => write(join(seed, "claude", "commands", "build.md"), "build\n"));
}

describe("install.sh", { timeout: 60_000 }, () => {
  it("install makes the copy at the ref, builds it and links into it", async () => {
    git(f.seed, "tag", "v1");
    git(f.seed, "push", "origin", "v1");
    publish((seed) => write(join(seed, "later.txt"), "later\n"));
    await ok("install.sh", ["v1"]);
    expect(head()).toBe(f.first);
    expect(built()).toBe(`// ${f.first}`);
    expect(lines(join(f.root, "pnpm.log"))).toEqual(["install --frozen-lockfile", "build"]);
    expect(link("commands", "pickup.md")).toBe(join(f.app, "claude", "commands", "pickup.md"));
    expect(link("agents", "pr-reviewer.md")).toBe(join(f.app, "claude", "agents", "pr-reviewer.md"));
    // It never starts or restarts the service.
    expect(restarts()).toBe(0);
  });

  it("the unit it writes runs the copy", async () => {
    await ok("install.sh");
    const unit = readFileSync(unitPath(), "utf8").split("\n");
    const node = execFileSync("bash", ["-c", "command -v node"], { env: f.env, encoding: "utf8" }).trim();
    expect(unit).toContain(`WorkingDirectory=${f.app}`);
    expect(unit).toContain(`ExecStart=${node} ${f.app}/dist/main.js`);
    const path = unit.find((line) => line.startsWith("Environment=PATH="))?.slice("Environment=PATH=".length).split(":");
    expect(path).toContain(dirname(node));
    expect(path).toContain(join(f.root, "bin"));
    expect(lines(join(f.root, "systemctl.log"))).toContain("--user daemon-reload");
  });

  it("saves a unit that was different before replacing it", async () => {
    write(unitPath(), "mine\n");
    const output = await ok("install.sh");
    expect(readFileSync(`${unitPath()}.bak`, "utf8")).toBe("mine\n");
    expect(output).toContain("krispy-launcher.service.bak");
  });

  it("can be run again, and moves the copy to the new main", async () => {
    const next = await installed();
    await ok("install.sh");
    expect(head()).toBe(next);
    expect(existsSync(`${unitPath()}.bak`)).toBe(false);
  });

  it("refuses a HOME that systemd would read differently", async () => {
    const home = join(f.root, "a home");
    mkdirSync(home);
    const result = await run("install.sh", [], { HOME: home });
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("systemd unit");
    expect(existsSync(join(home, ".local"))).toBe(false);
  });

  it("refuses a folder at the copy's place that isn't a clone", async () => {
    write(join(f.app, "keep.txt"), "mine\n");
    const result = await run("install.sh");
    expect(result.code).not.toBe(0);
    expect(readFileSync(join(f.app, "keep.txt"), "utf8")).toBe("mine\n");
  });
});

describe("update.sh", { timeout: 60_000 }, () => {
  it("update moves, rebuilds and relinks", async () => {
    const next = await installed();
    running();
    await ok("update.sh");
    expect(head()).toBe(next);
    expect(built()).toBe(`// ${next}`);
    expect(link("commands", "build.md")).toBe(join(f.app, "claude", "commands", "build.md"));
    expect(restarts()).toBe(1);
  });

  it("takes `main` as the remote's main, and drops the link to a command that is gone", async () => {
    await installed();
    await ok("update.sh", ["main"]);
    const gone = publish((seed) => rmSync(join(seed, "claude", "commands", "build.md")));
    await ok("update.sh", ["main"]);
    expect(head()).toBe(gone);
    expect(() => lstatSync(join(f.home, ".claude", "commands", "build.md"))).toThrow();
    expect(link("commands", "pickup.md")).toBe(join(f.app, "claude", "commands", "pickup.md"));
  });

  it("goes back to an older commit", async () => {
    await installed();
    await ok("update.sh");
    await ok("update.sh", [f.first]);
    expect(head()).toBe(f.first);
  });

  it("update refuses a copy with local changes", async () => {
    await installed();
    running();
    write(join(f.app, "claude", "commands", "pickup.md"), "edited by hand\n");
    const result = await run("update.sh");
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("local changes");
    expect(head()).toBe(f.first);
    expect(readFileSync(join(f.app, "claude", "commands", "pickup.md"), "utf8")).toBe("edited by hand\n");
    expect(restarts()).toBe(0);
  });

  it("changes nothing for a ref that doesn't exist", async () => {
    await installed();
    const result = await run("update.sh", ["no-such-ref"]);
    expect(result.code).not.toBe(0);
    expect(head()).toBe(f.first);
  });

  it("puts the old commit back when the build fails, and doesn't restart", async () => {
    await ok("install.sh");
    publish((seed) => write(join(seed, "fail-build"), "\n"));
    running();
    const result = await run("update.sh");
    expect(result.code).not.toBe(0);
    expect(head()).toBe(f.first);
    expect(built()).toBe(`// ${f.first}`);
    expect(restarts()).toBe(0);
  });

  it("a claim holds the restart back", async () => {
    await installed();
    running();
    write(activeFile(), CLAIMS);
    const result = await run("update.sh", ["--wait", "0"]);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("nothing was changed");
    expect(head()).toBe(f.first);
    expect(restarts()).toBe(0);
  });

  it("`--now` restarts anyway", async () => {
    const next = await installed();
    running();
    write(activeFile(), CLAIMS);
    await ok("update.sh", ["--now"]);
    expect(head()).toBe(next);
    expect(restarts()).toBe(1);
  });

  it("restarts once the claim goes away", async () => {
    await installed();
    running();
    write(activeFile(), CLAIMS);
    const child = spawn("bash", [join(f.work, "scripts", "update.sh"), "--wait", "1"], { env: f.env });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const exit = new Promise((resolve) => child.on("close", resolve));
    await vi.waitFor(() => expect(output).toContain("Waiting for the launcher"), { timeout: 30_000 });
    expect(restarts()).toBe(0);
    write(activeFile(), JSON.stringify({ version: 1, claims: [] }));
    expect(await exit).toBe(0);
    expect(restarts()).toBe(1);
  });

  it("doesn't restart for a step that started during the build", async () => {
    const next = await installed();
    running();
    write(join(f.root, "claims.json"), CLAIMS);
    mkdirSync(dirname(activeFile()), { recursive: true });
    const result = await run("update.sh", ["--wait", "0"], { FAKE_CLAIM_AT_BUILD: join(f.root, "claims.json") });
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("NOT restarted");
    expect(head()).toBe(next);
    expect(restarts()).toBe(0);
  });

  it.each(["not json", '{"version":2,"claims":[]}'])("doesn't restart when active.json is %j", async (text) => {
    await installed();
    running();
    write(activeFile(), text);
    const result = await run("update.sh", ["--wait", "0"]);
    expect(result.code).not.toBe(0);
    expect(head()).toBe(f.first);
    expect(restarts()).toBe(0);
  });

  it("doesn't start a stopped service, or wait for the claims it left", async () => {
    const next = await installed();
    write(activeFile(), CLAIMS);
    const output = await ok("update.sh", ["--wait", "0"]);
    expect(head()).toBe(next);
    expect(output).toContain("wasn't started");
    expect(restarts()).toBe(0);
  });

  // systemd answers "activating" while it waits to restart a crashed service.
  it.each(["activating", "reloading"])("restarts a service that is %s", async (state) => {
    const next = await installed();
    write(join(f.root, "state"), `${state}\n`);
    await ok("update.sh");
    expect(head()).toBe(next);
    expect(restarts()).toBe(1);
  });

  it("changes nothing when systemd can't be asked", async () => {
    await installed();
    write(join(f.root, "state"), "");
    const result = await run("update.sh");
    expect(result.code).not.toBe(0);
    expect(head()).toBe(f.first);
  });

  it("needs a copy to update", async () => {
    const result = await run("update.sh");
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("install.sh");
  });
});

describe("install-commands.sh", { timeout: 60_000 }, () => {
  const fromWork = (): string => join(f.work, "claude", "commands", "pickup.md");

  it("links to the working clone when there is no launcher copy", async () => {
    const output = await ok("install-commands.sh");
    expect(link("commands", "pickup.md")).toBe(fromWork());
    expect(output).toContain("there is no launcher copy");
  });

  it("links to the launcher's copy when there is one", async () => {
    await ok("install.sh");
    await ok("install-commands.sh", ["--dev"]);
    const output = await ok("install-commands.sh");
    expect(link("commands", "pickup.md")).toBe(join(f.app, "claude", "commands", "pickup.md"));
    expect(output).toContain("the launcher's copy");
  });

  it("--dev links to the working clone even with a copy", async () => {
    await ok("install.sh");
    const output = await ok("install-commands.sh", ["--dev"]);
    expect(link("commands", "pickup.md")).toBe(fromWork());
    expect(link("agents", "pr-reviewer.md")).toBe(join(f.work, "claude", "agents", "pr-reviewer.md"));
    expect(output).toContain("--dev");
  });

  it("refuses an unknown argument", async () => {
    expect((await run("install-commands.sh", ["--devv"])).code).not.toBe(0);
  });
});

describe("the scripts in git", () => {
  it.each(["scripts/install.sh", "scripts/update.sh", "scripts/install-commands.sh"])("%s is executable", (path) => {
    expect(git(ROOT, "ls-files", "-s", path)).toMatch(/^100755 /);
  });
});
