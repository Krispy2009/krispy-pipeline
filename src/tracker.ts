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
  /** Posts a comment on an issue or PR and returns its ID. */
  comment(repo: string, number: number, body: string): Promise<number>;
  addLabel(repo: string, number: number, label: string): Promise<void>;
  /**
   * The launcher's merge step (ADR 0010): marks a draft ready, then merges with `sha` pinned to the approved head, so a
   * push since the approval makes the tracker refuse. Never retries. Resolves with a refusal rather than throwing.
   */
  merge(repo: string, pr: number, options: MergeOptions): Promise<MergeResult>;
}

export interface MergeOptions {
  /** The approved head. The merge goes through only if this is still the PR's head. */
  sha: string;
  method: "squash" | "merge" | "rebase";
}

export type MergeResult = { merged: true; commitSha: string } | { merged: false; reason: string };
