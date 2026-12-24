import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { Activity, RepoActivity } from "./activity.js";
import { configDir, loadProjects, type Project } from "./config.js";
import { createLedger, LedgerError, ledgerPath, type UnknownRun } from "./ledger.js";
import { redactSecrets } from "./log.js";
import { velocityParts } from "./main.js";
import type { RunRecord } from "./state.js";
import { renderDigest } from "./velocity-digest.js";
import { computeVelocity } from "./velocity-metrics.js";
import { renderCsv, renderReport } from "./velocity-render.js";

/**
 * `pnpm velocity` (#184): merged PRs and completed tickets per week, for every project in the settings. It reads the
 * project settings, the run ledger and GitHub, writes none of them, and prints only when all of them could be read.
 * Its own command, because `pnpm stats` never touches the network. The output names real repos (ADR 0002).
 */

const DEFAULT_WEEKS = 12;
const MAX_WEEKS = 520;

export const USAGE = "usage: pnpm -s velocity [--weeks <N>] [--no-chart] [--csv | --digest]   (default --weeks 12)";

export interface VelocityOptions {
  weeks: number;
  chart: boolean;
  format: "report" | "csv" | "digest";
}

export function parseArgs(argv: readonly string[]): VelocityOptions | { error: string } {
  let weeks = String(DEFAULT_WEEKS);
  let chart = true;
  let csv = false;
  let digest = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--no-chart") chart = false;
    else if (arg === "--csv") csv = true;
    else if (arg === "--digest") digest = true;
    else if (arg === "--weeks") {
      const value = argv[++i];
      if (value === undefined) return { error: "--weeks needs a value" };
      weeks = value;
    } else if (arg.startsWith("--weeks=")) weeks = arg.slice("--weeks=".length);
    else return { error: `unknown argument ${JSON.stringify(arg.slice(0, 40))}` };
  }
  const count = /^\d{1,3}$/.test(weeks) ? Number(weeks) : 0;
  if (count < 1 || count > MAX_WEEKS) return { error: `--weeks must be a number from 1 to ${MAX_WEEKS}` };
  if (csv && digest) return { error: "--csv and --digest each replace the output; pick one" };
  return { weeks: count, chart, format: csv ? "csv" : digest ? "digest" : "report" };
}

export interface VelocityDeps {
  env: NodeJS.ProcessEnv;
  now: Date;
  /** The zone days and weeks are cut in. */
  timeZone: string;
  /** Built only once the arguments and local files are fine. */
  activity: () => RepoActivity;
  io: { stdout(text: string): void; stderr(text: string): void };
}

const reason = (error: unknown): string => redactSecrets(error instanceof Error ? error.message : "unknown error");

/** Returns the exit code: 0 printed, 1 the settings, the ledger or GitHub couldn't be read, 2 bad arguments. */
export async function runVelocity(argv: readonly string[], deps: VelocityDeps): Promise<number> {
  const { env, now, timeZone, io } = deps;
  const options = parseArgs(argv);
  if ("error" in options) {
    io.stderr(`${options.error}\n${USAGE}\n`);
    return 2;
  }

  let projects: Project[];
  try {
    projects = loadProjects(configDir(env));
  } catch (error) {
    io.stderr(`couldn't read the project settings: ${reason(error)}\n`);
    return 1;
  }
  if (projects.length === 0) {
    io.stderr("there are no projects in the settings folder\n");
    return 1;
  }
  let ledger: { runs: RunRecord[]; unknown: UnknownRun[] };
  try {
    ledger = await createLedger(ledgerPath(env)).loadAll();
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    io.stderr(`${error.message}\n`);
    return 1;
  }

  const source = deps.activity();
  const repos: { repo: string; activity: Activity }[] = [];
  let failed = false;
  // One at a time, to go easy on the hourly limit shared with the launcher. Every project is tried, so all are named.
  for (const { repo } of projects) {
    try {
      repos.push({ repo, activity: await source.read(repo) });
    } catch (error) {
      failed = true;
      io.stderr(`couldn't read GitHub for ${repo}: ${reason(error)}\n`);
    }
  }
  if (failed) return 1;

  if (ledger.unknown.length > 0) {
    io.stderr(`${ledger.unknown.length} ledger record(s) this version doesn't know: a merge among them counts as by hand\n`);
  }
  const velocity = computeVelocity({ repos, runs: ledger.runs, now, timeZone, weeks: options.weeks });
  if (options.format === "csv") io.stdout(renderCsv(velocity));
  else if (options.format === "digest") io.stdout(renderDigest(velocity.digest));
  else io.stdout(renderReport(velocity, { chart: options.chart }));
  return 0;
}

// ---- Entry point ----

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  runVelocity(process.argv.slice(2), {
    env: process.env,
    now: new Date(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    activity: () => velocityParts(process.env).activity,
    io: { stdout: (text) => void process.stdout.write(text), stderr: (text) => void process.stderr.write(text) },
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`velocity failed: ${reason(error)}\n`);
      process.exitCode = 1;
    },
  );
}
