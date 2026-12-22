import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { activePath, ActiveStoreError, createActiveStore, type UnknownClaim } from "./active.js";
import { mayPassOnRetry } from "./auto-retry.js";
import { createLedger, LedgerError, ledgerPath, type UnknownRun } from "./ledger.js";
import type { Claim, HandbackKind, RunCommand, RunOutcome, RunRecord } from "./state.js";

/**
 * `pnpm status` (#120): prints what every open ticket is doing now, from `runs.json` and `active.json` and nothing else:
 * no GitHub calls, no config, and it writes neither file. Output goes to stdout only, and it names real repos, so it is
 * never written into this repo (ADR 0002).
 *
 * It knows only what the launcher wrote down. A PR merged by hand, a closed issue or a `/stop` isn't in these files.
 *
 * Imports are kept to the two stores, the retry rule and node built-ins; a test checks that nothing reachable from here can touch the
 * network or a token.
 */

const DAY_MS = 86_400_000;
const WINDOW_DAYS = 30;

export const USAGE = "usage: pnpm -s status [--all] [--json]";

export type StatusGroup = "waiting" | "running" | "queued";
export type TicketStateName = "plan to approve" | "question" | "handed back" | "running" | "queued" | "second try" | "idle";

export interface TicketStatus {
  repo: string;
  issue: number;
  group: StatusGroup;
  state: TicketStateName;
  /** The step the state is about. A hand-back has none. */
  step?: RunCommand;
  /** The latest step's outcome. A claim has none yet. */
  outcome?: RunOutcome;
  /** What a hand-back was about. A record from before #122 has none. */
  kind?: HandbackKind | "merge-refused";
  /** When the ticket got into this state, when a time is on record. */
  since?: string;
}

export interface Status {
  generatedAt: string;
  /** The time of the newest record or claim, or `null` when there is none. */
  newestAt: string | null;
  /** Records and claims this version doesn't know (#116). The launcher leaves their tickets alone. */
  unknown: { count: number; tickets: string[] };
  tickets: TicketStatus[];
}

/** The launcher's own notes: nothing a ticket is doing, so they change neither its state nor its age. */
const NOTES: ReadonlySet<RunCommand> = new Set(["remind", "reply", "followup", "preview"]);

const GROUPS: readonly StatusGroup[] = ["waiting", "running", "queued"];

const ticketOf = (item: { repo: string; issue: number }): string => `${item.repo}#${item.issue}`;
const timeOfRun = (run: RunRecord): string | undefined => run.finishedAt ?? run.startedAt;
const timeOfClaim = (claim: Claim): string => (claim.state === "running" ? (claim.startedAt ?? claim.queuedAt) : claim.queuedAt);

function fromClaim(claim: Claim): TicketStatus {
  return {
    repo: claim.repo,
    issue: claim.issue,
    group: claim.state === "running" ? "running" : "queued",
    state: claim.state,
    step: claim.command,
    since: timeOfClaim(claim),
  };
}

/** A failed step the launcher still holds the claim of, to try it once more by itself (#110). */
function fromOwed(run: RunRecord): TicketStatus {
  const since = timeOfRun(run);
  const step = { step: run.command, outcome: run.outcome, ...(since === undefined ? {} : { since }) };
  return { repo: run.repo, issue: run.issue, group: "queued", state: "second try", ...step };
}

/** The state of a ticket with no step in progress, from its latest record. `undefined` for a merged ticket. */
function fromRecord(run: RunRecord): TicketStatus | undefined {
  if (run.command === "merge" && run.outcome === "done") return undefined;
  const since = timeOfRun(run);
  const base = { repo: run.repo, issue: run.issue, ...(since === undefined ? {} : { since }) };
  const waiting = { ...base, group: "waiting" as const };
  if (run.command === "handback") {
    const kind = run.handback?.kind;
    return { ...waiting, state: "handed back", outcome: run.outcome, ...(kind === undefined ? {} : { kind }) };
  }
  const step = { step: run.command, outcome: run.outcome };
  // A refused merge is a hand-back to a person, though the launcher records no `handback` for it.
  if (run.command === "merge" && run.outcome === "failed") return { ...waiting, ...step, state: "handed back", kind: "merge-refused" };
  if (run.outcome === "question") return { ...waiting, ...step, state: "question" };
  if (run.command === "pickup" && run.outcome === "done") return { ...waiting, ...step, state: "plan to approve" };
  return { ...base, ...step, group: "queued", state: "idle" };
}

