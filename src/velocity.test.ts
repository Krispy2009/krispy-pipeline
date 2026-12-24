import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Activity, RepoActivity } from "./activity.js";
import { createLedger } from "./ledger.js";
import { parseArgs, runVelocity, USAGE } from "./velocity.js";

const NOW = new Date("2026-12-24T12:00:00Z");
const sha = (n: number): string => n.toString(16).padStart(40, "0");
const merge = (date: string, commit?: number) => ({ at: `${date}T09:00:00Z`, ...(commit === undefined ? {} : { commitSha: sha(commit) }) });

const ACTIVITY: Record<string, Activity> = {
  "acme/widgets": { merges: [merge("2026-12-23", 1), merge("2026-12-23")], ticketsClosed: ["2026-12-23T10:00:00Z"] },
  "acme/gadgets": { merges: [merge("2026-12-23"), merge("2026-12-23"), merge("2026-12-23")], ticketsClosed: [] },
  "acme/sprockets": { merges: [merge("2026-12-23")], ticketsClosed: ["2026-12-23T10:00:00Z", "2026-12-23T11:00:00Z"] },
};

let dir: string;
let env: NodeJS.ProcessEnv;
let ledgerFile: string;
let projects: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "krispy-velocity-"));
  projects = join(dir, "projects");
  env = { XDG_STATE_HOME: dir, KRISPY_CONFIG_DIR: projects };
  ledgerFile = join(dir, "krispy-pipeline", "runs.json");
  await mkdir(projects);
  for (const [index, id] of ["widgets", "gadgets", "sprockets"].entries()) {
    await writeFile(
      join(projects, `${index}-${id}.yaml`),
      `id: ${id}\nrepo: acme/${id}\nauth: byo-token\ncommandUserIds: [1]\nworkdir: ${join(dir, id)}\n`,
    );
  }
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const source = (failing: Record<string, string> = {}): RepoActivity => ({
  read: async (repo) => {
    const message = failing[repo];
    if (message !== undefined) throw new Error(message);
    return ACTIVITY[repo] ?? { merges: [], ticketsClosed: [] };
  },
});

async function velocity(argv: string[], activity: RepoActivity = source()) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runVelocity(argv, {
    env,
    now: NOW,
    timeZone: "UTC",
    activity: () => activity,
    io: { stdout: (text) => void out.push(text), stderr: (text) => void err.push(text) },
  });
  return { code, out: out.join(""), err: err.join("") };
}

async function writeLedger(): Promise<void> {
  await createLedger(ledgerFile).append({
    repo: "acme/widgets",
    issue: 1,
    command: "merge",
    outcome: "done",
    commentIds: [],
    mergeCommitSha: sha(1),
  });
}

