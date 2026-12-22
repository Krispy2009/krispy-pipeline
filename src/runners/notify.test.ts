import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../log.js";
import type { Notification } from "../notify.js";
import { CommandNotifier, NOTIFY_LIMIT_MS } from "./notify.js";

let dir: string;
let logs: string[];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "krispy-notify-"));
  logs = [];
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const PLAN: Notification = { kind: "plan", repo: "acme/widgets", number: 7, url: "https://github.com/acme/widgets/issues/7" };

/** `$OUT` is a file in the test's folder. */
const run = (command: string, over: { env?: NodeJS.ProcessEnv; limitMs?: number; graceMs?: number } = {}): Promise<void> =>
  new CommandNotifier({
    command,
    env: { PATH: process.env.PATH, OUT: join(dir, "out"), ...over.env },
    log: createLogger({ write: (line) => void logs.push(line) }),
    ...(over.limitMs === undefined ? {} : { limitMs: over.limitMs }),
    ...(over.graceMs === undefined ? {} : { graceMs: over.graceMs }),
  }).notify(PLAN);

const out = (): Promise<string> => readFile(join(dir, "out"), "utf8");

describe("CommandNotifier (#115)", () => {
  it("passes the four variables, once", async () => {
    await run('printf "%s|%s|%s|%s\\n" "$KRISPY_KIND" "$KRISPY_REPO" "$KRISPY_NUMBER" "$KRISPY_URL" >> "$OUT"');
    expect(await out()).toBe(`plan|acme/widgets|7|${PLAN.url}\n`);
    expect(logs).toEqual([]);
  });

  it("no token variable reaches the command", async () => {
    const planted = { GH_TOKEN: "planted-1", GITHUB_TOKEN: "planted-2", GH_ENTERPRISE_TOKEN: "planted-3", EXPO_TOKEN: "planted-4", GH_HOST: "planted-5" };
    await run('env > "$OUT"', { env: planted });
    const seen = await out();
    expect(seen).toContain("KRISPY_KIND=plan");
    expect(seen).not.toContain("planted-");
  });

  it("gives the command a closed stdin", async () => {
    await run('cat > "$OUT"; echo done >> "$OUT"');
    expect(await out()).toBe("done\n");
    expect(logs).toEqual([]);
  });

  it("logs a nonzero exit, without the command or what it printed", async () => {
    await expect(run("echo planted-output; echo planted-error >&2; exit 3 # planted-command")).resolves.toBeUndefined();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^<4>warn: the notify command failed .*"exit":3/);
    expect(logs[0]).toContain('"repo":"acme/widgets"');
    expect(logs[0]).not.toContain("planted");
  });

  it("stops a hang at the limit and logs it, also when the command ignores SIGTERM", async () => {
    const started = Date.now();
    await run("trap '' TERM; sleep 30 # planted-command", { limitMs: 100, graceMs: 100 });
    expect(Date.now() - started).toBeLessThan(NOTIFY_LIMIT_MS);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("timed out");
    expect(logs[0]).not.toContain("planted");
  });

  it("logs a command that can't be run at all, without quoting it", async () => {
    await expect(run("planted-command \0")).resolves.toBeUndefined();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("couldn't be run");
    expect(logs[0]).not.toContain("planted");
  });

  it("gives a command ten seconds by default", () => {
    expect(NOTIFY_LIMIT_MS).toBe(10_000);
  });
});
