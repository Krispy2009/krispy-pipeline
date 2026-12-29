import { RUNNER_COMMANDS } from "./runner.js";
import type { UnknownRun } from "./ledger.js";
import {
  BLOCKING_KINDS,
  FAILURE_CODES,
  HANDBACK_KINDS,
  type BlockingCounts,
  type FailureCode,
  type HandbackKind,
  type RunOutcome,
  type RunRecord,
} from "./state.js";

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
 *   `merge` that failed (a refused merge hands the PR back, ADR 0010). A `merge` recorded `cancelled` is a quiet retry of a
 *   refusal that passes by itself (#114): nobody was told, so it is not a touch. `humanTouchCauses` counts those runs by
 *   why (#123), from recorded fields only: no text is ever read.
 * - A run's **cost** is corrected for a resumed session (#123). Claude Code reports a resumed session's running total, so
 *   a `build` is charged its reported cost less that of the latest earlier run on the ticket with the same `sessionId` and
 *   a known cost (its `pickup`, or an earlier `build`), never below zero. With no such run it is charged as reported. The
 *   `raw` fields are what was reported.
 * - **By model** (#137), a reviewed ticket belongs to the model of its latest `build` started before its first `review` in
 *   the window; that build may be from before the window. Model names are taken as recorded, so an alias and a full ID
 *   are two rows. A run with no model, and a ticket with no such build, go under `MODEL_NOT_RECORDED`.
 *
 * - A ticket is **merged in the window** when it has a `merge` run that went through (`done`) and started in the window
 *   (#40). Only merges the launcher made are in the ledger; a PR merged by hand is invisible here. Everything about a
 *   merged ticket (its first pickup, its cost, its reviews) is read from the whole ledger up to its merge, so a ticket
 *   planned before the window and merged inside it is counted, timed from that earlier pickup.
 *
 * Commands are matched by name and anything else passes through (to the outcomes table, nothing more), so a command
 * added later never breaks this. A record this version can't read as a run (#116: a command, outcome or failure code it
 * doesn't have) is the same: it reaches the outcomes table and the `unknownRecords` count, and no other number.
 */

const HOUR_MS = 3_600_000;
const OUTCOMES: readonly RunOutcome[] = ["done", "question", "failed", "timeout", "cancelled"];
const CLAUDE_COMMANDS: ReadonlySet<string> = new Set(RUNNER_COMMANDS);
// A `sync` (#66) is loop time like a `fix`: it is work a conflict made, and it always leads to another review.
const LOOP_COMMANDS: ReadonlySet<string> = new Set(["review", "fix", "sync"]);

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
  /**
   * What first reviews block on (#190). A ticket's first review is its earliest `review` run in the window that ended
   * `done` or has counts, so one that posted nothing isn't taken for it. `reviews` is those first reviews, `recorded`
   * the ones with counts and `notRecorded` the rest. `byKind` adds up the recorded findings, only the kinds that occur,
   * in the order of the list.
   */
  firstReviewBlocking: { reviews: number; recorded: number; notRecorded: number; byKind: BlockingCounts };
  /** Time in `review`, `fix` and `sync` runs ÷ time in all Claude runs, over runs with both timestamps. */
  loopTax: { rate: number | null; loopHours: number; totalHours: number; perTicket: TicketLoopTax[] };
  /** Tickets with a human-touch run ÷ tickets. */
  humanTouch: { touched: number; tickets: number; rate: number | null };
  /**
   * The human-touch runs by cause (#123), counting runs, not tickets. `questions` is per command string; `handbacks` is per
   * recorded kind, in the order of the list, with older records under `kind-not-recorded`. Only causes that occur are
   * listed. The reasons runs failed are in `failures`.
   */
  humanTouchCauses: {
    questions: Record<string, number>;
    handbacks: Partial<Record<HandbackKind | typeof KIND_NOT_RECORDED, number>>;
    refusedMerges: number;
  };
  /**
   * From a human-touch run's end to the start of the next run on the same ticket. It includes time queued behind other
   * tickets' runs. `open` counts touches that have no next run yet or no end time; they are not in the percentiles.
   */
  humanWait: { n: number; open: number; p50Hours: number | null; p90Hours: number | null; totalHours: number };
  /**
   * Counts per command string as found in the ledger, then per outcome. The five outcomes this version knows are always
   * there; an outcome it doesn't know (#116) is a column of its own.
   */
  outcomes: Record<string, Record<string, number>>;
  /**
   * `failed` Claude runs by the reason the runner gave (#74), in the order of the list; only codes that occur are listed.
   * `unrecorded` is the failed runs with no code: older records, and failures the runner couldn't name.
   */
  failures: { byCode: Partial<Record<FailureCode, number>>; unrecorded: number };
  cost: {
    /** Over runs that reported a cost, corrected for resumed sessions (#123). */
    totalUsd: number;
    /** The same runs as reported. */
    rawTotalUsd: number;
    /** Builds charged less than they reported. */
    correctedRuns: number;
    meanUsd: number | null;
    knownRuns: number;
    /** Claude runs with no cost on record: unknown, never counted as free. */
    unknownCostRuns: number;
    perTicket: { ticket: string; usd: number; rawUsd: number }[];
  };
  /**
   * Split by the model recorded on a run (#137). `builds` covers the tickets of `firstPassYield`, per build model.
   * `runs` is per command, then per model, over the Claude runs in the window, cost corrected as in `cost`.
   */
  byModel: { builds: Record<string, BuildModel>; runs: Record<string, Record<string, ModelRuns>> };
  /** Tickets whose merge went through in the window (#40), judged over each ticket's history up to that merge. */
  merged: {
    /** Throughput: tickets merged in the window. A ticket merged twice counts once. */
    tickets: number;
    /** Hours from a ticket's earliest `pickup` (any outcome) or `build` before the merge, to the merge. */
    leadTime: { fromPickup: LeadTime; fromBuild: LeadTime };
    /**
     * What the merged tickets' runs cost, up to each merge, corrected for resumed sessions; `rawTotalUsd` is as reported.
     * `ticketsWithCost` is the merged tickets with at least one run that reported a cost.
     */
    cost: { totalUsd: number; rawTotalUsd: number; meanPerTicketUsd: number | null; ticketsWithCost: number; unknownCostRuns: number };
    /** As `firstPassYield`, over merged tickets. One with no `review` run is `unreviewed`, left out of the rate. */
    firstPassYield: { reviewed: number; clean: number; unreviewed: number; rate: number | null };
  };
}

/** The `handbacks` key for a hand-back recorded before kinds were (#122). */
export const KIND_NOT_RECORDED = "kind-not-recorded";

/** The `byModel` key for a run with no model on record. Its space and brackets can't match `MODEL_PATTERN`. */
export const MODEL_NOT_RECORDED = "(not recorded)";

export interface BuildModel {
  reviewed: number;
  clean: number;
  rate: number | null;
  /** `review` runs per ticket, every outcome counted, as in `reviewRounds`. */
  meanRounds: number;
}

export interface ModelRuns {
  runs: number;
  knownCostRuns: number;
  /** Over the runs with a known cost. */
  totalUsd: number;
  meanUsd: number | null;
}

/** The corrected cost of each build that resumed a session with a known cost so far; other runs aren't in it. */
type CorrectedCosts = ReadonlyMap<RunRecord, number>;

/** `missing` merged tickets have no such run on record and are left out of `n` and the percentiles. */
export interface LeadTime {
  n: number;
  missing: number;
  p50Hours: number | null;
  p90Hours: number | null;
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
  /** Records in the whole ledger that this version can't read as a run (#116). Only the outcomes table counts them. */
  unknownRecords: number;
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

/** `ledger` is everything, because the run a `build` resumed may be from before the window. */
function correctedCosts(ledger: readonly RunRecord[]): CorrectedCosts {
  const corrected = new Map<RunRecord, number>();
  for (const runs of groupBy(ledger, ticketOf).values()) {
    for (const build of runs) {
      const start = startOf(build);
      if (build.command !== "build" || build.sessionId === undefined || build.costUsd === undefined || start === undefined) continue;
      const earlier = runs
        .filter((run) => run.sessionId === build.sessionId && run.costUsd !== undefined && (startOf(run) ?? start) < start)
        // Latest first; of two that started together, the larger running total is the later one.
        .sort((a, b) => (startOf(b) ?? 0) - (startOf(a) ?? 0) || (b.costUsd ?? 0) - (a.costUsd ?? 0))[0];
      if (earlier !== undefined) corrected.set(build, Math.max(0, build.costUsd - (earlier.costUsd ?? 0)));
    }
  }
  return corrected;
}

/** What a run is charged; 0 for a run with no cost, which callers count as unknown. */
const chargedUsd = (run: RunRecord, corrected: CorrectedCosts): number => corrected.get(run) ?? run.costUsd ?? 0;

/** Every metric, overall and per repo, for the runs of `ledger` that started inside `window`. */
export function computeStats(fullLedger: readonly RunRecord[], window: Window, unknownRuns: readonly UnknownRun[] = []): Stats {
  // A `remind` (#57) is a note about a plan the launcher didn't post, not part of the pipeline's work on a ticket: a
  // ticket planned and built by hand would otherwise count as a pipeline ticket, and the note could end a human wait.
  // A `reply` (#63) is the same kind of note: a refusal of a command, which must not end a human wait either.
  // A `followup` (#85) is the launcher's record of a ticket it opened, the same kind of note: it is no work on the ticket.
  const ledger = fullLedger.filter((run) => run.command !== "remind" && run.command !== "reply" && run.command !== "followup" && run.command !== "preview");
  const from = window.from.getTime();
  const to = window.to.getTime();
  const inWindow = ledger.filter((run) => {
    const at = startOf(run);
    return at !== undefined && at >= from && at <= to;
  });
  const unknownInWindow = unknownRuns.filter((run) => {
    const at = run.startedAt === undefined ? undefined : Date.parse(run.startedAt);
    return at !== undefined && at >= from && at <= to;
  });
  const corrected = correctedCosts(ledger);
  const perRepo: Record<string, Metrics> = {};
  const knownByRepo = groupBy(inWindow, (run) => run.repo);
  const unknownByRepo = groupBy(unknownInWindow, (run) => run.repo);
  const repos = [...new Set([...knownByRepo.keys(), ...unknownByRepo.keys()])].sort((a, b) => a.localeCompare(b));
  for (const repo of repos) perRepo[repo] = metricsFor(knownByRepo.get(repo) ?? [], ledger, unknownByRepo.get(repo) ?? [], corrected);
  return {
    window: { from: window.from.toISOString(), to: window.to.toISOString() },
    undated: ledger.filter((run) => run.startedAt === undefined).length,
    unknownRecords: unknownRuns.length,
    overall: metricsFor(inWindow, ledger, unknownInWindow, corrected),
    perRepo,
  };
}

/** `runs` are in the window; `ledger` is everything, which the human-wait lookup needs to find the run after a touch. */
function metricsFor(
  runs: readonly RunRecord[],
  ledger: readonly RunRecord[],
  unknownRuns: readonly UnknownRun[],
  corrected: CorrectedCosts,
): Metrics {
  const byTicket = groupBy(runs, ticketOf);
  return {
    tickets: byTicket.size,
    reviewRounds: reviewRounds(byTicket),
    firstPassYield: firstPassYield(byTicket),
    firstReviewBlocking: firstReviewBlocking(byTicket),
    loopTax: loopTax(byTicket),
    humanTouch: humanTouch(byTicket),
    humanTouchCauses: humanTouchCauses(runs),
    humanWait: humanWait(runs, ledger),
    outcomes: outcomes(runs, unknownRuns),
    failures: failures(runs),
    cost: cost(runs, corrected),
    byModel: { builds: buildModels(byTicket, ledger), runs: modelRuns(runs, corrected) },
    merged: merged(runs, ledger, corrected),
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

/** Whether a ticket's runs have no `fix` after the first `review`; `undefined` when it has no `review` run. */
function cleanAfterFirstReview(runs: readonly RunRecord[]): boolean | undefined {
  const firstReview = Math.min(
    ...runs.filter((run) => run.command === "review").map((run) => startOf(run) ?? Number.POSITIVE_INFINITY),
  );
  if (firstReview === Number.POSITIVE_INFINITY) return undefined;
  return !runs.some((run) => run.command === "fix" && (startOf(run) ?? 0) > firstReview);
}

function firstPassYield(byTicket: ReadonlyMap<string, readonly RunRecord[]>): Metrics["firstPassYield"] {
  let reviewed = 0;
  let clean = 0;
  for (const runs of byTicket.values()) {
    const result = cleanAfterFirstReview(runs);
    if (result === undefined) continue;
    reviewed++;
    if (result) clean++;
  }
  return { reviewed, clean, rate: ratio(clean, reviewed) };
}

function firstReviewBlocking(byTicket: ReadonlyMap<string, readonly RunRecord[]>): Metrics["firstReviewBlocking"] {
  const firsts: RunRecord[] = [];
  for (const runs of byTicket.values()) {
    const first = runs
      .filter((run) => run.command === "review" && (run.outcome === "done" || run.blocking !== undefined))
      .sort((a, b) => (startOf(a) ?? 0) - (startOf(b) ?? 0))[0];
    if (first !== undefined) firsts.push(first);
  }
  const recorded = firsts.flatMap((run) => (run.blocking === undefined ? [] : [run.blocking]));
  const byKind: BlockingCounts = {};
  for (const kind of BLOCKING_KINDS) {
    const count = sum(recorded.map((counts) => counts[kind] ?? 0));
    if (count > 0) byKind[kind] = count;
  }
  return { reviews: firsts.length, recorded: recorded.length, notRecorded: firsts.length - recorded.length, byKind };
}

/** Alphabetical, with the runs that have no model last. */
function byModelName<T>(groups: ReadonlyMap<string, T>): [string, T][] {
  const rank = (name: string): number => (name === MODEL_NOT_RECORDED ? 1 : 0);
  return [...groups].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
}

// Built with `Map` and `Object.fromEntries`: `constructor` is a valid model name, and `table[name] ??=` would find it
// on the prototype.
function buildModels(byTicket: ReadonlyMap<string, readonly RunRecord[]>, ledger: readonly RunRecord[]): Record<string, BuildModel> {
  const history = groupBy(ledger, ticketOf);
  const tickets: { model: string; clean: boolean; rounds: number }[] = [];
  for (const [ticket, runs] of byTicket) {
    const clean = cleanAfterFirstReview(runs);
    if (clean === undefined) continue;
    const reviews = runs.filter((run) => run.command === "review");
    const firstReview = Math.min(...reviews.map((run) => startOf(run) ?? Number.POSITIVE_INFINITY));
    const build = (history.get(ticket) ?? [])
      .filter((run) => run.command === "build" && (startOf(run) ?? Number.POSITIVE_INFINITY) < firstReview)
      .sort((a, b) => (startOf(b) ?? 0) - (startOf(a) ?? 0))[0];
    tickets.push({ model: build?.model ?? MODEL_NOT_RECORDED, clean, rounds: reviews.length });
  }
  return Object.fromEntries(
    byModelName(groupBy(tickets, (t) => t.model)).map(([model, list]) => {
      const clean = list.filter((t) => t.clean).length;
      const meanRounds = sum(list.map((t) => t.rounds)) / list.length;
      return [model, { reviewed: list.length, clean, rate: ratio(clean, list.length), meanRounds }];
    }),
  );
}

function modelRuns(runs: readonly RunRecord[], corrected: CorrectedCosts): Record<string, Record<string, ModelRuns>> {
  const byCommand = groupBy(runs.filter(isClaudeRun), (run) => run.command);
  return Object.fromEntries(
    RUNNER_COMMANDS.filter((command) => byCommand.has(command)).map((command) => {
      const models = byModelName(groupBy(byCommand.get(command) ?? [], (run) => run.model ?? MODEL_NOT_RECORDED));
      const rows = models.map(([model, list]) => {
        const known = list.filter((run) => run.costUsd !== undefined);
        const totalUsd = sum(known.map((run) => chargedUsd(run, corrected)));
        const meanUsd = known.length === 0 ? null : totalUsd / known.length;
        return [model, { runs: list.length, knownCostRuns: known.length, totalUsd, meanUsd }] as const;
      });
      return [command, Object.fromEntries(rows)];
    }),
  );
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

function humanTouchCauses(runs: readonly RunRecord[]): Metrics["humanTouchCauses"] {
  const touches = runs.filter(isHumanTouch);
  const questions: Record<string, number> = {};
  for (const run of touches.filter((t) => t.outcome === "question").sort((a, b) => a.command.localeCompare(b.command))) {
    questions[run.command] = (questions[run.command] ?? 0) + 1;
  }
  const kinds = touches.filter((t) => t.command === "handback").map((t) => t.handback?.kind ?? KIND_NOT_RECORDED);
  const handbacks: Metrics["humanTouchCauses"]["handbacks"] = {};
  for (const kind of [...HANDBACK_KINDS, KIND_NOT_RECORDED] as const) {
    const count = kinds.filter((k) => k === kind).length;
    if (count > 0) handbacks[kind] = count;
  }
  const refusedMerges = touches.filter((t) => t.command === "merge" && t.outcome === "failed").length;
  return { questions, handbacks, refusedMerges };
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

function outcomes(runs: readonly RunRecord[], unknownRuns: readonly UnknownRun[]): Metrics["outcomes"] {
  const table: Metrics["outcomes"] = {};
  for (const run of [...runs, ...unknownRuns].sort((a, b) => a.command.localeCompare(b.command))) {
    const row = (table[run.command] ??= Object.fromEntries(OUTCOMES.map((outcome) => [outcome, 0])));
    row[run.outcome] = (row[run.outcome] ?? 0) + 1;
  }
  return table;
}

function failures(runs: readonly RunRecord[]): Metrics["failures"] {
  const failed = runs.filter((run) => isClaudeRun(run) && run.outcome === "failed");
  // A run that hit the usage limit is recorded `cancelled` with its code kept (#109), and still counts under it.
  const limited = runs.filter((run) => isClaudeRun(run) && run.outcome === "cancelled" && run.failureCode === "usage-limit");
  const byCode: Metrics["failures"]["byCode"] = {};
  for (const code of FAILURE_CODES) {
    const count = [...failed, ...limited].filter((run) => run.failureCode === code).length;
    if (count > 0) byCode[code] = count;
  }
  return { byCode, unrecorded: failed.filter((run) => run.failureCode === undefined).length };
}

function cost(runs: readonly RunRecord[], corrected: CorrectedCosts): Metrics["cost"] {
  const known = runs.filter((run) => run.costUsd !== undefined);
  const totalUsd = sum(known.map((run) => chargedUsd(run, corrected)));
  const perTicket = [...groupBy(known, ticketOf)].map(([ticket, ticketRuns]) => ({
    ticket,
    usd: sum(ticketRuns.map((run) => chargedUsd(run, corrected))),
    rawUsd: sum(ticketRuns.map((run) => run.costUsd ?? 0)),
  }));
  return {
    totalUsd,
    rawTotalUsd: sum(known.map((run) => run.costUsd ?? 0)),
    correctedRuns: known.filter((run) => chargedUsd(run, corrected) < (run.costUsd ?? 0)).length,
    meanUsd: known.length === 0 ? null : totalUsd / known.length,
    knownRuns: known.length,
    unknownCostRuns: runs.filter((run) => isClaudeRun(run) && run.costUsd === undefined).length,
    perTicket: perTicket.sort((a, b) => b.usd - a.usd || a.ticket.localeCompare(b.ticket)),
  };
}

/**
 * `runs` are in the window and say which tickets merged in it; `ledger` is everything, because a merged ticket's
 * pickup, build, cost and reviews may be from before the window. Only runs that started at or before the ticket's
 * (first) merge in the window count for it, so a re-plan or a later fix on a merged ticket's issue is not part of it.
 * Runs from before an earlier merge that went through (the issue was reopened) belong to that earlier cycle and don't
 * count either.
 */
function merged(runs: readonly RunRecord[], ledger: readonly RunRecord[], corrected: CorrectedCosts): Metrics["merged"] {
  const mergedAt = new Map<string, number>();
  for (const run of runs) {
    const at = startOf(run);
    if (run.command !== "merge" || run.outcome !== "done" || at === undefined) continue;
    const ticket = ticketOf(run);
    const first = mergedAt.get(ticket);
    if (first === undefined || at < first) mergedAt.set(ticket, at);
  }

  const history = groupBy(ledger, ticketOf);
  const fromPickup: number[] = [];
  const fromBuild: number[] = [];
  let costUsd = 0;
  let rawCostUsd = 0;
  let ticketsWithCost = 0;
  let unknownCostRuns = 0;
  let reviewed = 0;
  let clean = 0;
  let unreviewed = 0;
  for (const [ticket, mergeMs] of mergedAt) {
    const all = history.get(ticket) ?? [];
    // An issue that was merged, then reopened and merged again, has two cycles: the later merge owns only the runs
    // after the earlier one that went through. A refused merge isn't a boundary, since the PR was still open.
    const earlierMerges = all
      .filter((run) => run.command === "merge" && run.outcome === "done")
      .map((run) => startOf(run) ?? Number.POSITIVE_INFINITY)
      .filter((start) => start < mergeMs);
    const cycleStart = earlierMerges.length === 0 ? Number.NEGATIVE_INFINITY : Math.max(...earlierMerges);
    const upToMerge = all.filter((run) => {
      const start = startOf(run) ?? Number.POSITIVE_INFINITY;
      return start > cycleStart && start <= mergeMs;
    });
    const earliest = (command: string): number | undefined => {
      const starts = upToMerge.filter((run) => run.command === command).map((run) => startOf(run) ?? Number.POSITIVE_INFINITY);
      return starts.length === 0 ? undefined : Math.min(...starts);
    };
    const pickup = earliest("pickup");
    const build = earliest("build");
    if (pickup !== undefined) fromPickup.push(Math.max(0, mergeMs - pickup) / HOUR_MS);
    if (build !== undefined) fromBuild.push(Math.max(0, mergeMs - build) / HOUR_MS);

    const known = upToMerge.filter((run) => run.costUsd !== undefined);
    if (known.length > 0) ticketsWithCost++;
    costUsd += sum(known.map((run) => chargedUsd(run, corrected)));
    rawCostUsd += sum(known.map((run) => run.costUsd ?? 0));
    unknownCostRuns += upToMerge.filter((run) => isClaudeRun(run) && run.costUsd === undefined).length;

    const result = cleanAfterFirstReview(upToMerge);
    if (result === undefined) unreviewed++;
    else {
      reviewed++;
      if (result) clean++;
    }
  }

  const leadTime = (hoursList: readonly number[]): LeadTime => ({
    n: hoursList.length,
    missing: mergedAt.size - hoursList.length,
    p50Hours: percentile(hoursList, 0.5),
    p90Hours: percentile(hoursList, 0.9),
  });
  return {
    tickets: mergedAt.size,
    leadTime: { fromPickup: leadTime(fromPickup), fromBuild: leadTime(fromBuild) },
    cost: { totalUsd: costUsd, rawTotalUsd: rawCostUsd, meanPerTicketUsd: ticketsWithCost === 0 ? null : costUsd / ticketsWithCost, ticketsWithCost, unknownCostRuns },
    firstPassYield: { reviewed, clean, unreviewed, rate: ratio(clean, reviewed) },
  };
}
