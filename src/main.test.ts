import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LauncherEvent } from "./events.js";
import { createLedger } from "./ledger.js";
import { createLogger } from "./log.js";
import { buildConcrete, main, SHUTDOWN_MS, warnAboutChecksRule, warnAboutSyncRule, type BuildContext, type MainDeps, type Parts } from "./main.js";
import type { RunRecord } from "./state.js";
import { FakeNotifier, FakeRunner, FakeSource, FakeTracker, gate, MemoryLedger } from "./testing/launcher-fakes.js";

const PROJECT_YAML = `id: widgets
repo: acme/widgets
auth: byo-token
commandUserIds: [1001]
workdir: /tmp/widgets
`;
const AT = "2026-12-04T10:00:00Z";
const labelled: LauncherEvent = {
  type: "labelled",
  repo: "acme/widgets",
  id: `labelled:7:agent:build:${AT}`,
  issue: 7,
  label: "agent:build",
  actorId: 1001,
  labelledAt: AT,
};

let dir: string;
let env: NodeJS.ProcessEnv;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "krispy-main-"));
  await mkdir(join(dir, "projects"));
  await writeFile(join(dir, "projects", "widgets.yaml"), PROJECT_YAML);
  env = {
    KRISPY_CONFIG_DIR: join(dir, "projects"),
    KRISPY_LAUNCHER_CONFIG: join(dir, "launcher.yaml"),
    XDG_STATE_HOME: join(dir, "state"),
  };
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

interface Harness {
  deps: MainDeps;
  parts: { trace: string[]; tracker: FakeTracker; runner: FakeRunner; source: FakeSource };
  signals: Map<string, () => void>;
  exits: number[];
  logs: string[];
  contexts: BuildContext[];
}

