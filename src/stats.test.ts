import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createActiveStore } from "./active.js";
import { createLedger } from "./ledger.js";
import { computeStats, type Stats } from "./metrics.js";
import type { RunRecord } from "./state.js";
import { parseArgs, render, runStats, USAGE } from "./stats.js";
import { reachable } from "./testing/reachable.js";

const NOW = new Date("2026-12-07T12:00:00Z");
const DAY = 86_400_000;

let dir: string;
let env: NodeJS.ProcessEnv;
let ledgerFile: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "krispy-stats-"));
  env = { XDG_STATE_HOME: dir };
  ledgerFile = join(dir, "krispy-pipeline", "runs.json");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function run(command: string, issue: number, daysAgo: number, minutes: number, over: Partial<RunRecord> = {}): RunRecord {
  const start = NOW.getTime() - daysAgo * DAY;
  return {
    repo: "acme/widgets",
    issue,
    command: command as RunRecord["command"],
    outcome: "done",
    commentIds: [],
    startedAt: new Date(start).toISOString(),
    finishedAt: new Date(start + minutes * 60_000).toISOString(),
    ...over,
  };
}

const LEDGER: RunRecord[] = [
  run("pickup", 7, 3, 10, { costUsd: 0.5, numTurns: 9 }),
  run("build", 7, 3 - 0.1, 30, { costUsd: 2 }),
  run("review", 7, 2, 10, { costUsd: 0.4 }),
  run("fix", 7, 2 - 0.1, 10),
  run("review", 7, 1, 10, { costUsd: 0.3 }),
  run("merge", 7, 1 - 0.1, 1, { headSha: "a".repeat(40), mergeCommitSha: "e".repeat(40) }),
  run("pickup", 8, 2, 10, { outcome: "question", costUsd: 0.2 }),
  run("pickup", 8, 1.5, 10, { costUsd: 0.2 }),
  run("pickup", 1, 4, 10, { repo: "acme/gadgets", costUsd: 1 }),
  // Older than the default window.
  run("pickup", 99, 90, 10, { costUsd: 50 }),
];

async function writeLedger(runs: RunRecord[]): Promise<void> {
  const ledger = createLedger(ledgerFile);
  for (const record of runs) await ledger.append(record);
}

function capture(): { out: string[]; err: string[]; io: { stdout(t: string): void; stderr(t: string): void } } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t) } };
}

describe("parseArgs", () => {
  it("defaults to the last 30 days, as text", () => {
    expect(parseArgs([], NOW)).toEqual({ since: new Date(NOW.getTime() - 30 * DAY), json: false });
  });

  it.each([
    [["--since", "7d"], new Date(NOW.getTime() - 7 * DAY)],
    [["--since=7d"], new Date(NOW.getTime() - 7 * DAY)],
    [["--since", "2026-12-01"], new Date("2026-12-01")],
    [["--since", "2026-12-01T06:30:00Z"], new Date("2026-12-01T06:30:00Z")],
    [["--since", "2026-12-01T06:30:00+02:00"], new Date("2026-12-01T04:30:00Z")],
  ])("reads %j", (argv, since) => {
    expect(parseArgs(argv, NOW)).toEqual({ since, json: false });
  });

  it("reads --json in any position", () => {
    expect(parseArgs(["--json", "--since", "1d"], NOW)).toMatchObject({ json: true });
    expect(parseArgs(["--since", "1d", "--json"], NOW)).toMatchObject({ json: true });
  });

  it.each([
    [["--since"], "needs a value"],
    [["--since", "0d"], "can't read"],
    [["--since", "99999d"], "can't read"],
    [["--since", "7"], "can't read"],
    [["--since", "yesterday"], "can't read"],
    [["--since", "2026-12-01T06:30:00"], "can't read"],
    [["--since", "2026-13-45"], "can't read"],
    [["--since", "2027-01-01"], "can't read"],
    [["--since="], "can't read"],
    [["--verbose"], "unknown argument"],
    [["7d"], "unknown argument"],
  ])("refuses %j", (argv, message) => {
    const result = parseArgs(argv, NOW);
    expect(result).toHaveProperty("error");
    expect((result as { error: string }).error).toContain(message);
  });
});

