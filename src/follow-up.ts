import type { ReviewerThread } from "./state.js";

/**
 * Where the launcher puts the review findings an approved PR still has open (#85, #176): one rolling issue per project,
 * with one comment per PR, and the reply it leaves on each thread. Pure: no I/O.
 *
 * Fixed words only. A finding's text is untrusted (ADR 0003), so nothing from a thread, a review or the PR's description
 * is ever copied here: the issue and its comments hold the repo, the PR number, and a link to each thread, all of which
 * the launcher built itself from validated values. Whoever picks an item up reads the finding by following the link.
 */

/** The line that ends the rolling issue's body. With the token's own user ID, it is how the issue is found again. */
export const FINDINGS_MARKER = "<!-- krispy:findings -->";

export const FINDINGS_TITLE = "Review findings left for later";

/**
 * True when the **last non-empty line** of `body` is the findings marker, so an issue that only quotes it elsewhere is
 * still a ticket. Such an issue never starts a step, whoever wrote it: this can only refuse work.
 */
export function isFindingsList(body: string | null | undefined): boolean {
  const last = (body ?? "").trimEnd().split("\n").at(-1) ?? "";
  return last.trim() === FINDINGS_MARKER;
}

export function findingsListBody(): string {
  return [
    "## 👀 Read this first",
    "",
    "**💡 What this is**",
    "A running list of review findings that approved PRs left open. Each PR adds one comment with links to its findings.",
    "",
    "**🔄 What changes for you**",
    "- Nothing here is built by itself, even with a trigger label. Make a ticket from an item when it is worth one.",
    "- Close this issue when you have dealt with it. The next leftovers start a new one.",
    "",
    "The launcher wrote this in fixed words. The findings themselves are in the linked threads.",
    "",
    FINDINGS_MARKER,
  ].join("\n");
}

/** The line that ends a PR's comment on the rolling issue. It stops a restart from adding the same PR twice. */
export function movedMarker(pr: number): string {
  return `<!-- krispy:moved pr=${pr} -->`;
}

export function movedComment(repo: string, pr: number, threads: readonly ReviewerThread[]): string {
  const count = threads.length === 1 ? "one finding" : `${threads.length} findings`;
  return [
    `**PR https://github.com/${repo}/pull/${pr}** was approved with ${count} left open:`,
    "",
    ...threads.map((thread) => `- ${thread.url}`),
    "",
    movedMarker(pr),
  ].join("\n");
}

/**
 * The line that ended the body of the one-ticket-per-PR follow-up (#85). Nothing writes it any more, but a PR that was
 * partway through when this changed is finished with the ticket it already has.
 */
export function followUpMarker(pr: number): string {
  return `<!-- krispy:followup pr=${pr} -->`;
}

/** What the launcher says in a thread it moved. The reviewer reads `🎫 Moved to #<n>` and doesn't raise it again. */
export function threadReply(issue: number): string {
  return `🎫 Moved to #${issue}. This finding is tracked there, so this thread is resolved.`;
}
