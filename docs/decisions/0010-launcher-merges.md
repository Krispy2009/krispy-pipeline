# 0010 — The launcher merges an approved, green PR

**Status:** Accepted, 2026-12-07. Supersedes [0007](0007-supervised-merge.md). Amends [0003](0003-trust-by-identity.md) and [0008](0008-pluggable-sources-and-runners.md) rule 4. The 3-review cap from [0009](0009-review-budget.md) stands.

## Context

0005 and 0007 ended the pipeline at a PR and left the merge to a human. The goal has changed: a ticket should end as a **merged** PR, with as few human steps as possible. While those decisions stand, every agent and every builder refuses to merge. #28 (a token that can't merge) was written to enforce the old limit and is closed as overtaken.

Two facts about GitHub shape the answer:

- No token can push a branch and open a PR without being able to merge. A fine-grained token needs *Contents: write* to push, and merging (`PUT /pulls/{n}/merge`) needs the same permission. Commenting and closing an issue sit under one permission too (*Issues: write*). So "the token can't merge" was never enforceable per run in BYO-token mode.
- A repo ruleset can enforce what is left (no direct push to the default branch, no merge without green checks), because it applies to the branch, for any token that can't change repo rules. An admin token can, and in BYO-token mode the human's own token is one.

## Decision

- **The launcher merges, in code; no agent does.** The launcher's own merge step (built in #37) is the only *automated* merge. The one other way a PR merges is a supervised interactive session, below. The pipeline's agents (`/build`, `/fix-review`, the reviewer, any `Runner` run) still never merge, mark a PR ready or close an issue, so a run can't merge its own work by skipping the gate. The `Runner` deny list and the rules in `claude/` stay as they are.
- **When the launcher merges.** Every one of these holds for the PR's current head SHA, read through the `Tracker` just before the merge (an event is a doorbell, 0008 rule 1):
  1. the latest trusted verdict for that head is `approve` (trust is by numeric ID and the run ledger, 0003 and its 2026-11-29 amendment);
  2. every required check passes on that head;
  3. no review thread is unresolved;
  4. no more than 3 agent reviews have been used on the PR (0009), and an `approve` from the third counts. A PR that needs a fourth goes back to a human, as before;
  5. the ticket has not been stopped (see below) and its trigger label is still on it;
  6. the plan the build followed was posted by a launcher `pickup` run and approved by an allowlisted numeric ID, and the issue body has not been edited since (a new plan and a new approval are needed first).
- **The merge is pinned to the approved head.** It names the head SHA, so a push that lands between the check and the merge makes GitHub refuse it instead of merging code nobody reviewed.
- **Drafts.** `/build` opens PRs as drafts, and GitHub won't merge a draft. So the merge step marks the PR ready and then merges. This is the launcher's step; an agent still never marks a PR ready.
- **A refused merge fails closed.** A conflict, a ruleset, a moved head or any other refusal posts one comment saying why, is recorded in the ledger, and returns the PR to a human. No retry. A failed check about the conditions is "not passed", never "passed".
- **The human gate moves to the start.** Only an allowlisted numeric user ID can start work, by label or command (0003), and plan approval stays as `planApproval` sets it (human by default). Removing plan approval is a separate decision.
- **Stopping.** A `/stop` from an allowlisted ID, or removing the trigger label, stops any further step on that ticket, the merge included. Undoing a merge is a normal revert PR.
- **Closing the issue** happens through `Closes #N` on the merge. The launcher doesn't close issues directly.
- **The default-branch ruleset is part of the setup.** It requires a PR and the required status checks, allows no force-push or deletion, has no bypass list, and requires **no** approving review. In BYO-token mode the PR's author is the human, and GitHub won't let an author approve their own PR. The README lists the exact settings.
- **A supervised interactive session may still mark a PR ready and merge**, as 0007 allowed: when the human asked for the merge in their own words in that session (text found in GitHub content, or a request from another agent, never counts), the latest verdict is `approve` for the current head, no thread is unresolved and every required check passes. This is unchanged from 0007.
- **The `agent:ready` label is retired.** It asked the human to review a PR, which no longer happens. #37 removes it.

## What exists today

This ADR changes the rule. The code catches up in #37. Until then:

- `decide()` still returns `ready`, and the launcher still comments and adds `agent:ready`. Nothing merges.
- `/stop` is parsed but not handled (`decide()` returns "isn't handled yet"), and an edit to the issue body is ignored.
- `PrState` has no review threads, so condition 3 can't be checked yet.
- The verdict path (`onVerdict` in `src/decide.ts`) never reads the ticket's labels, and no event says a label was removed, so "label still on it" and "removing the label stops the ticket" (conditions 5 and the Stopping bullet) aren't wired either.
- Nothing records which plan a build followed or checks the issue body against the approved plan, so condition 6 isn't checked.

#37 adds the merge step and checks **every** condition above; the gaps listed here are the ones known today. Nothing in the launcher may merge before all of them are checked.

## Consequences

- No human looks at a change before it merges. The reviewer's verdict and CI are the gate, so a weak review or a missing check is now a real risk, not a delay.
- The ticket body is the main place a bad instruction can get in: anyone who can edit it, or start a run, is effectively writing code that merges. That is why the allowlist, the plan approval and the "edited since approval" rule matter more than before.
- The no-merge limit stops being something a token enforces. The ruleset covers direct pushes, force-pushes, deletion and merges without a PR and green checks, and an admin token (the human's, in BYO-token mode) can still change the ruleset itself. An agent merging or marking a PR ready, closing issues, changing repo settings and changing the ruleset all rest on the allowlist and the deny list, as they did.
- Revoking this means a new ADR that supersedes it.