describe("runStats", () => {
  it("text output has a row for every metric, per repo and overall", async () => {
    await writeLedger(LEDGER);
    const { out, err, io } = capture();
    expect(await runStats([], env, NOW, io)).toBe(0);
    expect(err).toEqual([]);
    const text = out.join("");
    for (const heading of ["== All repos ==", "== acme/gadgets ==", "== acme/widgets =="]) expect(text).toContain(heading);
    // Every block has every metric.
    const blocks = text.split("== ").slice(1);
    expect(blocks).toHaveLength(3);
    for (const block of blocks) {
      for (const label of [
        "tickets",
        "review rounds",
        "first-pass yield",
        "by build model",
        "first-review blockers",
        "runs by model",
        "loop tax",
        "human touch rate",
        "human touches by cause",
        "human wait",
        "failures",
        "cost",
        "merged tickets",
        "lead time (pickup)",
        "lead time (build)",
        "merged cost",
        "merged first-pass",
        "outcomes",
      ]) {
        expect(block, label).toContain(label);
      }
    }
    expect(text).toContain("merges the launcher made");
    expect(text).toContain("nearest-rank");
    expect(text).toContain("queued behind other tickets");
    expect(text).toContain("is taken off the build when it is known");
    // The run from 90 days ago is outside the default window, so its $50 isn't in the cost.
    expect(text).not.toContain("$50");
  });

  it("lists failed runs by the reason they gave, and says how many gave none (#74)", async () => {
    await writeLedger([
      run("fix", 7, 2, 1, { outcome: "failed", failureCode: "branch-in-the-way" }),
      run("fix", 7, 1.9, 1, { outcome: "failed", failureCode: "branch-in-the-way" }),
      run("build", 8, 1.8, 1, { outcome: "failed", failureCode: "usage-limit" }),
      run("pickup", 9, 1.7, 1, { outcome: "failed" }),
      run("pickup", 10, 1.6, 1, { outcome: "timeout" }),
      run("pickup", 11, 1.5, 1),
    ]);
    const text = capture();
    const json = capture();
    expect(await runStats([], env, NOW, text.io)).toBe(0);
    expect(await runStats(["--json"], env, NOW, json.io)).toBe(0);
    expect(text.out.join("")).toMatch(/failures\s+branch-in-the-way 2, usage-limit 1, no reason recorded 1\n/);
    const stats = JSON.parse(json.out.join("")) as Stats;
    expect(stats.overall.failures).toEqual({ byCode: { "branch-in-the-way": 2, "usage-limit": 1 }, unrecorded: 1 });
  });

  it("still counts a run that hit the usage limit under it, though it is recorded as cancelled (#109)", async () => {
    await writeLedger([run("build", 8, 1.8, 1, { outcome: "cancelled", failureCode: "usage-limit" }), run("pickup", 9, 1.7, 1)]);
    const text = capture();
    const json = capture();
    expect(await runStats([], env, NOW, text.io)).toBe(0);
    expect(await runStats(["--json"], env, NOW, json.io)).toBe(0);
    expect(text.out.join("")).toMatch(/failures\s+usage-limit 1\n/);
    const stats = JSON.parse(json.out.join("")) as Stats;
    expect(stats.overall.failures).toEqual({ byCode: { "usage-limit": 1 }, unrecorded: 0 });
  });

  it("says none when nothing failed", async () => {
    await writeLedger([run("pickup", 7, 2, 1)]);
    const { out, io } = capture();
    expect(await runStats([], env, NOW, io)).toBe(0);
    expect(out.join("")).toMatch(/failures\s+none\n/);
  });

  it("lists human touches by cause and the corrected cost, in text and --json (#123)", async () => {
    await writeLedger([
      run("pickup", 7, 3, 10, { outcome: "question" }),
      run("pickup", 7, 2.9, 10, { sessionId: "s1", costUsd: 1 }),
      run("build", 7, 2.8, 10, { sessionId: "s1", costUsd: 3 }),
      run("handback", 8, 2, 1, { handback: { kind: "failed-run" } }),
      run("handback", 9, 2, 1),
      run("merge", 10, 2, 1, { outcome: "failed" }),
    ]);
    const text = capture();
    const json = capture();
    expect(await runStats([], env, NOW, text.io)).toBe(0);
    expect(await runStats(["--json"], env, NOW, json.io)).toBe(0);
    const report = text.out.join("");
    expect(report).toMatch(/questions\s+pickup 1\n/);
    expect(report).toMatch(/hand-backs\s+failed-run 1, kind not recorded 1\n/);
    expect(report).toMatch(/refused merges\s+1\n/);
    expect(report).toContain("$3.00 over 2 runs");
    expect(report).toContain("1 build less an earlier run in the same session (raw $4.00)");
    const stats = JSON.parse(json.out.join("")) as Stats;
    expect(stats.overall.humanTouchCauses).toEqual({
      questions: { pickup: 1 },
      handbacks: { "failed-run": 1, "kind-not-recorded": 1 },
      refusedMerges: 1,
    });
    expect(stats.overall.cost).toMatchObject({ totalUsd: 3, rawTotalUsd: 4, correctedRuns: 1 });
  });

  it("splits by model, in text and --json (#137)", async () => {
    await writeLedger([run("build", 7, 3, 10, { model: "opus", costUsd: 2 }), run("review", 7, 2, 10, { model: "opus" })]);
    const text = capture();
    const json = capture();
    expect(await runStats([], env, NOW, text.io)).toBe(0);
    expect(await runStats(["--json"], env, NOW, json.io)).toBe(0);
    const report = text.out.join("");
    expect(report).toContain("opus: first-pass 100% (1 of 1 reviewed ticket), mean review rounds 1\n");
    expect(report).toMatch(/build\s+opus: 1 run, mean \$2\.00, total \$2\.00, 0 with unknown cost\n/);
    expect(report).toMatch(/review\s+opus: 1 run, mean n\/a, total n\/a, 1 with unknown cost\n/);
    const stats = JSON.parse(json.out.join("")) as Stats;
    expect(stats.overall.byModel.builds).toEqual({ opus: { reviewed: 1, clean: 1, rate: 1, meanRounds: 1 } });
    expect(stats.overall.byModel.runs.build).toEqual({ opus: { runs: 1, knownCostRuns: 1, totalUsd: 2, meanUsd: 2 } });
  });

  it("shows what first reviews block on, and how many recorded nothing, in text and --json (#190)", async () => {
    await writeLedger([
      run("review", 7, 3, 10, { blocking: { "missing-test": 1, bug: 3 } }),
      run("review", 7, 2, 10, { blocking: { docs: 9 } }),
      run("review", 8, 2, 10, { blocking: { "missing-test": 1, bug: 2 } }),
      run("review", 9, 2, 10),
      run("review", 1, 2, 10, { repo: "acme/gadgets" }),
    ]);
    const text = capture();
    const json = capture();
    expect(await runStats([], env, NOW, text.io)).toBe(0);
    expect(await runStats(["--json"], env, NOW, json.io)).toBe(0);
    const report = text.out.join("");
    expect(report).toMatch(/first-review blockers\s+bug 5, missing-test 2 over 4 first reviews; 2 with no kinds recorded\n/);
    expect(report).toMatch(/first-review blockers\s+none over 1 first review; 1 with no kinds recorded\n/);
    const stats = JSON.parse(json.out.join("")) as Stats;
    expect(stats.overall.firstReviewBlocking).toEqual({ reviews: 4, recorded: 2, notRecorded: 2, byKind: { bug: 5, "missing-test": 2 } });
    expect(stats.perRepo["acme/gadgets"]?.firstReviewBlocking).toEqual({ reviews: 1, recorded: 0, notRecorded: 1, byKind: {} });
  });

  it("--json has the same numbers as the text", async () => {
    await writeLedger(LEDGER);
    const text = capture();
    const json = capture();
    expect(await runStats([], env, NOW, text.io)).toBe(0);
    expect(await runStats(["--json"], env, NOW, json.io)).toBe(0);
    expect(json.out).toHaveLength(1);
    const stats = JSON.parse(json.out.join("")) as Stats;
    // The JSON is exactly what the metrics return for that ledger and window ...
    const window = { from: new Date(NOW.getTime() - 30 * DAY), to: NOW };
    expect(stats).toEqual(JSON.parse(JSON.stringify(computeStats(LEDGER, window))));
    // ... and the text is a rendering of that same object.
    expect(text.out.join("")).toBe(render(stats));
    expect(stats.overall.tickets).toBe(3);
    expect(Object.keys(stats.perRepo)).toEqual(["acme/gadgets", "acme/widgets"]);
    expect(stats.overall.reviewRounds.max).toBe(2);
    // 0.5 + 2 + 0.4 + 0.3 + 0.2 + 0.2 + 1: everything in the window that reported a cost.
    expect(stats.overall.cost.totalUsd).toBeCloseTo(4.6);
    // Ticket 7 is the one merge: 3 days to pickup, 2.9 to build, a merge at 0.9 days ago.
    const { merged } = stats.overall;
    expect(merged.tickets).toBe(1);
    expect(merged.leadTime.fromPickup).toMatchObject({ n: 1, missing: 0 });
    expect(merged.leadTime.fromPickup.p50Hours).toBeCloseTo(2.1 * 24);
    expect(merged.leadTime.fromBuild.p50Hours).toBeCloseTo(2 * 24);
    // 0.5 + 2 + 0.4 + 0.3 up to the merge; the fix reported no cost.
    expect(merged.cost.totalUsd).toBeCloseTo(3.2);
    expect(merged.cost.unknownCostRuns).toBe(1);
    // The fix came after the first review, so it didn't pass first time.
    expect(merged.firstPassYield).toEqual({ reviewed: 1, clean: 0, unreviewed: 0, rate: 0 });
    // The other repo merged nothing, and says so rather than leaving the rows out.
    expect(stats.perRepo["acme/gadgets"]?.merged.tickets).toBe(0);
    expect(text.out.join("")).toContain("p50 50.4h, p90 50.4h over 1 ticket");
  });

  it("--since narrows the window", async () => {
    await writeLedger(LEDGER);
    const { out, io } = capture();
    await runStats(["--json", "--since", "2d"], env, NOW, io);
    const stats = JSON.parse(out.join("")) as Stats;
    // Only the runs from the last two days: tickets 7 and 8.
    expect(stats.overall.tickets).toBe(2);
    expect(Object.keys(stats.perRepo)).toEqual(["acme/widgets"]);
    // Ticket 7 was picked up 3 days ago, before this window, and merged 0.9 days ago, inside it: it counts, timed from
    // that earlier pickup.
    expect(stats.overall.merged.tickets).toBe(1);
    expect(stats.overall.merged.leadTime.fromPickup.p50Hours).toBeCloseTo(2.1 * 24);
  });

  it("prints an empty report for a ledger that doesn't exist yet", async () => {
    const { out, err, io } = capture();
    expect(await runStats([], env, NOW, io)).toBe(0);
    expect(err).toEqual([]);
    expect(out.join("")).toContain("== All repos ==");
    expect(out.join("")).not.toContain("NaN");
  });

  it("says how many runs it left out for having no start time", async () => {
    const undated = run("pickup", 5, 1, 5);
    delete undated.startedAt;
    await mkdirLedger();
    await writeFile(ledgerFile, JSON.stringify({ version: 1, runs: [undated, run("pickup", 6, 1, 5)] }));
    const { out, io } = capture();
    await runStats([], env, NOW, io);
    expect(out.join("")).toContain("1 run with no start time left out");
  });

  it("a corrupt ledger exits 1 with its message on stderr and nothing on stdout", async () => {
    await mkdirLedger();
    await writeFile(ledgerFile, "{ not json");
    const { out, err, io } = capture();
    expect(await runStats([], env, NOW, io)).toBe(1);
    expect(out).toEqual([]);
    expect(err.join("")).toContain("not valid JSON");
  });

  it("bad arguments exit 2 with the usage on stderr and nothing on stdout", async () => {
    const { out, err, io } = capture();
    expect(await runStats(["--since", "soon"], env, NOW, io)).toBe(2);
    expect(out).toEqual([]);
    expect(err.join("")).toContain(USAGE);
  });

  it("never writes the ledger or anything beside it", async () => {
    await writeLedger(LEDGER);
    const before = await readFile(ledgerFile, "utf8");
    await runStats([], env, NOW, capture().io);
    await runStats(["--json"], env, NOW, capture().io);
    expect(await readFile(ledgerFile, "utf8")).toBe(before);
    expect(await readdir(join(dir, "krispy-pipeline"))).toEqual(["runs.json"]);
  });

  it("the claims a launcher holds change no number, and `active.json` is never read (#64)", async () => {
    await writeLedger(LEDGER);
    const before = capture();
    await runStats(["--json"], env, NOW, before.io);
    const active = join(dir, "krispy-pipeline", "active.json");
    // Real claims, for a step that is running and one that waits.
    const store = createActiveStore(active);
    const base = { repo: "acme/widgets", state: "queued" as const, attempt: 1, machine: "box", queuedAt: "2026-12-07T11:00:00.000Z" };
    await store.claim({ ...base, runId: "run-a", key: "k-a", issue: 7, command: "build", state: "running", startedAt: "2026-12-07T11:01:00.000Z" });
    await store.claim({ ...base, runId: "run-b", key: "k-b", issue: 8, command: "pickup" });
    const withClaims = capture();
    expect(await runStats(["--json"], env, NOW, withClaims.io)).toBe(0);
    expect(withClaims.out.join("")).toBe(before.out.join(""));
    const text = capture();
    await runStats([], env, NOW, text.io);
    expect(text.out.join("")).not.toContain("run-a");
    // Not read at all: a file that isn't even JSON changes nothing either, and isn't touched.
    await writeFile(active, "{ not even json");
    const garbage = capture();
    expect(await runStats(["--json"], env, NOW, garbage.io)).toBe(0);
    expect(garbage.out.join("")).toBe(before.out.join(""));
    expect(await readFile(active, "utf8")).toBe("{ not even json");
  });

  it("makes no network call and reads no token", async () => {
    await writeLedger(LEDGER);
    const fetchStub = vi.fn(() => Promise.reject(new Error("the network was used")));
    vi.stubGlobal("fetch", fetchStub);
    // A token in the environment must not be looked at: the run output can't hold it, and no one is asked for one.
    const secret = ["ghp", "FAKE" + "1".repeat(32)].join("_");
    try {
      const { out, err, io } = capture();
      expect(await runStats([], { ...env, GH_TOKEN: secret, GITHUB_TOKEN: secret }, NOW, io)).toBe(0);
      expect(await runStats(["--json"], { ...env, GH_TOKEN: secret }, NOW, io)).toBe(0);
      expect(fetchStub).not.toHaveBeenCalled();
      expect(out.join("") + err.join("")).not.toContain(secret);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("what stats.ts can reach", () => {
  const SRC = dirname(fileURLToPath(import.meta.url));
  const { files, modules } = reachable(join(SRC, "stats.ts"));
  const rel = files.map((file) => file.slice(SRC.length + 1));

  it("finds the files it is supposed to (so the checks below mean something)", () => {
    expect(rel).toEqual(expect.arrayContaining(["stats.ts", "ledger.ts", "metrics.ts", "state.ts", "runner.ts"]));
  });

  it("imports nothing that can reach the network", () => {
    for (const file of rel) expect(file, file).not.toMatch(/^(github|trackers|runners)\/|^sources\/polling/);
    for (const module of modules) {
      expect(module, module).not.toMatch(/^(node:)?(http|https|http2|net|tls|dgram|dns|child_process|cluster|worker_threads)$/);
    }
  });

  it("calls no fetch and never touches a token", () => {
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      // Booleans, so a failure names the file instead of printing it.
      expect(/\bfetch\s*\(/.test(source), `${file} calls fetch`).toBe(false);
      expect(/GH_TOKEN|GITHUB_TOKEN|getToken|TokenProvider|keyring/i.test(source), `${file} touches a token`).toBe(false);
    }
  });
});

describe("a ledger a newer launcher wrote (#116)", () => {
  /** Adds entries this version can't read as runs to the ledger on disk, after the ones already there. */
  async function addUnknown(): Promise<void> {
    const text = JSON.parse(await readFile(ledgerFile, "utf8")) as { runs: unknown[] };
    const since = (daysAgo: number): string => new Date(NOW.getTime() - daysAgo * DAY).toISOString();
    text.runs.push(
      { ...run("audit", 7, 2, 5), outcome: "done", futureKey: 1 },
      { ...run("pickup", 9, 1, 5), outcome: "failed", failureCode: "disk-full", startedAt: since(1) },
      { ...run("pickup", 10, 1, 5), outcome: "parked", startedAt: since(1) },
    );
    await writeFile(ledgerFile, JSON.stringify(text));
  }
  async function writeMixed(): Promise<void> {
    await writeLedger(LEDGER);
    await addUnknown();
  }

  it("is read, and the records it can't read as runs are in the outcomes table and in one line, and nowhere else", async () => {
    await writeLedger(LEDGER);
    const plain = capture();
    expect(await runStats([], env, NOW, plain.io)).toBe(0);
    await addUnknown();
    const mixed = capture();
    expect(await runStats([], env, NOW, mixed.io)).toBe(0);
    expect(mixed.err).toEqual([]);
    const text = mixed.out.join("");
    expect(text).toContain("3 records this version doesn't know, counted only in the outcomes below");
    expect(text).toMatch(/audit\s+done 1/);
    expect(text).toContain("parked 1");
    // The rest of the report is what it was without them.
    const strip = (report: string): string => report.split("\n").filter((line) => !/audit|this version doesn't know|^\s+pickup\s+done/.test(line)).join("\n");
    expect(strip(mixed.out.join(""))).toEqual(strip(plain.out.join("")));
  });

  it("--json carries the count and the unknown rows", async () => {
    await writeMixed();
    const { out, io } = capture();
    expect(await runStats(["--json"], env, NOW, io)).toBe(0);
    const stats = JSON.parse(out.join("")) as Stats;
    expect(stats.unknownRecords).toBe(3);
    expect(stats.overall.outcomes.audit?.done).toBe(1);
    expect(stats.overall.outcomes.pickup?.parked).toBe(1);
  });

  it("says nothing about unknown records when there are none", async () => {
    await writeLedger(LEDGER);
    const { out, io } = capture();
    await runStats([], env, NOW, io);
    expect(out.join("")).not.toContain("this version doesn't know");
  });

  it("still refuses a ledger with a bad value in a known field, without changing the file", async () => {
    await writeLedger(LEDGER);
    const text = JSON.parse(await readFile(ledgerFile, "utf8")) as { runs: Record<string, unknown>[] };
    text.runs.push({ ...run("audit", 7, 2, 5), headSha: "not-a-sha" });
    const written = JSON.stringify(text);
    await writeFile(ledgerFile, written);
    const { err, io } = capture();
    expect(await runStats([], env, NOW, io)).toBe(1);
    expect(err.join("")).toContain("doesn't match the expected shape");
    expect(await readFile(ledgerFile, "utf8")).toBe(written);
  });

  it("never writes the ledger, unknown records included", async () => {
    await writeMixed();
    const before = await readFile(ledgerFile, "utf8");
    await runStats([], env, NOW, capture().io);
    expect(await readFile(ledgerFile, "utf8")).toBe(before);
  });
});

async function mkdirLedger(): Promise<void> {
  const { mkdir } = await import("node:fs/promises");
  await mkdir(dirname(ledgerFile), { recursive: true });
}
