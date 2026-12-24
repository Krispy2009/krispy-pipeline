import { DIGEST_MARKER } from "./digest-marker.js";
import { stripControl } from "./github/errors.js";
import { fencedLines } from "./markers.js";
import type { Claim, HandbackKind, RunCommand, RunOutcome, RunRecord } from "./state.js";
import { computeTickets, type TicketStatus } from "./status.js";

/**
 * The page of a project's digest issue (#175, ADR 0019). Pure: no I/O. `planDigest()` says what goes on it from the
 * launcher's own records, the updater reads the titles and PR texts for that, and `renderDigest()` writes the body.
 *
 * Titles and PR texts are untrusted (ADR 0003). Every one goes through `plainText()`, and nothing on the page is ever
 * read back for a decision. The page holds no ages and no "updated at", so it only changes when something happened.
 */

export { DIGEST_MARKER, isDigestBody } from "./digest-marker.js";

export const DIGEST_TITLE = "🗞️ Pipeline digest";

export const WINDOW_DAYS = 7;
/** Lines per group, which keeps the body well under GitHub's size limit. */
export const MAX_LINES = 30;
const MAX_TITLE = 120;
const MAX_SUMMARY = 200;
const DAY_MS = 86_400_000;

/** The steps that are worth a look when they fail. The launcher's own notes aren't. */
const RUN_STEPS: ReadonlySet<RunCommand> = new Set(["pickup", "build", "review", "fix", "sync"]);

export interface DigestMerge {
  issue: number;
  at: string;
  /** The merge commit, which is how the PR is found again. A record without one has no PR text. */
  commitSha?: string;
  /** Its plan was approved by the auto-approval label (#177). */
  auto?: true;
}

export interface DigestFailure {
  issue: number;
  step: RunCommand;
  outcome: RunOutcome;
  at: string;
}

export interface DigestPlan {
  repo: string;
  /** Open tickets, longest wait first, each with the PR a hand-back was about. */
  tickets: (TicketStatus & { pr?: number; auto?: true })[];
  /** Newest first. */
  merged: DigestMerge[];
  /** Newest first. */
  failed: DigestFailure[];
  /** Merged tickets whose open findings went to another ticket. */
  moved: { issue: number; followUp: number }[];
}

/** What the tracker said about a ticket. A part that couldn't be read is absent. */
export interface TicketFacts {
  title?: string;
  open?: boolean;
}

export interface DigestFacts {
  tickets: ReadonlyMap<number, TicketFacts>;
  /** The "What this does" text of a merged PR, by its merge commit. */
  summaries: ReadonlyMap<string, string>;
}

const timeOf = (run: RunRecord): string | undefined => run.finishedAt ?? run.startedAt;

/** `repo` is lowercased, as in the ledger. */
export function planDigest(repo: string, runs: readonly RunRecord[], claims: readonly Claim[], now: Date): DigestPlan {
  const mine = runs.filter((run) => run.repo === repo);
  const oldest = now.getTime() - WINDOW_DAYS * DAY_MS;
  const recent = (run: RunRecord): string | undefined => {
    const at = timeOf(run);
    return at !== undefined && Date.parse(at) >= oldest ? at : undefined;
  };
  const newestFirst = <T extends { at: string }>(items: T[]): T[] => items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  const pullOf = new Map<number, number>();
  const merged: DigestMerge[] = [];
  const failed = new Map<string, DigestFailure>();
  for (const run of mine) {
    if (run.command === "handback") {
      if (run.handback?.pr === undefined) pullOf.delete(run.issue);
      else pullOf.set(run.issue, run.handback.pr);
    }
    const at = recent(run);
    if (at === undefined) continue;
    if (run.command === "merge" && run.outcome === "done") {
      merged.push({ issue: run.issue, at, ...(run.mergeCommitSha === undefined ? {} : { commitSha: run.mergeCommitSha }) });
    }
    if (RUN_STEPS.has(run.command) && (run.outcome === "failed" || run.outcome === "timeout")) {
      failed.set(`${run.issue}:${run.command}`, { issue: run.issue, step: run.command, outcome: run.outcome, at });
    }
  }

  const mergedIssues = new Set(merged.map((merge) => merge.issue));
  const moved = new Map<number, number>();
  for (const run of mine) {
    if (run.command === "followup" && run.followUp?.issue !== undefined && mergedIssues.has(run.issue)) moved.set(run.issue, run.followUp.issue);
  }

  const own = claims.filter((claim) => claim.repo === repo);
  // Tickets whose latest build, queued or recorded, the auto-approval label approved (#177).
  const byLabel = new Map<number, boolean>();
  for (const build of [...mine, ...own]) if (build.command === "build") byLabel.set(build.issue, build.approvedBy === "label");
  const auto = (issue: number): { auto?: true } => (byLabel.get(issue) === true ? { auto: true } : {});

  const tickets = computeTickets(mine, own, now, false).map((ticket) => {
    const pr = ticket.state === "handed back" ? pullOf.get(ticket.issue) : undefined;
    return { ...ticket, ...(pr === undefined ? {} : { pr }), ...auto(ticket.issue) };
  });

  return {
    repo,
    tickets,
    merged: newestFirst(merged.map((merge) => ({ ...merge, ...auto(merge.issue) }))),
    failed: newestFirst([...failed.values()]),
    moved: [...moved].map(([issue, followUp]) => ({ issue, followUp })),
  };
}

