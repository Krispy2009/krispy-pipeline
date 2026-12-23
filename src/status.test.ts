import { readFileSync } from "node:fs";
import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createActiveStore } from "./active.js";
import { createLedger } from "./ledger.js";
import type { Claim, RunCommand, RunRecord } from "./state.js";
import { runStatus, USAGE, type Status, type TicketStatus } from "./status.js";
import { reachable } from "./testing/reachable.js";

const NOW = new Date("2026-12-07T12:00:00Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SHA = "a".repeat(40);

let dir: string;
let env: NodeJS.ProcessEnv;
let stateFolder: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "krispy-status-"));
  env = { XDG_STATE_HOME: dir };
  stateFolder = join(dir, "krispy-pipeline");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();

/** A record that started and finished `minutesAgo` minutes before now. */
function run(command: RunCommand, issue: number, minutesAgo: number, over: Partial<RunRecord> = {}): RunRecord {
  const at = ago(minutesAgo * MINUTE);
  return { repo: "acme/widgets", issue, command, outcome: "done", commentIds: [], startedAt: at, finishedAt: at, ...over };
}

function claim(issue: number, minutesAgo: number, over: Partial<Claim> = {}): Claim {
  return {
    repo: "acme/widgets",
    issue,
    command: "build",
    state: "queued",
    runId: `run-${issue}-${minutesAgo}`,
    key: `key-${issue}-${minutesAgo}`,
    attempt: 1,
    machine: "box",
    queuedAt: ago(minutesAgo * MINUTE),
    ...over,
  };
}

async function write(runs: RunRecord[], claims: Claim[] = []): Promise<void> {
  const ledger = createLedger(join(stateFolder, "runs.json"));
  for (const record of runs) await ledger.append(record);
  const store = createActiveStore(join(stateFolder, "active.json"));
  for (const held of claims) expect(await store.claim(held)).toBe(true);
}

async function status(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await runStatus(argv, env, NOW, { stdout: (text) => void (out += text), stderr: (text) => void (err += text) });
  return { code, out, err };
}

async function json(...argv: string[]): Promise<Status> {
  const result = await status("--json", ...argv);
  expect(result.err).toBe("");
  expect(result.code).toBe(0);
  return JSON.parse(result.out) as Status;
}

const byIssue = (result: Status): Map<number, TicketStatus> => new Map(result.tickets.map((ticket) => [ticket.issue, ticket]));
const issues = (result: Status): number[] => result.tickets.map((ticket) => ticket.issue);

