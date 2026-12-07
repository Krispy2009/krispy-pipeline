import { RUNNER_COMMANDS } from "./runner.js";
import type { RunOutcome, RunRecord } from "./state.js";

/**
 * Metrics over the run ledger (#39). Pure functions of `RunRecord[]` and a time window: no I/O, no clock, no GitHub.
 * `stats.ts` reads the ledger and prints what this returns.
 *
 * Words used below:
 * - A **ticket** is `repo#issue`.
 * - A run is **in the window** when its `startedAt` is, both ends included. A run with no `startedAt` can't be placed,
 *   so it is counted in `undated` and left out of everything else.
 * - A **Claude run** is a record whose command a `Runner` carries out (`RUNNER_COMMANDS`). The launcher's own records
 *   (`handback`, `merge`, and a legacy `ready`) are not Claude runs: they cost nothing and take no time worth counting.
 * - A **human-touch run** is one that put the ticket in a person's hands: a `question` outcome, any `handback`, or a
 *   `merge` that failed (a refused merge hands the PR back, ADR 0010).
 *
 * Commands are matched by name and anything else passes through (to the outcomes table, nothing more), so a command
 * added later never breaks this and #40 can add merge metrics as one more function over the same input.
 */

const HOUR_MS = 3_600_000;
const OUTCOMES: readonly RunOutcome[] = ["done", "question", "failed", "timeout", "cancelled"];
const CLAUDE_COMMANDS: ReadonlySet<string> = new Set(RUNNER_COMMANDS);
const LOOP_COMMANDS: ReadonlySet<string> = new Set(["review", "fix"]);

export interface Window {
  from: Date;
  to: Date;
}

export interface Metrics {
  /** Distinct tickets with at least one run in the window. */
  tickets: number;
  /** `review` runs per ticket that has at least one, every outcome counted. `distribution` maps a round count to tickets. */
  reviewRounds: { tickets: number; mean: number | null; max: number | null; distribution: Record<string, number> };
  /** Among tickets with a `review` run, the share with no `fix` run after their first `review`. */
  firstPassYield: { reviewed: number; clean: number; rate: number | null };
  /** Time in `review` and `fix` runs ÷ time in all Claude runs, over runs with both timestamps. */
  loopTax: { rate: number | null; loopHours: number; totalHours: number; perTicket: TicketLoopTax[] };
  /** Tickets with a human-touch run ÷ tickets. */
  humanTouch: { touched: number; tickets: number; rate: number | null };
  /**
   * From a human-touch run's end to the start of the next run on the same ticket. It includes time queued behind other
   * tickets' runs. `open` counts touches that have no next run yet or no end time; they are not in the percentiles.
   */
  humanWait: { n: number; open: number; p50Hours: number | null; p90Hours: number | null; totalHours: number };
  /** Counts per command string as found in the ledger, then per outcome. */
  outcomes: Record<string, Record<RunOutcome, number>>;
  cost: {
    /** Over runs that reported a cost. */
    totalUsd: number;
    meanUsd: number | null;
    knownRuns: number;
    /** Claude runs with no cost on record: unknown, never counted as free. */
    unknownCostRuns: number;
    perTicket: { ticket: string; usd: number }[];
  };
}

export interface TicketLoopTax {
  ticket: string;
  rate: number | null;
  loopHours: number;
  totalHours: number;
}

export interface Stats {
  window: { from: string; to: string };
  /** Runs in the whole ledger with no `startedAt`. They are in no number below. */
  undated: number;
  overall: Metrics;
  perRepo: Record<string, Metrics>;
}

/**
 * Nearest-rank percentile: the value at rank ⌈q·n⌉ of the sorted values (rank 1 for q = 0). No values gives `null` and
 * one value gives that value. `q` is between 0 and 1.
 */
export function percentile(values: readonly number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(q * sorted.length)));
  return sorted[rank - 1] ?? null;
}

