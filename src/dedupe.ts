import type { LauncherEvent } from "./events.js";

/**
 * Drops an event only when it repeats the last one seen for the same GitHub object (ADR 0008). Pure and in memory.
 *
 * Keying on "every ID ever seen" would lose real changes that return to an earlier value: an issue body that goes
 * A, B, A has the same `issue-edited` ID the second time A appears, and a head that goes A, B, A (a force-push back)
 * has the same `head` ID. Remembering only the latest ID per object lets those through, and still drops the same event
 * arriving twice, from two sources or from one source's redelivery.
 *
 * It only saves duplicate work. `decide()` re-reads state and the ledger, so a repeated doorbell can't cause a second
 * step on its own.
 */

/** Names the GitHub object an event is about, without the part of its ID that changes when the object changes. */
export function objectKey(event: LauncherEvent): string {
  switch (event.type) {
    case "labelled":
      return `labelled:${event.repo}:${event.issue}:${event.label.toLowerCase()}`;
    case "comment":
      return `comment:${event.repo}:${event.commentId}`;
    case "issue-edited":
      return `issue-edited:${event.repo}:${event.issue}`;
    case "pr-head-changed":
      return `head:${event.repo}:${event.pr}`;
    case "checks-completed":
      return `checks-completed:${event.repo}:${event.sha}:${event.checkSuiteId}`;
    case "reaction":
      return `reaction:${event.repo}:${event.reactionId}`;
  }
}

export interface Deduper {
  /** True when `event` is the same one last recorded for its object. */
  isDuplicate(event: LauncherEvent): boolean;
  /**
   * Remembers `event` as the latest for its object. Call it after the event was handled, not before: a source
   * redelivers an event its handler rejected (at-least-once, ADR 0008), and that redelivery must not be dropped.
   */
  record(event: LauncherEvent): void;
}

export function createDeduper(): Deduper {
  const latest = new Map<string, string>();
  return {
    isDuplicate: (event) => latest.get(objectKey(event)) === event.id,
    record: (event) => {
      latest.set(objectKey(event), event.id);
    },
  };
}
