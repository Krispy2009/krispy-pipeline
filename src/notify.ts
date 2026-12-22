/**
 * Telling a person that a ticket is waiting for them (#115). GitHub sends nothing about a comment posted under your own
 * name, so the launcher hands the moment to a `Notifier`. Types and a link builder only, no I/O.
 *
 * A notification holds nothing a person or a run wrote (ADR 0003): a word from a closed list, the repo from the project's
 * validated config, the ticket's number and a link the launcher builds from those.
 */

/**
 * What happened: a plan waiting for approval, a run that stopped to ask, a hand-back, a merge GitHub refused, and, only
 * with `notifyOnMerge`, a merge that went through. `not-started` (#151) is a command, a 👍 or a plan posted by hand that
 * starts nothing, where the launcher's comment says why and what to do.
 */
export const NOTIFY_KINDS = ["plan", "question", "handback", "not-started", "merge-refused", "merged"] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];

export interface Notification {
  kind: NotifyKind;
  /** Lowercased `owner/name`. */
  repo: string;
  /** The ticket's number, also when `url` is its PR. */
  number: number;
  url: string;
}

export interface Notifier {
  /** Tells a person, once. It settles in a bounded time and reports its own failures; nothing waits for it to go on. */
  notify(notification: Notification): Promise<void>;
}

/** The web page of a ticket or a PR. */
export function pageUrl(repo: string, page: "issues" | "pull", number: number): string {
  return `https://github.com/${repo}/${page}/${number}`;
}