function harness(over: Partial<MainDeps> = {}): Harness {
  const trace: string[] = [];
  const tracker = new FakeTracker(trace);
  const runner = new FakeRunner(trace);
  const source = new FakeSource();
  const signals = new Map<string, () => void>();
  const exits: number[] = [];
  const logs: string[] = [];
  const contexts: BuildContext[] = [];
  tracker.states.set(7, { issue: 7, open: true, bodyHash: "0123456789ab", labels: ["agent:build"], comments: [] });
  const build = (context: BuildContext): Parts => {
    contexts.push(context);
    return { tracker, runner, sources: [source] };
  };
  const deps: MainDeps = {
    env,
    build,
    log: createLogger({ write: (line) => void logs.push(line) }),
    onSignal: (signal, handler) => void signals.set(signal, handler),
    exit: (code) => void exits.push(code),
    ...over,
  };
  return { deps, parts: { trace, tracker, runner, source }, signals, exits, logs, contexts };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe("main", () => {
  it("starts every configured source and stops on SIGTERM", async () => {
    const h = harness();
    await main(h.deps);
    expect(h.parts.source.deliver).toBeDefined();
    expect(h.contexts[0]?.projects.map((p) => p.id)).toEqual(["widgets"]);
    expect(h.contexts[0]?.config).toEqual({ sources: ["polling"], runner: "local", sweepMinutes: 5, readSlots: 2 });
    expect([...h.signals.keys()].sort()).toEqual(["SIGINT", "SIGTERM"]);
    h.signals.get("SIGTERM")?.();
    await vi.waitFor(() => expect(h.exits).toEqual([0]));
    expect(h.parts.source.stopped).toBe(true);
  });

  it("the started line carries the commit it was built from (#129)", async () => {
    const commit = "b".repeat(40);
    const h = harness({ version: { commit, dirty: false } });
    const launcher = await main(h.deps);
    const started = h.logs.find((line) => line.includes("launcher started"));
    expect(started).toContain(`"commit":"${commit}"`);
    expect(started).not.toContain("dirty");
    await launcher.stop();
  });

  it("the started line marks a build with uncommitted changes, and says unknown without a version file (#129)", async () => {
    const dirty = harness({ version: { commit: "c".repeat(40), dirty: true } });
    await (await main(dirty.deps)).stop();
    expect(dirty.logs.find((line) => line.includes("launcher started"))).toContain('"dirty":true');
    // Tests run from `src/`, where no build has written a `version.json`.
    const unbuilt = harness();
    await (await main(unbuilt.deps)).stop();
    expect(unbuilt.logs.find((line) => line.includes("launcher started"))).toContain('"commit":"unknown"');
  });

  it("SIGTERM stops sources, records the cancelled run, exits 0", async () => {
    const ledgerFile = join(dir, "state", "krispy-pipeline", "runs.json");
    const h = harness();
    const started = gate();
    h.parts.runner.replies.set("pickup", (_request, signal) => {
      started.open();
      return new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve({ outcome: "cancelled", marker: null, sessionId: null, commentIds: [], durationMs: 1 })),
      );
    });
    await main(h.deps);
    await h.parts.source.emit(labelled);
    await started.promise;
    h.signals.get("SIGTERM")?.();
    await vi.waitFor(() => expect(h.exits).toEqual([0]));
    const saved = JSON.parse(await readFile(ledgerFile, "utf8")) as { runs: RunRecord[] };
    expect(saved.runs).toEqual([expect.objectContaining({ command: "pickup", outcome: "cancelled", issue: 7 })]);
    expect((await readdir(join(dir, "state", "krispy-pipeline"))).sort()).toEqual(["active.json", "runs.json"]);
    // A clean stop keeps the step: it is waiting in the active store, as a new claim, and runs again at the next start (#64).
    const claims = JSON.parse(await readFile(join(dir, "state", "krispy-pipeline", "active.json"), "utf8")) as { claims: unknown[] };
    expect(claims.claims).toEqual([expect.objectContaining({ command: "pickup", issue: 7, state: "queued", attempt: 1 })]);
    expect(saved.runs[0]?.runId).toBeDefined();
    expect(claims.claims).not.toEqual([expect.objectContaining({ runId: saved.runs[0]?.runId })]);
  });

  it("handles SIGTERM while the first poll is still running, cancelling the run in flight", async () => {
    const ledgerFile = join(dir, "state", "krispy-pipeline", "runs.json");
    const h = harness();
    const pollDone = gate();
    // A source like PollingSource: `start()` doesn't resolve until its first poll is done, and `stop()` waits for it.
    const slow = new FakeSource();
    slow.start = async (onEvent) => {
      slow.deliver = onEvent;
      await pollDone.promise;
    };
    slow.stop = async () => {
      slow.stopped = true;
      pollDone.open();
    };
    const started = gate();
    h.parts.runner.replies.set("pickup", (_request, signal) => {
      started.open();
      return new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve({ outcome: "cancelled", marker: null, sessionId: null, commentIds: [], durationMs: 1 })),
      );
    });
    const build = (context: BuildContext): Parts => ({ ...h.deps.build?.(context), sources: [slow] }) as Parts;
    const starting = main({ ...h.deps, build });
    await vi.waitFor(() => expect(h.signals.size).toBe(2));
    expect(h.logs.some((line) => line.includes("launcher started"))).toBe(false);
    // The claims left behind are looked at first, so the source starts a moment later. Its first poll then hands over an
    // event, so a run is in flight before `start()` has returned.
    await vi.waitFor(() => expect(slow.deliver).toBeDefined());
    await slow.emit(labelled);
    await started.promise;
    h.signals.get("SIGTERM")?.();
    await vi.waitFor(() => expect(h.exits).toEqual([0]));
    await starting;
    const saved = JSON.parse(await readFile(ledgerFile, "utf8")) as { runs: RunRecord[] };
    expect(saved.runs).toEqual([expect.objectContaining({ command: "pickup", outcome: "cancelled" })]);
    expect(slow.stopped).toBe(true);
    expect(h.logs.some((line) => line.includes("launcher started"))).toBe(false);
  });

  it("a second signal doesn't start a second shutdown", async () => {
    const h = harness();
    await main(h.deps);
    h.signals.get("SIGTERM")?.();
    h.signals.get("SIGINT")?.();
    await vi.waitFor(() => expect(h.exits).toEqual([0]));
    await flush();
    expect(h.exits).toEqual([0]);
  });

  it("exits 0 after 30 s if the ledger write hangs", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ledger = new MemoryLedger([]);
    ledger.append = () => new Promise(() => undefined);
    const h = harness({ ledger });
    const started = gate();
    h.parts.runner.replies.set("pickup", (_request, signal) => {
      started.open();
      return new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve({ outcome: "cancelled", marker: null, sessionId: null, commentIds: [], durationMs: 1 })),
      );
    });
    await main(h.deps);
    await h.parts.source.emit(labelled);
    await started.promise;
    h.signals.get("SIGTERM")?.();
    await flush();
    expect(h.exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(SHUTDOWN_MS - 1);
    expect(h.exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.exits).toEqual([0]);
    expect(h.logs.some((line) => line.includes("shutdown took too long"))).toBe(true);
  });

  it("refuses to start when the local runner meets an app project", async () => {
    await writeFile(join(dir, "projects", "widgets.yaml"), PROJECT_YAML.replace("auth: byo-token", "auth: app\nreviewerBotUserId: 2002"));
    const h = harness();
    await expect(main(h.deps)).rejects.toThrow(/runner local needs auth: byo-token/);
    expect(h.parts.source.deliver).toBeUndefined();
  });

  it("refuses to start with an unknown source", async () => {
    await writeFile(join(dir, "launcher.yaml"), "sources: [smoke-signals]\n");
    const h = harness();
    await expect(main(h.deps)).rejects.toThrow(/Invalid launcher config/);
    expect(h.contexts).toEqual([]);
  });

  it("refuses to start with no projects", async () => {
    await rm(join(dir, "projects", "widgets.yaml"));
    await expect(main(harness().deps)).rejects.toThrow(/no projects/);
  });

  it("an abandoned event reaches the log through the source's error callback", async () => {
    const h = harness();
    await main(h.deps);
    const { DeliveryAbandonedError } = await import("./events.js");
    h.contexts[0]?.onSourceError("acme/widgets", new DeliveryAbandonedError(labelled.id, 5, { cause: new Error("x") }));
    expect(h.logs.some((line) => line.startsWith("<3>error: LOST DOORBELL"))).toBe(true);
  });

  it("builds the concrete parts from the config without contacting anything", async () => {
    const parts = buildConcrete({
      projects: [(await import("./config.js")).projectSchema.parse({ id: "widgets", repo: "acme/widgets", auth: "byo-token", commandUserIds: [1001], workdir: "/tmp/widgets" })],
      config: { sources: ["polling"], runner: "local", sweepMinutes: 5, readSlots: 2 },
      env,
      log: createLogger({ write: () => undefined }),
      onSourceError: () => undefined,
      ledger: createLedger(join(dir, "state", "unused-runs.json")),
    });
    expect(parts.sources).toHaveLength(1);
    expect(parts.runner).toBeDefined();
    expect(parts.tracker).toBeDefined();
  });

  // `main.ts` is the only link between `readSlots` and the launcher (#174).
  it.each([
    [1, 1],
    [2, 2],
  ])("readSlots: %s reaches the launcher: %s plan(s) run at once", async (readSlots, running) => {
    await writeFile(join(dir, "launcher.yaml"), `readSlots: ${readSlots}\nsweepMinutes: 0\n`);
    const h = harness();
    h.parts.tracker.states.set(8, { issue: 8, open: true, bodyHash: "0123456789ab", labels: ["agent:build"], comments: [] });
    const wait = gate();
    h.parts.runner.replies.set("pickup", async () => {
      await wait.promise;
      return { outcome: "done", marker: null, sessionId: null, commentIds: [], durationMs: 1 };
    });
    const launcher = await main(h.deps);
    await h.parts.source.emit(labelled);
    await h.parts.source.emit({ ...labelled, issue: 8, id: `labelled:8:agent:build:${AT}` });
    await vi.waitFor(() => expect(h.parts.runner.running).toBe(running));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.parts.runner.running).toBe(running);
    wait.open();
    await launcher.stop();
  });

  // `main.ts` is the only link between `sweepMinutes` and the launcher's `sweepMs` (#82).
  it("sweepMinutes reaches the launcher in minutes: a round at start, the next one that many minutes after it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await writeFile(join(dir, "launcher.yaml"), "sweepMinutes: 2\n");
    const h = harness();
    const launcher = await main(h.deps);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.parts.tracker.listed).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(h.parts.tracker.listed).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.parts.tracker.listed).toHaveLength(2);
    await launcher.stop();
  });

  const concrete = async (notify?: string): Promise<Parts> =>
    buildConcrete({
      projects: [(await import("./config.js")).projectSchema.parse({ id: "widgets", repo: "acme/widgets", auth: "byo-token", commandUserIds: [1001], workdir: "/tmp/widgets" })],
      config: { sources: ["polling"], runner: "local", sweepMinutes: 5, readSlots: 2, ...(notify === undefined ? {} : { notify }) },
      env,
      log: createLogger({ write: () => undefined }),
      onSourceError: () => undefined,
      ledger: createLedger(join(dir, "state", "unused-runs.json")),
    });

  it("no notify setting builds no notifier, and a setting builds one (#115)", async () => {
    expect(await concrete()).not.toHaveProperty("notifier");
    expect((await concrete("true")).notifier).toBeDefined();
  });

  it.each([
    [true, ["merged"]],
    [false, []],
  ])("the notifier and notifyOnMerge: %s reach the launcher (#115)", async (notifyOnMerge, kinds) => {
    await writeFile(join(dir, "launcher.yaml"), `notify: "true"\nnotifyOnMerge: ${notifyOnMerge}\nsweepMinutes: 0\n`);
    const plan = "p7-202612041906";
    const sha = "a".repeat(40);
    const ledger = new MemoryLedger([]);
    ledger.runs.push(
      { repo: "acme/widgets", issue: 7, command: "pickup", outcome: "done", commentIds: [5001], planId: plan, bodyHash: "0123456789ab" },
      { repo: "acme/widgets", issue: 7, command: "build", outcome: "done", commentIds: [], planId: plan, triggerCommentId: 5002 },
      { repo: "acme/widgets", issue: 7, command: "review", outcome: "done", commentIds: [6001], headSha: sha },
    );
    const h = harness({ ledger });
    h.parts.tracker.states.set(7, {
      issue: 7,
      open: true,
      bodyHash: "0123456789ab",
      labels: ["agent:build"],
      comments: [
        { id: 5001, authorId: 1001, body: `<!-- krispy:plan id=${plan} -->` },
        { id: 5002, authorId: 1001, body: `/approve ${plan}` },
      ],
      pr: {
        number: 30,
        open: true,
        headSha: sha,
        headRef: "krispy/7-widgets",
        checks: "green",
        conflict: "none",
        unresolvedThreads: 0,
        reviews: [{ id: 6001, authorId: 1001, commitId: sha, body: `<!-- krispy:verdict=approve sha=${sha} -->` }],
      },
    });
    const notifier = new FakeNotifier();
    const build = (context: BuildContext): Parts => ({ ...h.deps.build?.(context), notifier }) as Parts;
    const launcher = await main({ ...h.deps, build });
    await h.parts.source.emit({
      type: "checks-completed",
      repo: "acme/widgets",
      id: `checks-completed:${sha}:1:${AT}`,
      sha,
      checkSuiteId: 1,
      appId: 15368,
      conclusion: "success",
      updatedAt: AT,
    });
    await vi.waitFor(() => expect(h.parts.tracker.merges).toHaveLength(1));
    await launcher.stop();
    expect(notifier.kinds()).toEqual(kinds);
  });

  it("sweepMinutes: 0 turns the sweep off", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await writeFile(join(dir, "launcher.yaml"), "sweepMinutes: 0\n");
    const h = harness();
    const launcher = await main(h.deps);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(h.parts.tracker.listed).toEqual([]);
    await launcher.stop();
  });

  it("uses the real ledger in the state dir by default", async () => {
    const h = harness();
    await main(h.deps);
    await h.parts.source.emit(labelled);
    await vi.waitFor(async () => expect(await createLedger(join(dir, "state", "krispy-pipeline", "runs.json")).load()).toHaveLength(1));
  });
});

