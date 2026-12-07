import type { LauncherEvent } from "./events.js";
import type { TicketState } from "./state.js";

/**
 * Where tickets live (ADR 0008). The launcher reads a ticket's current state and posts to it only through this
 * interface, so GitHub-specific code stays behind it. No GitHub types here.
 *
 * Everything it returns is untrusted data: who wrote a comment is a numeric ID, and what a comment says is text.
 * Writes are limited to what the launcher itself does: a comment and a label. Nothing here merges, closes or marks a
 * PR ready yet. ADR 0010 adds a merge write for the launcher's own merge step (#37); agents never get one.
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
}