describe("runVelocity", () => {
  it("reports three projects from the settings folder, and a combined section with their sums", async () => {
    await writeLedger();
    const { code, out, err } = await velocity(["--weeks", "1"]);
    expect([code, err]).toEqual([0, ""]);
    const row = (title: string): number[] => {
      const found = new RegExp(`^${title}\\nWeek of.*\\n2026-12-21\\s+(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(\\d+)`, "m").exec(out);
      return (found?.slice(1) ?? []).map(Number);
    };
    const each = ["acme/widgets", "acme/gadgets", "acme/sprockets"].map(row);
    expect(each).toEqual([
      [2, 1, 1, 1],
      [3, 0, 3, 0],
      [1, 0, 1, 2],
    ]);
    expect(row("All projects")).toEqual([0, 1, 2, 3].map((i) => each.reduce((total, values) => total + (values[i] ?? 0), 0)));
  });

  it("shows 12 weeks and charts by default", async () => {
    const { out } = await velocity([]);
    expect(out).toContain("█ launcher  ░ by hand");
    // Four sections, each with a chart line and a table line for the first week shown.
    expect(out.match(/^05 Oct \|/gm)).toHaveLength(4);
    expect(out.match(/^2026-10-05/gm)).toHaveLength(4);
  });

  it("--weeks sets how many weeks are shown", async () => {
    for (const argv of [["--weeks", "2"], ["--weeks=2"]]) {
      expect((await velocity(argv)).out.match(/^\d\d [A-Z][a-z]{2} \|/gm)).toHaveLength(8);
    }
  });

  it("--no-chart prints only the tables and the pace", async () => {
    const { code, out } = await velocity(["--no-chart"]);
    expect(code).toBe(0);
    expect(out).not.toContain("|");
    expect(out).toContain("Week of");
    expect(out).toContain("Pace per 7 days");
  });

  it("--csv prints only rows, over the weeks asked for, with or without --no-chart", async () => {
    const { code, out } = await velocity(["--csv", "--weeks", "1"]);
    expect(code).toBe(0);
    const lines = out.trimEnd().split("\n");
    expect(lines[0]).toBe("date,repo,launcher,by_hand,tickets");
    // Monday to Wednesday, three projects.
    expect(lines).toHaveLength(10);
    expect((await velocity(["--csv", "--no-chart", "--weeks", "1"])).out).toBe(out);
  });

  it("--digest prints only the short text, whatever --weeks and --no-chart say", async () => {
    await writeLedger();
    const { code, out } = await velocity(["--digest"]);
    expect(code).toBe(0);
    expect(out.split("\n")[0]).toBe("📈 Wed 23 Dec: 6 PRs merged");
    expect(out).toContain("widgets: 2 PRs, 1 by the launcher, 1 ticket done");
    expect(out).not.toContain("Week of");
    expect((await velocity(["--digest", "--weeks", "1", "--no-chart"])).out).toBe(out);
  });

  it.each([
    [["--weeks"]],
    [["--weeks", "0"]],
    [["--weeks", "521"]],
    [["--weeks", "-1"]],
    [["--weeks", "1.5"]],
    [["--weeks="]],
    [["--weeks", "many"]],
    [["--verbose"]],
    [["12"]],
    [["--digest", "--csv"]],
  ])("refuses %j with the usage and exit code 2", async (argv) => {
    const { code, out, err } = await velocity(argv);
    expect(code).toBe(2);
    expect(out).toBe("");
    expect(err).toContain(USAGE);
  });

  it("accepts the limits of --weeks", () => {
    expect(parseArgs(["--weeks", "1"])).toMatchObject({ weeks: 1 });
    expect(parseArgs(["--weeks", "520"])).toMatchObject({ weeks: 520 });
  });

  it.each([[[]], [["--csv"]], [["--digest"]]])(
    "names the project GitHub couldn't be read for, exits 1 and prints no numbers (%j)",
    async (argv) => {
      const { code, out, err } = await velocity(argv, source({ "acme/gadgets": "HTTP 502", "acme/sprockets": "HTTP 404" }));
      expect(code).toBe(1);
      expect(out).toBe("");
      expect(err).toContain("couldn't read GitHub for acme/gadgets: HTTP 502");
      expect(err).toContain("couldn't read GitHub for acme/sprockets: HTTP 404");
    },
  );

  it("doesn't print a token an error carries", async () => {
    const secret = ["ghp", "FAKE" + "1".repeat(32)].join("_");
    const { err } = await velocity([], source({ "acme/widgets": `bad token ${secret}` }));
    expect(err).toContain("acme/widgets");
    expect(err).not.toContain(secret);
  });

  it("never writes the ledger or anything beside it", async () => {
    await writeLedger();
    const before = await readFile(ledgerFile, "utf8");
    for (const argv of [[], ["--csv"], ["--digest"]]) expect((await velocity(argv)).code).toBe(0);
    expect(await readFile(ledgerFile, "utf8")).toBe(before);
    expect(await readdir(dirname(ledgerFile))).toEqual(["runs.json"]);
  });

  it("says on stderr when the ledger holds records it doesn't know, and keeps them out of the digest", async () => {
    await mkdir(dirname(ledgerFile), { recursive: true });
    await writeFile(
      ledgerFile,
      JSON.stringify({ version: 1, runs: [{ repo: "acme/widgets", issue: 1, command: "audit", outcome: "done", commentIds: [] }] }),
    );
    const { code, out, err } = await velocity(["--digest"]);
    expect(code).toBe(0);
    expect(err).toContain("1 ledger record(s) this version doesn't know");
    expect(out).not.toContain("ledger");
  });

  it.each([
    ["a corrupt ledger", async () => (await mkdir(dirname(ledgerFile), { recursive: true }), await writeFile(ledgerFile, "{ no")), "not valid JSON"],
    ["a bad project file", () => writeFile(join(projects, "bad.yaml"), "id: x\n"), "couldn't read the project settings"],
    ["no settings folder", () => rm(projects, { recursive: true }), "couldn't read the project settings"],
    [
      "no projects",
      async () => (await rm(projects, { recursive: true }), void (await mkdir(projects))),
      "no projects",
    ],
  ])("exits 1 and prints no numbers for %s", async (_name, arrange, message) => {
    await arrange();
    const { code, out, err } = await velocity([]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toContain(message);
  });
});