/** Longest wait first, and a ticket with no time on record last. */
function byWait(a: TicketStatus, b: TicketStatus): number {
  const at = (ticket: TicketStatus): number => (ticket.since === undefined ? Number.POSITIVE_INFINITY : Date.parse(ticket.since));
  const difference = at(a) - at(b);
  if (difference !== 0 && !Number.isNaN(difference)) return difference;
  return a.repo.localeCompare(b.repo) || a.issue - b.issue;
}

/**
 * One entry per open ticket. A step in progress wins over the ledger. Without `all`, a ticket with no step in progress is
 * listed only when its latest record is at most 30 days old.
 */
export function computeTickets(runs: readonly RunRecord[], claims: readonly Claim[], now: Date, all: boolean): TicketStatus[] {
  // A claim whose run is recorded is finished work the launcher hasn't removed yet, unless the run failed in a way that
  // is still owed a second try (the rules `recover.ts` uses).
  const recorded = new Map(runs.filter((run) => run.outcome !== "cancelled").map((run) => [run.runId, run]));
  const active = new Map<string, Claim>();
  const owed = new Map<string, RunRecord>();
  for (const claim of claims) {
    const ended = recorded.get(claim.runId);
    if (ended !== undefined) {
      if (ended.outcome === "failed" && ended.autoRetry !== true && mayPassOnRetry(ended.failureCode)) owed.set(ticketOf(claim), ended);
      continue;
    }
    const held = active.get(ticketOf(claim));
    if (held === undefined || (held.state !== "running" && claim.state === "running")) active.set(ticketOf(claim), claim);
  }

  const latest = new Map<string, RunRecord>();
  for (const run of runs) if (!NOTES.has(run.command)) latest.set(ticketOf(run), run);

  const tickets = [...active.values()].map(fromClaim);
  for (const [ticket, run] of owed) if (!active.has(ticket)) tickets.push(fromOwed(run));
  const oldest = now.getTime() - WINDOW_DAYS * DAY_MS;
  for (const [ticket, run] of latest) {
    if (active.has(ticket) || owed.has(ticket)) continue;
    const entry = fromRecord(run);
    if (entry === undefined) continue;
    if (all || (entry.since !== undefined && Date.parse(entry.since) >= oldest)) tickets.push(entry);
  }
  return tickets.sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) || byWait(a, b));
}

export function computeStatus(
  ledger: { runs: readonly RunRecord[]; unknown: readonly UnknownRun[] },
  active: { claims: readonly Claim[]; unknown: readonly UnknownClaim[] },
  now: Date,
  all: boolean,
): Status {
  const times = [...ledger.runs.map(timeOfRun), ...active.claims.map(timeOfClaim)].filter((time) => time !== undefined);
  const newest = times.reduce<string | undefined>((best, time) => (best === undefined || Date.parse(time) > Date.parse(best) ? time : best), undefined);
  const unknown = [...ledger.unknown, ...active.unknown];
  return {
    generatedAt: now.toISOString(),
    newestAt: newest ?? null,
    unknown: { count: unknown.length, tickets: [...new Set(unknown.map(ticketOf))].sort((a, b) => a.localeCompare(b)) },
    tickets: computeTickets(ledger.runs, active.claims, now, all),
  };
}

// ---- Plain text ----

const HEADINGS: Readonly<Record<StatusGroup, string>> = { waiting: "WAITING FOR YOU", running: "RUNNING", queued: "QUEUED / IDLE" };