describe("the states", () => {
  it.each<[string, RunRecord[], Claim[], Partial<TicketStatus>, string]>([
    ["a finished plan", [run("pickup", 1, 5)], [], { group: "waiting", state: "plan to approve", step: "pickup" }, "plan to approve"],
    [
      "a question",
      [run("build", 1, 5, { outcome: "question" })],
      [],
      { group: "waiting", state: "question", step: "build" },
      "question (build)",
    ],
    [
      "a blocked plan",
      [run("pickup", 1, 5, { outcome: "question" })],
      [],
      { group: "waiting", state: "question", step: "pickup" },
      "question (pickup)",
    ],
    [
      "a hand-back",
      [run("fix", 1, 9, { outcome: "failed" }), run("handback", 1, 5, { handback: { kind: "failed-run" } })],
      [],
      { group: "waiting", state: "handed back", kind: "failed-run" },
      "handed back: failed-run",
    ],
    [
      "a hand-back with no kind",
      [run("handback", 1, 5, { headSha: SHA })],
      [],
      { group: "waiting", state: "handed back" },
      "handed back",
    ],
    [
      "a refused merge",
      [run("merge", 1, 5, { outcome: "failed", headSha: SHA })],
      [],
      { group: "waiting", state: "handed back", kind: "merge-refused" },
      "handed back: merge-refused",
    ],
    [
      "a running step",
      [run("pickup", 1, 90)],
      [claim(1, 9, { state: "running", startedAt: ago(4 * MINUTE) })],
      { group: "running", state: "running", step: "build", since: ago(4 * MINUTE) },
      "build",
    ],
    [
      "a queued step",
      [run("build", 1, 90)],
      [claim(1, 7, { command: "review" })],
      { group: "queued", state: "queued", step: "review", since: ago(7 * MINUTE) },
      "review queued",
    ],
    ["a finished review", [run("review", 1, 5)], [], { group: "queued", state: "idle", step: "review", outcome: "done" }, "idle, review done"],
    [
      "a quiet merge retry",
      [run("merge", 1, 5, { outcome: "cancelled", headSha: SHA })],
      [],
      { group: "queued", state: "idle", step: "merge", outcome: "cancelled" },
      "idle, merge cancelled",
    ],
    [
      "a failed step nobody was told about",
      [run("fix", 1, 5, { outcome: "failed" })],
      [],
      { group: "queued", state: "idle", step: "fix", outcome: "failed" },
      "idle, fix failed",
    ],
  ])("shows %s", async (_name, runs, claims, expected, text) => {
    await write(runs, claims);
    const result = await json();
    expect(result.tickets).toHaveLength(1);
    expect(result.tickets[0]).toMatchObject({ repo: "acme/widgets", issue: 1, ...expected });
    expect((await status()).out).toContain(`widgets #1  ${text}  `);
  });

  it("leaves a note out of the state and the age", async () => {
    await write([
      run("pickup", 1, 60),
      run("reply", 1, 1),
      run("remind", 1, 1),
      run("preview", 1, 1, { headSha: SHA }),
      run("merge", 2, 60, { headSha: SHA }),
      run("followup", 2, 1),
      run("reply", 3, 1),
    ]);
    const result = await json();
    expect(issues(result)).toEqual([1]);
    expect(result.tickets[0]).toMatchObject({ state: "plan to approve", since: ago(60 * MINUTE) });
  });

  it("puts a step in progress over the ledger, running before queued", async () => {
    await write(
      [run("handback", 1, 5)],
      [claim(1, 9, { command: "review" }), claim(1, 3, { command: "fix", state: "running" })],
    );
    expect(byIssue(await json()).get(1)).toMatchObject({ state: "running", step: "fix" });
  });

  it("lists every step running at once, in several projects (#174)", async () => {
    await write(
      [],
      [
        claim(1, 9, { command: "build", state: "running" }),
        claim(2, 6, { command: "review", state: "running" }),
        claim(3, 3, { command: "pickup", state: "running", repo: "acme/gadgets" }),
      ],
    );
    const running = (await json()).tickets.filter((ticket) => ticket.group === "running");
    expect(running.map((ticket) => [ticket.repo, ticket.issue, ticket.step])).toEqual([
      [expect.any(String), 1, "build"],
      [expect.any(String), 2, "review"],
      ["acme/gadgets", 3, "pickup"],
    ]);
  });

  it("ignores a claim whose run is already recorded, but not one recorded as cancelled", async () => {
    await write(
      [run("build", 1, 5, { runId: "done-run" }), run("build", 2, 5, { runId: "cut-run", outcome: "cancelled" })],
      [claim(1, 9, { runId: "done-run", state: "running" }), claim(2, 9, { runId: "cut-run", state: "running" })],
    );
    const tickets = byIssue(await json());
    expect(tickets.get(1)).toMatchObject({ state: "idle", step: "build" });
    expect(tickets.get(2)).toMatchObject({ state: "running" });
  });

  it("shows a failed step that is still owed its second try, but not a spent or final one", async () => {
    const failed = (issue: number, over: Partial<RunRecord> = {}): RunRecord =>
      run("review", issue, 5, { runId: `r${issue}`, outcome: "failed", failureCode: "crashed", ...over });
    await write(
      [failed(1), failed(2, { autoRetry: true }), failed(3, { failureCode: "setup" })],
      [1, 2, 3].map((issue) => claim(issue, 9, { runId: `r${issue}`, command: "review", state: "running" })),
    );
    const tickets = byIssue(await json());
    expect(tickets.get(1)).toMatchObject({ group: "queued", state: "second try", step: "review", since: ago(5 * MINUTE) });
    expect(tickets.get(2)).toMatchObject({ state: "idle" });
    expect(tickets.get(3)).toMatchObject({ state: "idle" });
    expect((await status()).out).toContain("review failed, second try owed");
  });

  it("lists a ticket with a step and no record yet", async () => {
    await write([], [claim(4, 2, { command: "pickup" })]);
    expect(byIssue(await json()).get(4)).toMatchObject({ state: "queued", step: "pickup" });
  });
});

