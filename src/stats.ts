import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createLedger, LedgerError, ledgerPath, type UnknownRun } from "./ledger.js";
import { computeStats, KIND_NOT_RECORDED, type LeadTime, type Metrics, type Stats } from "./metrics.js";
import type { RunRecord } from "./state.js";

/**
 * `pnpm stats` (#39): prints metrics from the run ledger. It reads `runs.json` and nothing else: no GitHub calls, no
 * token, no config. It never writes the ledger (`append` is not called). Output goes to stdout only, and it names real
 * repos, so it is never written into this repo (ADR 0002).
 *
 * Imports are kept to the ledger, the metrics and node built-ins; a test checks that nothing reachable from here can
 * touch the network or a token.
 */

const DAY_MS = 86_400_000;
const DEFAULT_SINCE_DAYS = 30;
const MAX_SINCE_DAYS = 3650;
const TOP = 5;

export const USAGE = "usage: pnpm -s stats [--since <N>d | <ISO date>] [--json]   (default --since 30d)";

export interface StatsOptions {
  since: Date;
  json: boolean;
}

/** Reads `--since <N>d | <ISO date>` and `--json`. Anything else is an error message, not a guess. */
export function parseArgs(argv: readonly string[], now: Date): StatsOptions | { error: string } {
  let since: string | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--json") json = true;
    else if (arg === "--since") {
      since = argv[++i];
      if (since === undefined) return { error: "--since needs a value" };
    } else if (arg.startsWith("--since=")) since = arg.slice("--since=".length);
    else return { error: `unknown argument ${JSON.stringify(arg.slice(0, 40))}` };
  }
  const from = sinceDate(since ?? `${DEFAULT_SINCE_DAYS}d`, now);
  return from === undefined ? { error: `can't read --since ${JSON.stringify((since ?? "").slice(0, 40))}` } : { since: from, json };
}

function sinceDate(value: string, now: Date): Date | undefined {
  const days = /^(\d{1,4})d$/.exec(value)?.[1];
  if (days !== undefined) {
    const n = Number(days);
    return n >= 1 && n <= MAX_SINCE_DAYS ? new Date(now.getTime() - n * DAY_MS) : undefined;
  }
  // A date, or a date and time with a zone. A time with no zone would depend on where this runs.
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) || date.getTime() > now.getTime() ? undefined : date;
}

export interface StatsIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

/** Returns the exit code: 0 printed, 1 the ledger couldn't be read, 2 bad arguments. */
export async function runStats(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  now: Date,
  io: StatsIo,
): Promise<number> {
  const options = parseArgs(argv, now);
  if ("error" in options) {
    io.stderr(`${options.error}\n${USAGE}\n`);
    return 2;
  }
  let loaded: { runs: RunRecord[]; unknown: UnknownRun[] };
  try {
    loaded = await createLedger(ledgerPath(env)).loadAll();
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    io.stderr(`${error.message}\n`);
    return 1;
  }
  const stats = computeStats(loaded.runs, { from: options.since, to: now }, loaded.unknown);
  io.stdout(options.json ? `${JSON.stringify(stats)}\n` : render(stats));
  return 0;
}

// ---- Plain text ----

const percent = (value: number | null): string => (value === null ? "n/a" : `${Math.round(value * 100)}%`);
const hours = (value: number | null): string => (value === null ? "n/a" : `${value.toFixed(1)}h`);
const num = (value: number | null): string => (value === null ? "n/a" : String(Math.round(value * 100) / 100));
const usd = (value: number | null): string =>
  value === null ? "n/a" : value > 0 && value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`;
const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The stats as a plain text report: the whole ledger first, then one block per repo. */
export function render(stats: Stats): string {
  const lines = [`Pipeline stats, ${stats.window.from} to ${stats.window.to}`];
  if (stats.undated > 0) lines.push(`${plural(stats.undated, "run")} with no start time left out of every number`);
  if (stats.unknownRecords > 0) lines.push(`${plural(stats.unknownRecords, "record")} this version doesn't know, counted only in the outcomes below`);
  lines.push("", ...block("All repos", stats.overall));
  for (const [repo, metrics] of Object.entries(stats.perRepo)) lines.push("", ...block(repo, metrics));
  lines.push(
    "",
    "Notes: p50 and p90 are nearest-rank. A human wait runs from the run that handed a ticket to a person to the start of the",
    "next run on it, so it includes time queued behind other tickets' runs. Cost is what Claude Code reported; a run that",
    "reported none is counted as unknown, not free. A build resumes its plan's session, and Claude Code reports a resumed",
    "session's running total, so the cost of the earlier run in that session is taken off the build when it is known.",
    "Merged numbers count only merges the launcher made; a PR merged by hand isn't in the ledger. A merged ticket's lead time",
    "and cost run from its earliest pickup or build on record, even one from before --since.",
  );
  return `${lines.map((line) => line.trimEnd()).join("\n")}\n`;
}