function age(since: string | undefined, now: string): string {
  if (since === undefined) return "unknown";
  const minutes = Math.max(0, Math.floor((Date.parse(now) - Date.parse(since)) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (24 * 60))}d`;
}

function label(ticket: TicketStatus): string {
  switch (ticket.state) {
    case "plan to approve":
      return ticket.state;
    case "question":
      return `question (${ticket.step})`;
    case "handed back":
      return ticket.kind === undefined ? ticket.state : `handed back: ${ticket.kind}`;
    case "running":
      return `${ticket.step}`;
    case "queued":
      return `${ticket.step} queued`;
    case "second try":
      return `${ticket.step} failed, second try owed`;
    case "idle":
      return `idle, ${ticket.step} ${ticket.outcome}`;
  }
}

/** The repo's name without its owner, unless two listed repos share that name. */
function projectNames(tickets: readonly TicketStatus[]): (repo: string) => string {
  const short = (repo: string): string => repo.slice(repo.indexOf("/") + 1);
  const repos = [...new Set(tickets.map((ticket) => ticket.repo))];
  return (repo) => (repos.filter((other) => short(other) === short(repo)).length > 1 ? repo : short(repo));
}

export function render(status: Status): string {
  const name = projectNames(status.tickets);
  const rows = status.tickets.map((ticket) => ({
    group: ticket.group,
    who: `${name(ticket.repo)} #${ticket.issue}`,
    what: label(ticket),
    since: age(ticket.since, status.generatedAt),
  }));
  const widest = (values: readonly string[]): number => Math.max(0, ...values.map((value) => value.length));
  const who = widest(rows.map((row) => row.who));
  const what = widest(rows.map((row) => row.what));

  const lines: string[] = [];
  for (const group of GROUPS) {
    const found = rows.filter((row) => row.group === group);
    if (found.length === 0) continue;
    lines.push(HEADINGS[group], ...found.map((row) => `  ${row.who.padEnd(who)}  ${row.what.padEnd(what)}  ${row.since}`), "");
  }
  if (rows.length === 0) lines.push("No open tickets", "");
  lines.push(
    status.newestAt === null
      ? "No runs or claims on record"
      : `Newest information is ${age(status.newestAt, status.generatedAt)} old, from the launcher's own files`,
  );
  const { count, tickets } = status.unknown;
  if (count > 0) {
    lines.push(`${count} record(s) or claim(s) this version doesn't know, on ${tickets.join(", ")}: the launcher leaves those tickets alone`);
  }
  return `${lines.join("\n")}\n`;
}

// ---- Command ----

export interface StatusOptions {
  all: boolean;
  json: boolean;
}

/** Reads `--all` and `--json`. Anything else is an error message, not a guess. */
export function parseArgs(argv: readonly string[]): StatusOptions | { error: string } {
  const options = { all: false, json: false };
  for (const arg of argv) {
    if (arg === "--all") options.all = true;
    else if (arg === "--json") options.json = true;
    else return { error: `unknown argument ${JSON.stringify(arg.slice(0, 40))}` };
  }
  return options;
}

export interface StatusIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

/** Returns the exit code: 0 printed, 1 a state file couldn't be read, 2 bad arguments. */
export async function runStatus(argv: readonly string[], env: NodeJS.ProcessEnv, now: Date, io: StatusIo): Promise<number> {
  const options = parseArgs(argv);
  if ("error" in options) {
    io.stderr(`${options.error}\n${USAGE}\n`);
    return 2;
  }
  let status: Status;
  try {
    // The claims first: the launcher writes a run's record before it removes the claim, so in this order a step that
    // finishes in between is still seen.
    const active = await createActiveStore(activePath(env)).listAll();
    const ledger = await createLedger(ledgerPath(env)).loadAll();
    status = computeStatus(ledger, active, now, options.all);
  } catch (error) {
    if (!(error instanceof LedgerError) && !(error instanceof ActiveStoreError)) throw error;
    io.stderr(`${error.message}\n`);
    return 1;
  }
  io.stdout(options.json ? `${JSON.stringify(status)}\n` : render(status));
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
  runStatus(
    process.argv.slice(2),
    process.env,
    new Date(),
    { stdout: (text) => void process.stdout.write(text), stderr: (text) => void process.stderr.write(text) },
  ).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`status failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
      process.exitCode = 1;
    },
  );
}