describe("what is listed", () => {
  it("leaves out a merged ticket, also with --all, unless a new step is in progress", async () => {
    await write(
      [run("pickup", 1, 60), run("merge", 1, 30, { headSha: SHA }), run("merge", 2, 30, { headSha: SHA })],
      [claim(2, 1, { command: "pickup" })],
    );
    expect(issues(await json())).toEqual([2]);
    expect(issues(await json("--all"))).toEqual([2]);
    expect((await status()).out).not.toContain("#1 ");
  });

  it("lists an old ticket only with --all", async () => {
    const edge = 30 * 24 * 60;
    const undated: RunRecord = { repo: "acme/widgets", issue: 3, command: "pickup", outcome: "done", commentIds: [] };
    await write([run("pickup", 1, edge), run("pickup", 2, edge + 1), undated]);
    expect(issues(await json())).toEqual([1]);
    expect(issues(await json("--all"))).toEqual([2, 1, 3]);
    expect((await status("--all")).out).toMatch(/widgets #3 {2}plan to approve {2}unknown/);
  });

  it("lists an old ticket that has a step in progress", async () => {
    await write([run("pickup", 1, (40 * DAY) / MINUTE)], [claim(1, 1)]);
    expect(issues(await json())).toEqual([1]);
  });
});

describe("the output", () => {
  const RUNS = [
    run("pickup", 12, 120),
    run("pickup", 15, 20, { outcome: "question" }),
    run("review", 9, 3 * 24 * 60),
    run("pickup", 5, 90, { repo: "acme/gadgets" }),
  ];
  const CLAIMS = [claim(18, 4, { state: "running" }), claim(21, 1, { command: "review" })];

  it("prints the groups in order, longest wait first", async () => {
    await write(RUNS, CLAIMS);
    expect((await status()).out).toBe(
      [
        "WAITING FOR YOU",
        "  widgets #12  plan to approve    2h",
        "  gadgets #5   plan to approve    1h",
        "  widgets #15  question (pickup)  20m",
        "",
        "RUNNING",
        "  widgets #18  build              4m",
        "",
        "QUEUED / IDLE",
        "  widgets #9   idle, review done  3d",
        "  widgets #21  review queued      1m",
        "",
        "Newest information is 1m old, from the launcher's own files",
        "",
      ].join("\n"),
    );
  });

  it("--json has the same tickets and states as the text", async () => {
    await write(RUNS, CLAIMS);
    const result = await json();
    const text = (await status()).out;
    const listed = [...text.matchAll(/^ {2}(\w+) #(\d+) /gm)].map((match) => `${match[1]}#${match[2]}`);
    expect(result.tickets.map((ticket) => `${ticket.repo.split("/")[1]}#${ticket.issue}`)).toEqual(listed);
    expect(result.tickets.map((ticket) => ticket.state)).toEqual([
      "plan to approve",
      "plan to approve",
      "question",
      "running",
      "idle",
      "queued",
    ]);
    expect(result).toMatchObject({ generatedAt: NOW.toISOString(), newestAt: ago(MINUTE) });
  });

  it("names the owner when two listed repos share a name", async () => {
    await write([run("pickup", 1, 5), run("pickup", 2, 4, { repo: "other/widgets" }), run("pickup", 3, 3, { repo: "acme/gadgets" })]);
    const { out } = await status();
    expect(out).toContain("acme/widgets #1");
    expect(out).toContain("other/widgets #2");
    expect(out).toContain("  gadgets #3");
  });

  it("says when there is nothing, and creates nothing", async () => {
    const result = await status();
    expect(result).toEqual({ code: 0, out: "No open tickets\n\nNo runs or claims on record\n", err: "" });
    expect(await json()).toMatchObject({ newestAt: null, tickets: [], unknown: { count: 0, tickets: [] } });
    await expect(access(stateFolder)).rejects.toThrow();
  });

  it("counts the records and claims this version doesn't know (#116)", async () => {
    await mkdir(stateFolder, { recursive: true });
    await writeFile(join(stateFolder, "runs.json"), JSON.stringify({ version: 1, runs: [{ ...run("pickup", 7, 5), command: "audit" }] }));
    await writeFile(join(stateFolder, "active.json"), JSON.stringify({ version: 1, claims: [{ ...claim(8, 5), state: "parked" }] }));
    const { out } = await status();
    expect(out).toContain("2 record(s) or claim(s) this version doesn't know, on acme/widgets#7, acme/widgets#8");
    expect((await json()).unknown).toEqual({ count: 2, tickets: ["acme/widgets#7", "acme/widgets#8"] });
  });

  it.each(["runs.json", "active.json"])("a corrupt %s exits 1 with its message on stderr", async (file) => {
    await mkdir(stateFolder, { recursive: true });
    await writeFile(join(stateFolder, file), "{ not json");
    const result = await status();
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain("not");
    expect(result.err).toContain(file);
  });

  it("bad arguments exit 2 with the usage on stderr", async () => {
    const result = await status("--since", "7d");
    expect(result.code).toBe(2);
    expect(result.out).toBe("");
    expect(result.err).toContain(USAGE);
  });
});

describe("it only reads", () => {
  async function snapshot(): Promise<unknown> {
    const names = (await readdir(stateFolder)).sort();
    return Promise.all(
      names.map(async (name) => {
        const file = join(stateFolder, name);
        return { name, text: await readFile(file, "utf8"), changed: (await stat(file)).mtimeMs };
      }),
    );
  }

  it("writes nothing and makes no network call", async () => {
    await write([run("pickup", 1, 5)], [claim(2, 1)]);
    const before = await snapshot();
    const fetchStub = vi.fn(() => Promise.reject(new Error("the network was used")));
    vi.stubGlobal("fetch", fetchStub);
    try {
      for (const argv of [[], ["--all"], ["--json"]]) expect((await status(...argv)).code).toBe(0);
      expect(fetchStub).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(await snapshot()).toEqual(before);
  });

  const SRC = dirname(fileURLToPath(import.meta.url));
  const { files, modules } = reachable(join(SRC, "status.ts"));
  const rel = files.map((file) => file.slice(SRC.length + 1));

  it("can reach nothing that uses the network or a token", () => {
    expect(rel).toEqual(expect.arrayContaining(["status.ts", "ledger.ts", "active.ts", "state.ts"]));
    for (const file of rel) expect(file, file).not.toMatch(/^(github|trackers|runners)\/|^sources\/polling/);
    for (const module of modules) {
      expect(module, module).not.toMatch(/^(node:)?(http|https|http2|net|tls|dgram|dns|child_process|cluster|worker_threads)$/);
    }
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      // Booleans, so a failure names the file instead of printing it.
      expect(/\bfetch\s*\(/.test(source), `${file} calls fetch`).toBe(false);
      expect(/GH_TOKEN|GITHUB_TOKEN|getToken|TokenProvider|keyring/i.test(source), `${file} touches a token`).toBe(false);
    }
  });
});