// ---- Untrusted text ----

const ZWSP = "\u200B";

const cut = (text: string, max: number): string => {
  const characters = [...text];
  return characters.length <= max ? text : `${characters.slice(0, max - 1).join("").trimEnd()}…`;
};

/**
 * A title or PR text as plain words that can't do anything: no HTML, comment, image or link, on one line, cut to `max`
 * characters, with Markdown escaped and a zero-width space breaking every mention, reference, URL and closing word.
 */
export function plainText(text: string, max: number): string {
  const bare = text
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/!\[[^\]]*\](?:\([^)]*\)|\[[^\]]*\])/g, " ")
    .replace(/<\/?[A-Za-z][^>]*>/g, " ")
    .replace(/\[([^\]]*)\](?:\([^)]*\)|\[[^\]]*\])/g, "$1");
  const line = cut(stripControl(bare).replace(/\s+/g, " ").trim(), max);
  return (
    line
      .replace(/[\\`*_~[\]|]/g, "\\$&")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/[@#]/g, `$&${ZWSP}`)
      .replace(/\bgh-/gi, `$&${ZWSP}`)
      .replace(/:\/\//g, `:${ZWSP}//`)
      .replace(/www(?=\.)/gi, `$&${ZWSP}`)
      // A closing word before something that reads as a reference.
      .replace(
        /\b(c)(lose[sd]?)\b(?=\s*:?\s*(?:#|gh-|[\w.\\-]+\/[\w.\\-]+#|https?:))|\b(f)(ix(?:e[sd])?)\b(?=\s*:?\s*(?:#|gh-|[\w.\\-]+\/[\w.\\-]+#|https?:))|\b(r)(esolve[sd]?)\b(?=\s*:?\s*(?:#|gh-|[\w.\\-]+\/[\w.\\-]+#|https?:))/gi,
        (word: string) => `${word.slice(0, 1)}${ZWSP}${word.slice(1)}`,
      )
  );
}

/** The "What this does" paragraph of a PR's "Read this first" section, still raw, or `undefined` when there is none. */
export function whatThisDoes(body: string): string | undefined {
  const lines = fencedLines(body);
  const start = lines.findIndex((line) => !line.fenced && /^#{1,4}\s*👀\s*Read this first\s*$/u.test(line.text.trim()));
  if (start === -1) return undefined;
  const label = /^\*\*💡\s*What this does\*\*\s*(?:[—–:-]\s*)?/u;
  const found: string[] = [];
  let inside = false;
  for (const { text, fenced } of lines.slice(start + 1)) {
    const line = text.trim();
    if (fenced) {
      if (inside) break;
      continue;
    }
    if (/^#{1,6}\s/.test(line) || line === "---") break;
    if (!inside) {
      if (!label.test(line)) continue;
      inside = true;
      found.push(line.replace(label, ""));
    } else {
      if ((line === "" && found.some((part) => part !== "")) || line.startsWith("**")) break;
      found.push(line);
    }
  }
  const paragraph = found.join(" ").trim();
  return paragraph === "" ? undefined : paragraph;
}

// ---- The page ----

const STEP_WORDS: Readonly<Record<RunCommand, string>> = {
  pickup: "planning",
  build: "build",
  review: "review",
  fix: "fix",
  sync: "conflict repair",
  merge: "merge",
  handback: "hand-back",
  ready: "ready step",
  remind: "reminder",
  reply: "reply",
  followup: "findings list",
  preview: "preview",
};

const OUTCOME_WORDS: Readonly<Record<RunOutcome, string>> = {
  done: "finished",
  question: "asked a question",
  failed: "failed",
  timeout: "ran out of time",
  cancelled: "was stopped",
};

const HANDBACK_WORDS: Readonly<Record<HandbackKind | "merge-refused", string>> = {
  "failed-run": "a step didn't finish",
  "question-unposted": "a question couldn't be posted",
  "plan-rounds": "the plan rounds ran out",
  "reviews-used": "the reviews ran out",
  "merge-gate": "it can't be merged without you",
  "no-verdict": "a review gave no verdict",
  "fix-no-push": "a repair changed nothing",
  "checks-failing": "the checks are failing",
  "checks-stuck": "the checks are stuck",
  "conflict-no-reviews": "it conflicts and no review is left",
  "conflict-left": "it still conflicts",
  "followup-failed": "the left-over findings couldn't be moved",
  "followup-new": "new findings came in",
  interrupted: "a step was cut off",
  "phone-check": "it needs a check on a phone",
  "hold-paths": "it changes files you asked to approve",
  "merge-refused": "GitHub refused the merge",
};

function stateWords(ticket: TicketStatus): string {
  const step = ticket.step === undefined ? "step" : STEP_WORDS[ticket.step];
  switch (ticket.state) {
    case "plan to approve":
      return "a plan is ready for your approval";
    case "question":
      return `the ${step} has a question for you`;
    case "handed back":
      return ticket.kind === undefined ? "handed back to you" : `handed back: ${HANDBACK_WORDS[ticket.kind]}`;
    case "running":
      return `${step} running`;
    case "queued":
      return `${step} waiting its turn`;
    case "second try":
      return `${step} failed and will be tried once more`;
    case "idle":
      return ticket.outcome === undefined ? "nothing running" : `nothing running (the last ${step} ${OUTCOME_WORDS[ticket.outcome]})`;
  }
}

const utc = (time: string): string => `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export function renderDigest(plan: DigestPlan, facts: DigestFacts): string {
  const link = (number: number, kind: "issues" | "pull" = "issues"): string => `[#${number}](https://github.com/${plan.repo}/${kind}/${number})`;
  const named = (issue: number): string => {
    const title = plainText(facts.tickets.get(issue)?.title ?? "", MAX_TITLE);
    return title === "" ? link(issue) : `${link(issue)} **${title}**`;
  };
  /** Waiting and idle tickets whose issue is closed are over. One that couldn't be read stays. */
  const shown = plan.tickets.filter(
    (ticket) => (ticket.group !== "waiting" && ticket.state !== "idle") || facts.tickets.get(ticket.issue)?.open !== false,
  );
  const ticketLine = (ticket: DigestPlan["tickets"][number]): string => {
    const where = ticket.pr === undefined ? "" : ` · PR ${link(ticket.pr, "pull")}`;
    const since = ticket.since === undefined ? "" : ` · since ${utc(ticket.since)}`;
    return `- ${named(ticket.issue)} — ${stateWords(ticket)}${where}${since}${ticket.auto === true ? " · auto-approved" : ""}`;
  };
  const mergedLine = (merge: DigestMerge): string => {
    const text = merge.commitSha === undefined ? "" : plainText(facts.summaries.get(merge.commitSha) ?? "", MAX_SUMMARY);
    return `- ${named(merge.issue)}${text === "" ? "" : ` — ${text}`} · ${utc(merge.at)}${merge.auto === true ? " · auto-approved" : ""}`;
  };
  const look = [
    ...plan.failed.map((run) => `- ${named(run.issue)} — the ${STEP_WORDS[run.step]} ${OUTCOME_WORDS[run.outcome]} · ${utc(run.at)}`),
    ...plan.moved.map((item) => `- ${named(item.issue)} — merged, with open findings moved to ${link(item.followUp)}`),
  ];
  const group = (heading: string, lines: readonly string[], empty: string): string[] => [
    `## ${heading}`,
    "",
    ...(lines.length === 0 ? [empty] : lines.slice(0, MAX_LINES)),
    ...(lines.length > MAX_LINES ? [`- and ${lines.length - MAX_LINES} more`] : []),
    "",
  ];
  return [
    "The pipeline keeps this page up to date, so edits made here are overwritten.",
    "",
    ...group("🙋 Waiting for you", shown.filter((ticket) => ticket.group === "waiting").map(ticketLine), "Nothing is waiting for you."),
    ...group("🏃 Running and queued", shown.filter((ticket) => ticket.group !== "waiting").map(ticketLine), "Nothing is running or queued."),
    ...group(`🎉 Merged, last ${WINDOW_DAYS} days`, plan.merged.map(mergedLine), "Nothing merged."),
    ...group("⚠️ Worth a look", look, "Nothing to look at."),
    DIGEST_MARKER,
  ].join("\n");
}
