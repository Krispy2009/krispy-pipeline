import type { ReviewerThread } from "./state.js";

/**
 * The follow-up ticket the launcher opens for the review findings an approved PR still has open (#85), and the reply it
 * leaves on each thread. Pure: no I/O.
 *
 * Fixed words only. A finding's text is untrusted (ADR 0003), so nothing from a thread, a review or the PR's description
 * is ever copied here: the ticket holds the repo, the PR number, and a link to each thread, all of which the launcher
 * built itself from validated values. Whoever picks the ticket up reads the findings by following the links.
 */

/** The line that ends the ticket's body. `findOpenedIssue` looks for it, with the token's own user ID, to find the ticket again. */
export function followUpMarker(pr: number): string {
  return `<!-- krispy:followup pr=${pr} -->`;
}

export function followUpTitle(pr: number): string {
  return `Settle the review findings left open on PR #${pr}`;
}

/** The ticket body, in the shape of `.github/ISSUE_TEMPLATE/agent-task.md`: a section for a person, then the contract. */
export function followUpBody(repo: string, pr: number, threads: readonly ReviewerThread[]): string {
  const prLink = `https://github.com/${repo}/pull/${pr}`;
  const count = threads.length === 1 ? "one finding" : `${threads.length} findings`;
  return [
    "## 👀 Read this first",
    "",
    "**💡 What's going on**",
    `The reviewer approved PR #${pr} but left ${count} open, and ${threads.length === 1 ? "it was" : "they were"} not settled. This ticket holds ${threads.length === 1 ? "it" : "them"} so the PR can merge without losing ${threads.length === 1 ? "it" : "them"}.`,
    "",
    "**🔄 What changes for you**",
    "",
    "| | |",
    "|---|---|",
    "| The PR | Merges, with these findings tracked here |",
    "| This ticket | Holds each one until it is fixed or rejected |",
    "",
    "**🗣️ Worth talking about**",
    "- The launcher wrote this ticket in fixed words. The findings themselves are in the linked threads.",
    "- It has no trigger label, so nothing starts by itself. Add the label when you want it built.",
    "",
    "---",
    "",
    "## Current thinking",
    "",
    `**Problem:** The reviewer's findings on ${prLink} were still open when it was approved.`,
    "",
    "**Why now:** They are written down here so they aren't lost with the merged PR.",
    "",
    "**Approach:** Read each linked thread, then fix the finding in a new PR, or reject it with a reason on this ticket.",
    "",
    "## Acceptance",
    "",
    ...threads.map((thread) => `- [ ] The finding in ${thread.url} is fixed, or rejected with a reason`),
    "",
    "## Blockers",
    "",
    "None",
    "",
    "## Out of scope",
    "",
    "- Anything the linked threads don't raise",
    "",
    followUpMarker(pr),
    "",
  ].join("\n");
}

/** What the launcher says in a thread it moved to the ticket. The reviewer reads `🎫 Moved to #<n>` and doesn't raise it again. */
export function threadReply(issue: number): string {
  return `🎫 Moved to #${issue}. This finding is tracked there, so this thread is resolved.`;
}