function leadTimeLine(label: string, lead: LeadTime, from: string): string {
  const missing = lead.missing === 0 ? "" : `, ${lead.missing} with no ${from} on record`;
  return `${label}p50 ${hours(lead.p50Hours)}, p90 ${hours(lead.p90Hours)} over ${plural(lead.n, "ticket")}${missing}`;
}

/** Failed Claude runs by reason, then the ones with no reason on record. */
function failureLine(m: Metrics): string {
  const parts = Object.entries(m.failures.byCode).map(([code, count]) => `${code} ${count}`);
  if (m.failures.unrecorded > 0) parts.push(`no reason recorded ${m.failures.unrecorded}`);
  return parts.length === 0 ? "none" : parts.join(", ");
}

/** `name count` pairs, or `none`. */
function countsLine(counts: Readonly<Record<string, number>>): string {
  const parts = Object.entries(counts).map(([name, count]) => `${name === KIND_NOT_RECORDED ? "kind not recorded" : name} ${count}`);
  return parts.length === 0 ? "none" : parts.join(", ");
}

/** The blocking findings of first reviews (#190), the most frequent kind first; a tie keeps the order of the list. */
function firstReviewLine(found: Metrics["firstReviewBlocking"]): string {
  const parts = Object.entries(found.byKind)
    .sort(([, a], [, b]) => b - a)
    .map(([kind, count]) => `${kind} ${count}`);
  const list = parts.length === 0 ? "none" : parts.join(", ");
  return `${list} over ${plural(found.reviews, "first review")}; ${found.notRecorded} with no kinds recorded`;
}

/** What the cost line adds when builds were charged less than they reported. */
function correctionNote(cost: Metrics["cost"]): string {
  if (cost.correctedRuns === 0) return "";
  return `; ${plural(cost.correctedRuns, "build")} less an earlier run in the same session (raw ${usd(cost.rawTotalUsd)})`;
}

function buildModelLines(pad: (label: string) => string, builds: Metrics["byModel"]["builds"]): string[] {
  const rows = Object.entries(builds).map(
    ([model, row]) =>
      `${pad("")}  ${model}: first-pass ${percent(row.rate)} (${row.clean} of ${plural(row.reviewed, "reviewed ticket")}), mean review rounds ${num(row.meanRounds)}`,
  );
  return [`${pad("by build model")}${rows.length === 0 ? "none" : ""}`, ...rows];
}

function modelRunLines(pad: (label: string) => string, runs: Metrics["byModel"]["runs"]): string[] {
  const rows = Object.entries(runs).flatMap(([command, models]) =>
    Object.entries(models).map(([model, row]) => {
      const total = row.knownCostRuns === 0 ? null : row.totalUsd;
      return `${pad("")}  ${command.padEnd(10)}${model}: ${plural(row.runs, "run")}, mean ${usd(row.meanUsd)}, total ${usd(total)}, ${row.runs - row.knownCostRuns} with unknown cost`;
    }),
  );
  return [`${pad("runs by model")}${rows.length === 0 ? "none" : ""}`, ...rows];
}