const ticketOf = (run: RunRecord): string => `${run.repo}#${run.issue}`;
const startOf = (run: RunRecord): number | undefined => (run.startedAt === undefined ? undefined : Date.parse(run.startedAt));
const endOf = (run: RunRecord): number | undefined => (run.finishedAt === undefined ? undefined : Date.parse(run.finishedAt));
const isClaudeRun = (run: RunRecord): boolean => CLAUDE_COMMANDS.has(run.command);

/** A run that put its ticket in a person's hands. */
export function isHumanTouch(run: RunRecord): boolean {
  return run.outcome === "question" || run.command === "handback" || (run.command === "merge" && run.outcome === "failed");
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const name = key(item);
    const list = groups.get(name);
    if (list === undefined) groups.set(name, [item]);
    else list.push(item);
  }
  return groups;
}

const ratio = (part: number, whole: number): number | null => (whole === 0 ? null : part / whole);
const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

/** Every metric, overall and per repo, for the runs of `ledger` that started inside `window`. */
export function computeStats(ledger: readonly RunRecord[], window: Window): Stats {
  const from = window.from.getTime();
  const to = window.to.getTime();
  const inWindow = ledger.filter((run) => {
    const at = startOf(run);
    return at !== undefined && at >= from && at <= to;
  });
  const perRepo: Record<string, Metrics> = {};
  const repos = [...groupBy(inWindow, (run) => run.repo)].sort(([a], [b]) => a.localeCompare(b));
  for (const [repo, runs] of repos) perRepo[repo] = metricsFor(runs, ledger);
  return {
    window: { from: window.from.toISOString(), to: window.to.toISOString() },
    undated: ledger.filter((run) => run.startedAt === undefined).length,
    overall: metricsFor(inWindow, ledger),
    perRepo,
  };
}

/** `runs` are in the window; `ledger` is everything, which the human-wait lookup needs to find the run after a touch. */
function metricsFor(runs: readonly RunRecord[], ledger: readonly RunRecord[]): Metrics {
  const byTicket = groupBy(runs, ticketOf);
  return {
    tickets: byTicket.size,
    reviewRounds: reviewRounds(byTicket),
    firstPassYield: firstPassYield(byTicket),
    loopTax: loopTax(byTicket),
    humanTouch: humanTouch(byTicket),
    humanWait: humanWait(runs, ledger),
    outcomes: outcomes(runs),
    cost: cost(runs),
  };
}

function reviewRounds(byTicket: ReadonlyMap<string, readonly RunRecord[]>): Metrics["reviewRounds"] {
  const rounds = [...byTicket.values()]
    .map((runs) => runs.filter((run) => run.command === "review").length)
    .filter((count) => count > 0);
  const distribution: Record<string, number> = {};
  for (const count of [...rounds].sort((a, b) => a - b)) distribution[String(count)] = (distribution[String(count)] ?? 0) + 1;
  return {
    tickets: rounds.length,
    mean: rounds.length === 0 ? null : sum(rounds) / rounds.length,
    max: rounds.length === 0 ? null : Math.max(...rounds),
    distribution,
  };
}

function firstPassYield(byTicket: ReadonlyMap<string, readonly RunRecord[]>): Metrics["firstPassYield"] {
  let reviewed = 0;
  let clean = 0;
  for (const runs of byTicket.values()) {
    const firstReview = Math.min(
      ...runs.filter((run) => run.command === "review").map((run) => startOf(run) ?? Number.POSITIVE_INFINITY),
    );
    if (firstReview === Number.POSITIVE_INFINITY) continue;
    reviewed++;
    if (!runs.some((run) => run.command === "fix" && (startOf(run) ?? 0) > firstReview)) clean++;
  }
  return { reviewed, clean, rate: ratio(clean, reviewed) };
}

/** The time a run took, from both timestamps, or undefined when it has only one. */
function durationMs(run: RunRecord): number | undefined {
  const start = startOf(run);
  const end = endOf(run);
  return start === undefined || end === undefined ? undefined : Math.max(0, end - start);
}