// ---- Only main.ts knows the concrete implementations (ADR 0008) ----

const SRC = new URL(".", import.meta.url).pathname;
/** Modules that hold a concrete source, runner, tracker or client, as they appear in an import path. */
const CONCRETE = [/\/sources\/polling\.js$/, /\/runners\/local\.js$/, /\/runners\/notify\.js$/,/\/trackers\/github\.js$/, /\/github\/client\.js$/, /\/github\/token\.js$/];

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "testing" ? [] : sourceFiles(path);
    return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [path] : [];
  });
}

/** Import specifiers a file takes values from. `import type` and `{ type X }` bring no code, so they don't count. */
export function valueImports(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/^import\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["'];?/gm)) {
    const [, typeOnly, clause = "", specifier = ""] = match;
    if (typeOnly !== undefined) continue;
    const braces = /\{([^}]*)\}/.exec(clause)?.[1];
    const outside = clause.replace(/\{[^}]*\}/, "").replace(/,/g, "").trim();
    const names = (braces ?? "").split(",").map((name) => name.trim()).filter((name) => name !== "" && !name.startsWith("type "));
    if (outside !== "" || names.length > 0) found.push(specifier);
  }
  return found;
}

describe("the conflict-fix rule check at startup (#66)", () => {
  const project = async (id: string, allowedTools?: string[]) =>
    (await import("./config.js")).projectSchema.parse({
      id,
      repo: `acme/${id}`,
      auth: "byo-token",
      commandUserIds: [1001],
      workdir: `/tmp/${id}`,
      ...(allowedTools === undefined ? {} : { allowedTools }),
    });
  const logger = () => {
    const warn = vi.fn();
    return { warn, log: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Parameters<typeof warnAboutSyncRule>[2] };
  };
  const local = { runner: "local" } as Parameters<typeof warnAboutSyncRule>[1];

  it("warns once for a project without the merge rule, naming it and the line to add", async () => {
    const { warn, log } = logger();
    const ok = await project("ok", ["Bash(git merge --no-edit origin/*)"]);
    const missing = await project("missing", ["Bash(git status:*)"]);
    warnAboutSyncRule([ok, missing], local, log);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("missing");
    expect(warn.mock.calls[0]?.[0]).toContain("Bash(git merge --no-edit origin/*)");
  });

  it("accepts the broader merge rule too, and says nothing for another runner", async () => {
    const { warn, log } = logger();
    warnAboutSyncRule([await project("broad", ["Bash(git merge:*)"])], local, log);
    warnAboutSyncRule([await project("none", ["Bash(git status:*)"])], { runner: "fake" } as unknown as Parameters<typeof warnAboutSyncRule>[1], log);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("the failing-checks rule check at startup (#112)", () => {
  const project = async (id: string, allowedTools?: string[]) =>
    (await import("./config.js")).projectSchema.parse({
      id,
      repo: `acme/${id}`,
      auth: "byo-token",
      commandUserIds: [1001],
      workdir: `/tmp/${id}`,
      ...(allowedTools === undefined ? {} : { allowedTools }),
    });
  const logger = () => {
    const warn = vi.fn();
    return { warn, log: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Parameters<typeof warnAboutChecksRule>[2] };
  };
  const local = { runner: "local" } as Parameters<typeof warnAboutChecksRule>[1];

  it("warns once for a project without the rule, naming it and the line to add", async () => {
    const { warn, log } = logger();
    const ok = await project("ok", ["Bash(gh run view:*)"]);
    const missing = await project("missing", ["Bash(git status:*)"]);
    warnAboutChecksRule([ok, missing], local, log);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("missing");
    expect(warn.mock.calls[0]?.[0]).toContain("Bash(gh run view:*)");
    expect(warn.mock.calls[0]?.[1]).toEqual({ project: "missing" });
  });

  it("accepts the broader rule too, and says nothing for another runner", async () => {
    const { warn, log } = logger();
    warnAboutChecksRule([await project("broad", ["Bash(gh run:*)"])], local, log);
    warnAboutChecksRule([await project("none", ["Bash(git status:*)"])], { runner: "fake" } as unknown as Parameters<typeof warnAboutChecksRule>[1], log);
    expect(warn).not.toHaveBeenCalled();
  });

  it("is a separate warning from the conflict-fix one, so each names its own line", async () => {
    const { warn, log } = logger();
    const bare = await project("bare", ["Bash(git status:*)"]);
    warnAboutSyncRule([bare], local, log);
    warnAboutChecksRule([bare], local, log);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]?.[0]).toContain("Bash(git merge --no-edit origin/*)");
    expect(warn.mock.calls[1]?.[0]).toContain("Bash(gh run view:*)");
  });
});

describe("concrete implementations", () => {
  it("valueImports tells value imports from type imports", () => {
    const text = [
      'import type { A } from "./a.js";',
      'import { type B, type C } from "./b.js";',
      'import { D, type E } from "./d.js";',
      'import F from "./f.js";',
      'import * as G from "./g.js";',
    ].join("\n");
    expect(valueImports(text)).toEqual(["./d.js", "./f.js", "./g.js"]);
  });

  it("no file but main.ts imports a concrete source, runner, tracker or client as a value", () => {
    const offenders = sourceFiles(SRC)
      .filter((file) => !file.endsWith("/src/main.ts"))
      .flatMap((file) =>
        valueImports(readFileSync(file, "utf8"))
          .filter((specifier) => CONCRETE.some((pattern) => pattern.test(specifier)))
          // A module may use its own siblings: the runner uses the token and the client's error types, and the preview's
          // concrete parts (#96) use the same token helpers. The core still imports only the preview's interface.
          .filter(() => !/\/(?:runners|sources|github|trackers|preview)\//.test(file.replace(SRC, "/")))
          .map((specifier) => `${file.replace(SRC, "")} imports ${specifier}`),
      );
    expect(offenders).toEqual([]);
  });
});