function block(title: string, m: Metrics): string[] {
  const pad = (label: string): string => `  ${label.padEnd(24)}`;
  const rounds = Object.entries(m.reviewRounds.distribution)
    .map(([count, tickets]) => `${count} round${count === "1" ? "" : "s"}: ${tickets}`)
    .join(", ");
  const worst = m.loopTax.perTicket.filter((t) => t.rate !== null).slice(0, TOP);
  const dear = m.cost.perTicket.slice(0, TOP);
  const commands = Object.entries(m.outcomes);
  return [
    `== ${title} ==`,
    `${pad("tickets")}${m.tickets}`,
    `${pad("review rounds")}mean ${num(m.reviewRounds.mean)}, max ${num(m.reviewRounds.max)}, over ${plural(m.reviewRounds.tickets, "ticket")}${rounds === "" ? "" : ` (${rounds})`}`,
    `${pad("first-pass yield")}${percent(m.firstPassYield.rate)} (${m.firstPassYield.clean} of ${plural(m.firstPassYield.reviewed, "reviewed ticket")} had no fix after the first review)`,
    ...buildModelLines(pad, m.byModel.builds),
    `${pad("first-review blockers")}${firstReviewLine(m.firstReviewBlocking)}`,
    `${pad("loop tax")}${percent(m.loopTax.rate)} (${hours(m.loopTax.loopHours)} of ${hours(m.loopTax.totalHours)} in review, fix and sync runs)`,
    ...worst.map((t) => `${pad("")}  ${t.ticket}: ${percent(t.rate)} of ${hours(t.totalHours)}`),
    `${pad("human touch rate")}${percent(m.humanTouch.rate)} (${m.humanTouch.touched} of ${plural(m.humanTouch.tickets, "ticket")} needed a person)`,
    `${pad("human touches by cause")}`,
    `${pad("")}  ${"questions".padEnd(16)}${countsLine(m.humanTouchCauses.questions)}`,
    `${pad("")}  ${"hand-backs".padEnd(16)}${countsLine(m.humanTouchCauses.handbacks)}`,
    `${pad("")}  ${"failures".padEnd(16)}${failureLine(m)}`,
    `${pad("")}  ${"refused merges".padEnd(16)}${m.humanTouchCauses.refusedMerges}`,
    `${pad("human wait")}p50 ${hours(m.humanWait.p50Hours)}, p90 ${hours(m.humanWait.p90Hours)}, total ${hours(m.humanWait.totalHours)} over ${plural(m.humanWait.n, "wait")}, ${m.humanWait.open} open`,
    `${pad("cost")}${usd(m.cost.totalUsd)} over ${plural(m.cost.knownRuns, "run")} (mean ${usd(m.cost.meanUsd)}); ${plural(m.cost.unknownCostRuns, "run")} with unknown cost${correctionNote(m.cost)}`,
    ...dear.map((t) => `${pad("")}  ${t.ticket}: ${usd(t.usd)}`),
    ...modelRunLines(pad, m.byModel.runs),
    `${pad("merged tickets")}${m.merged.tickets}`,
    leadTimeLine(pad("lead time (pickup)"), m.merged.leadTime.fromPickup, "pickup"),
    leadTimeLine(pad("lead time (build)"), m.merged.leadTime.fromBuild, "build"),
    `${pad("merged cost")}${usd(m.merged.cost.totalUsd)} (mean ${usd(m.merged.cost.meanPerTicketUsd)} over ${plural(m.merged.cost.ticketsWithCost, "ticket")} with a cost); ${plural(m.merged.cost.unknownCostRuns, "run")} with unknown cost`,
    `${pad("merged first-pass")}${percent(m.merged.firstPassYield.rate)} (${m.merged.firstPassYield.clean} of ${plural(m.merged.firstPassYield.reviewed, "reviewed ticket")} had no fix after the first review); ${m.merged.firstPassYield.unreviewed} not reviewed`,
    `${pad("outcomes")}${commands.length === 0 ? "none" : ""}`,
    ...commands.map(
      ([command, row]) =>
        `${pad("")}  ${command.padEnd(10)}${Object.entries(row)
          .map(([outcome, count]) => `${outcome} ${count}`)
          .join(", ")}`,
    ),
  ];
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
  runStats(
    process.argv.slice(2),
    process.env,
    new Date(),
    { stdout: (text) => void process.stdout.write(text), stderr: (text) => void process.stderr.write(text) },
  ).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`stats failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
      process.exitCode = 1;
    },
  );
}