function loopTax(byTicket: ReadonlyMap<string, readonly RunRecord[]>): Metrics["loopTax"] {
  const perTicket: TicketLoopTax[] = [];
  let loopMs = 0;
  let totalMs = 0;
  for (const [ticket, runs] of byTicket) {
    let ticketLoop = 0;
    let ticketTotal = 0;
    for (const run of runs) {
      const took = isClaudeRun(run) ? durationMs(run) : undefined;
      if (took === undefined) continue;
      ticketTotal += took;
      if (LOOP_COMMANDS.has(run.command)) ticketLoop += took;
    }
    loopMs += ticketLoop;
    totalMs += ticketTotal;
    perTicket.push({ ticket, rate: ratio(ticketLoop, ticketTotal), loopHours: ticketLoop / HOUR_MS, totalHours: ticketTotal / HOUR_MS });
  }
  // Worst first; a ticket with no measurable time has no rate and goes last. Ties keep a stable order by ticket.
  perTicket.sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1) || a.ticket.localeCompare(b.ticket));
  return { rate: ratio(loopMs, totalMs), loopHours: loopMs / HOUR_MS, totalHours: totalMs / HOUR_MS, perTicket };
}

function humanTouch(byTicket: ReadonlyMap<string, readonly RunRecord[]>): Metrics["humanTouch"] {
  const touched = [...byTicket.values()].filter((runs) => runs.some(isHumanTouch)).length;
  return { touched, tickets: byTicket.size, rate: ratio(touched, byTicket.size) };
}

function humanWait(runs: readonly RunRecord[], ledger: readonly RunRecord[]): Metrics["humanWait"] {
  const byTicket = groupBy(ledger, ticketOf);
  const waits: number[] = [];
  let open = 0;
  for (const touch of runs.filter(isHumanTouch)) {
    const end = endOf(touch);
    const next =
      end === undefined
        ? undefined
        : (byTicket.get(ticketOf(touch)) ?? [])
            .filter((run) => run !== touch && (startOf(run) ?? Number.NEGATIVE_INFINITY) >= end)
            .sort((a, b) => (startOf(a) ?? 0) - (startOf(b) ?? 0))[0];
    const resumed = next === undefined ? undefined : startOf(next);
    if (end === undefined || resumed === undefined) open++;
    else waits.push(Math.max(0, resumed - end) / HOUR_MS);
  }
  return { n: waits.length, open, p50Hours: percentile(waits, 0.5), p90Hours: percentile(waits, 0.9), totalHours: sum(waits) };
}

function outcomes(runs: readonly RunRecord[]): Metrics["outcomes"] {
  const table: Metrics["outcomes"] = {};
  for (const run of [...runs].sort((a, b) => a.command.localeCompare(b.command))) {
    const row = (table[run.command] ??= Object.fromEntries(OUTCOMES.map((outcome) => [outcome, 0])) as Record<RunOutcome, number>);
    row[run.outcome]++;
  }
  return table;
}

function cost(runs: readonly RunRecord[]): Metrics["cost"] {
  const known = runs.filter((run) => run.costUsd !== undefined);
  const perTicket = new Map<string, number>();
  for (const run of known) perTicket.set(ticketOf(run), (perTicket.get(ticketOf(run)) ?? 0) + (run.costUsd ?? 0));
  const totalUsd = sum(known.map((run) => run.costUsd ?? 0));
  return {
    totalUsd,
    meanUsd: known.length === 0 ? null : totalUsd / known.length,
    knownRuns: known.length,
    unknownCostRuns: runs.filter((run) => isClaudeRun(run) && run.costUsd === undefined).length,
    perTicket: [...perTicket].map(([ticket, usd]) => ({ ticket, usd })).sort((a, b) => b.usd - a.usd || a.ticket.localeCompare(b.ticket)),
  };
}
