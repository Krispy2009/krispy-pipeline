import type { LauncherEvent } from "./events.js";
import type { TicketState } from "./state.js";

/**
 * Where tickets live (ADR 0008). The launcher reads a ticket's current state and posts to it only through this
 * interface, so GitHub-specific code stays behind it. No GitHub types here.
 *
 * Everything it returns is untrusted data: who wrote a comment is a numeric ID, and what a comment says is text.
 * Writes are limited to what the launcher itself does: a comment, a label, and its own merge step (ADR 0010). Agents
 * never get a `Tracker`, so they never get `merge`. Nothing here closes an issue: `Closes #N` on the merge does that.
 */
export interface Tracker {
  /**
   * The ticket (issue number) an event is about, or `undefined` when it isn't about a pipeline ticket. Events about
   * issues name it directly; a PR event is mapped through the PR's `krispy/<issue>-…` head branch.
   */
  ticketFor(repo: string, event: LauncherEvent): Promise<number | undefined>;
  /** The ticket as it stands now: comments as edited, the pipeline PR with its head, reviews and checks. */
  read(repo: string, issue: number): Promise<TicketState>;
  /**
   * The tickets the sweep looks at (#65), read-only: the open issues that carry `label`, and the issues that an open
   * pipeline PR belongs to. Each number once, smallest first. A ticket nobody has labelled and no PR names isn't listed.
   */
  openTickets(repo: string, label: string): Promise<number[]>;
  /**
   * Who added `label` to the issue last, and when (#65): the numeric ID of the actor and the time GitHub gives, from the
   * issue's own events. `TicketState.labels` holds names only, so this is the one way to tell whether an allowlisted ID
   * started the work (ADR 0003). `undefined` when the label was never added or its actor can't be read, and never an
   * older entry in its place: a label whose author isn't known starts nothing.
   */
  labelledBy(repo: string, issue: number, label: string): Promise<LabelledBy | undefined>;
  /** Posts a comment on an issue or PR and returns its ID. */
  comment(repo: string, number: number, body: string): Promise<number>;
  addLabel(repo: string, number: number, label: string): Promise<void>;
  /**
   * The launcher's merge step (ADR 0010): marks a draft ready, then merges with `sha` pinned to the approved head, so a
   * push since the approval makes the tracker refuse. Never retries. Resolves with a refusal rather than throwing.
   */
  merge(repo: string, pr: number, options: MergeOptions): Promise<MergeResult>;
}

/** The last time the trigger label was added to an issue (#65). `name` and `at` are as the tracker reports them. */
export interface LabelledBy {
  name: string;
  actorId: number;
  at: string;
}

export interface MergeOptions {
  /** The approved head. The merge goes through only if this is still the PR's head. */
  sha: string;
  method: "squash" | "merge" | "rebase";
}

export type MergeResult = { merged: true; commitSha: string } | { merged: false; reason: string };

/**
 * When a rate limit ends, if `error` is one (#65). Read by shape, as `failureCodeOf` reads a runner's error, so the core
 * doesn't import the GitHub client's error classes: a tracker's rate-limit error has the name `RateLimitedError` and a
 * `resetAt` date. Anything else is `undefined`.
 */
export function rateLimitResetOf(error: unknown): Date | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { name, resetAt } = error as { name?: unknown; resetAt?: unknown };
  return name === "RateLimitedError" && resetAt instanceof Date && Number.isFinite(resetAt.getTime()) ? resetAt : undefined;
}
