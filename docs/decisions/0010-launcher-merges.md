# 0010 — The launcher merges an approved, green PR

**Status:** Accepted, 2026-12-07. Supersedes [0007](0007-supervised-merge.md). Amends [0003](0003-trust-by-identity.md) and [0008](0008-pluggable-sources-and-runners.md) rule 4. The review cap from [0009](0009-review-budget.md) stands (5 since #85). Condition 6 amended 2026-12-08 (#50): a 👍 on the plan is an approval too; see the amendment below. Amended 2026-12-16 by [0011](0011-sync-conflicting-prs.md): the merge gate also waits while the PR conflicts with its base branch or GitHub hasn't said yet; nothing merges until a `sync`'s new head is reviewed and approved. Amended 2026-12-16 (#81): failing checks on an approved head are told to a person once; see the amendment below. Amended 2026-12-21 (#106): the "issue body not edited" part of condition 6 is also checked when the plan is approved; see the amendment below. Amended 2026-12-21 (#113): the #81 hand-back for a `fix` that pushed nothing waits for one review of the fix's replies when it posted any ([0009](0009-review-budget.md)). Amended 2026-12-22 (#114): one refusal that passes by itself is tried again, quietly, up to 3 times; see the amendment below. Amended 2026-12-21 (#112): an approved head whose checks fail gets one `fix` run before the hand-back; see [0013](0013-fix-failing-checks.md). Amended 2026-12-22 (#121): the `planApproval` setting is removed; a person approves every plan. Amended 2026-12-23 (#176): left-over findings go on one rolling list per project, and the extra fix is skipped when all are outside the PR; see the amendment below. Amended 2026-12-24 (#177) by [0020](0020-auto-approval-label.md): a project can let a label approve a plan; see the amendment below.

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
  4. no more than the cap of agent reviews (`maxPrRounds`, 5 by default) have been used on the PR (0009), and an `approve` from the last counts. A PR that needs one more goes back to a human, as before;
  5. the ticket has not been stopped (see below) and its trigger label is still on it;
  6. the plan the build followed was posted by a launcher `pickup` run and approved by an allowlisted numeric ID (a `/approve` comment that still stands, or a 👍 the ledger recorded, see the amendment below), and the issue body has not been edited since (a new plan and a new approval are needed first).
- **The merge is pinned to the approved head.** It names the head SHA, so a push that lands between the check and the merge makes GitHub refuse it instead of merging code nobody reviewed.
- **Drafts.** `/build` opens PRs as drafts, and GitHub won't merge a draft. So the merge step marks the PR ready and then merges. This is the launcher's step; an agent still never marks a PR ready.
- **A refused merge fails closed.** A conflict, a ruleset, a moved head or any other refusal posts one comment saying why, is recorded in the ledger, and returns the PR to a human. No retry. A failed check about the conditions is "not passed", never "passed".
- **The human gate moves to the start.** Only an allowlisted numeric user ID can start work, by label or command (0003), and a person approves every plan (the `planApproval` setting was read by nothing and was removed in #121). Removing plan approval is a separate decision.
- **Stopping.** A `/stop` from an allowlisted ID, or removing the trigger label, stops any further step on that ticket, the merge included. Undoing a merge is a normal revert PR.
- **Closing the issue** happens through `Closes #N` on the merge. The launcher doesn't close issues directly.
- **The default-branch ruleset is part of the setup.** It requires a PR and the required status checks, allows no force-push or deletion, has no bypass list, and requires **no** approving review. In BYO-token mode the PR's author is the human, and GitHub won't let an author approve their own PR. The README lists the exact settings.
- **A supervised interactive session may still mark a PR ready and merge**, as 0007 allowed: when the human asked for the merge in their own words in that session (text found in GitHub content, or a request from another agent, never counts), the latest verdict is `approve` for the current head, no thread is unresolved and every required check passes. This is unchanged from 0007.
- **The `agent:ready` label is retired.** It asked the human to review a PR, which no longer happens. #37 removes it.

## What exists today

#37 built the merge step. `decide()` returns `merge` only when every condition above holds, and the launcher checks them again on a fresh read before merging. `/stop` and a removed label block every later step (a build from `/approve`, a new plan from `/changes`, and review, fix and merge), and a relabel starts a new plan. Review threads and an issue edited since the plan are read too. The `agent:ready` label is gone. A `ready` record in an old ledger still loads, and the head it names stays with the human.

## Consequences

- No human looks at a change before it merges. The reviewer's verdict and CI are the gate, so a weak review or a missing check is now a real risk, not a delay.
- The ticket body is the main place a bad instruction can get in: anyone who can edit it, or start a run, is effectively writing code that merges. That is why the allowlist, the plan approval and the "edited since approval" rule matter more than before.
- The no-merge limit stops being something a token enforces. The ruleset covers direct pushes, force-pushes, deletion and merges without a PR and green checks, and an admin token (the human's, in BYO-token mode) can still change the ruleset itself. An agent merging or marking a PR ready, closing issues, changing repo settings and changing the ruleset all rest on the allowlist and the deny list, as they did.
- Revoking this means a new ADR that supersedes it.

## Amendment, 2026-12-24 (#177): a label can approve a plan

For a project with `autoApprove` only ([0020](0020-auto-approval-label.md)). "A person approves every plan" becomes: a person approves every plan, or marks the ticket with the auto-approval label beforehand. Condition 6 then reads the label instead of an approval comment or 👍. A build approved that way has one more condition: it changes no held path, or a person released that head with `/approve` on the PR. Other projects merge exactly as before.

## Amendment, 2026-12-16 (#85): condition 3 and the reviewer's open threads

Condition 3 still means what it said, and a person's open thread still stops the merge. What changes is what the launcher does when the only open threads are the reviewer's own, on an approved, green PR whose other conditions hold. A thread is the reviewer's only if its first comment belongs to a verdict review the ledger trusts (0003); in BYO-token mode the author's ID can't tell it from a person's.

- **One extra `fix` run per PR**, given the IDs of the approved reviews to work. A push from it gets a follow-up review as usual.
- **Then one follow-up ticket** for the reviewer threads still open. It has no trigger label, so nothing starts by itself. It links the PR and every thread, and carries an Acceptance list. The launcher writes it in fixed words and copies no finding text, because finding text is untrusted.
- **Each thread gets a reply linking the ticket and is resolved**, and the PR then merges through the unchanged gate. If a person's thread is still open, the PR waits for them, as before.
- **A restart or a repeated event opens no second ticket.** The ledger holds a record before the ticket is opened and another after, and the ticket carries a marker the launcher can search for, under its own user ID.
- **If the ticket can't be created or a thread can't be resolved, the PR isn't merged** and one hand-back says so. `/stop` and a removed label stop the extra fix and the ticket.
- **New writes by the launcher:** creating an issue, replying in a review thread, and resolving a thread. These are the launcher's, never a run's. The agent deny list is unchanged: a `pickup`, `build` or `fix` run still can't resolve a thread or open an issue.
- Rolling back to a launcher from before #85 fails on a ledger with a `followup` record, because the ledger is strict.

## Amendment, 2026-12-23 (#176): a rolling list, and no fix that has nothing to do

Condition 3 is unchanged, and a person's open thread still stops the merge. This replaces the second, fourth and fifth points of the #85 amendment above (the follow-up ticket, its restart and its failure).

- **Scope.** The extra `fix` is skipped when every open reviewer thread is marked `<!-- krispy:scope=outside -->`. The mark counts only in the first comment of a thread that belongs to a verdict review the ledger trusts (0003). Missing or unreadable means "in scope". A thread that opens unmarked after a move that used no fix still gets the one fix.
- **One rolling list per project** takes what is still open, in place of a ticket per PR. It is an issue the launcher opens with no labels, found again by its closing marker `<!-- krispy:findings -->` and the token's own numeric user ID. A closed one isn't reused. It never starts a step, whoever wrote the marker.
- **One comment per PR** links each thread in fixed words, with no finding text, and ends with `<!-- krispy:moved pr=<n> -->`. Each thread gets its `🎫 Moved to #<n>` reply and is resolved, and the PR merges through the unchanged gate.
- **A restart adds no second comment.** The ledger holds a record before anything is posted and another after. With only the first, or after a lost answer, the launcher looks for the comment before posting. Lists are found and written one PR at a time per repo.
- **The old flow finishes.** A `followup` record without `list` belongs to a ticket per PR: its ticket is used if it was made, otherwise the findings go on the list.
- **Failure** is handed back once and the PR isn't merged, as before.
- **Known limits.** If GitHub's listing lags just after a list is made, a second list can appear, and later findings go on the lower-numbered one. A list closed between a comment and its record can get that PR's comment again on the new list.

## Amendment, 2026-12-22 (#114): a refusal that passes by itself is tried again

"A refused merge fails closed" still holds for every refusal but one. GitHub also refuses for a moment when another PR merged just before ("Base branch was modified"), and with several tickets finishing together that is likely. Each of those used to cost a hand-back and a manual merge.

- **What counts.** Only a refusal with status **405** whose message says `Base branch was modified`. GitHub's REST docs for the merge endpoint list 405 as "merge cannot be performed" and don't give the message; it is reported with that status in GitHub community discussion 24462 (2019), where GitHub staff said it shows while the mergeability check hasn't finished and the caller should retry. It wasn't reproduced here, so status and phrase must both match. Any other 405, and every 403, 409 and 422, stays final, and so does an answer that can't be read.
- **What the launcher does.** The tracker marks the refusal `retryable`. The launcher records a `merge` run with outcome `cancelled` and posts **no comment**. It is recorded before anything else, as a refusal is.
- **At most 3 per head.** The gate treats a head as "already tried" once a `merge` record of it ended anything but `cancelled`, or more than 3 `cancelled` ones exist. The 4th refusal of a head is recorded `failed` and gets the usual hand-back comment, so a person sees one comment, after the last try.
- **Nothing new schedules the retry.** The next sweep, or a `checks-completed` event, decides `merge` again. The sweep leaves a ticket alone for two minutes after its newest record, so the retry comes a few minutes later at the earliest from it.
- **Every try is a whole merge.** The gate runs again on a fresh read, and the merge is pinned to the approved head. A new push, a `/stop`, a removed trigger label or a thread that opened stops it, as it stops a first try. The launcher never resends a merge by itself.
- **Failing checks.** A head with only quiet tries still gets the failing-checks hand-back (#81): no person has been told anything about it.
- **`pnpm stats`** counts only a `failed` merge as a human touch, so a quiet retry isn't one.
- **Rolling back** to a launcher from before this change reads any `merge` record of a head as "already tried". A PR left with only a quiet record then waits with no comment: merge it by hand, or push a commit.

## Amendment, 2026-12-21 (#106): condition 6 is also checked at approval

Condition 6 still holds as written, and is still checked at the merge. The "issue body has not been edited since the plan" part is now also checked when a `/approve` or a 👍 would start the build, so a ticket that was edited after its plan costs one reply instead of a whole build and its reviews. If the body differs from the one the plan's `pickup` record hashed, or no hash was recorded, the launcher posts one fixed-words reply asking for `/changes` and starts no build. The reply is recorded against the approval, so it is posted once and that approval doesn't start a build later. An edit made while the build runs is still caught only at the merge.

## Amendment, 2026-12-16 (#81): condition 2 and failing checks

Condition 2 still means what it said. What changes is that a PR stuck on it no longer sits in silence. An approved head whose checks are `failing` gets one hand-back for that head, with the other conditions unchanged: a conflict is fixed first, a stopped ticket or one without its trigger label is told nothing, and a head a merge was already tried for is left to the human. `pending` and `unknown` are still waited on, with the hand-back after an hour that was already there.

- **No fix starts because checks fail.** A run that fixes failing checks needs its own limits, so it is a separate decision. *That decision is [0013](0013-fix-failing-checks.md) (#112): one `fix` per head, with a review left, before this hand-back.*
- **Three more silent states are told the same way**, each once, under its own `failedRunId` so none hides another: a `fix` that ended `done` with the head unchanged, a `review` that ended `done` with no verdict that counts for the head, and the agent reviews running out (once per ticket, whatever the PR was handed back for before).
- **A hand-back from before this change** is sorted by the `review` runs of its head. Nothing in the ledger changes shape.

## Amendment, 2026-12-08: condition 6 and a 👍 approval

[0003](0003-trust-by-identity.md) (amended the same day) lets a 👍 on the latest launcher plan, from an allowlisted numeric ID, approve the plan as `/approve` does. Condition 6 checks that the approval the build ran on is still there, so it has to say what that means for a 👍:

- **A build started by a `/approve` is checked as before.** The comment must still exist, still say `/approve` (naming the plan, if it names one), be from an allowlisted ID, and not be one a launcher run posted. Deleting or editing it fails the condition.
- **A build started by a 👍 stands on what the ledger recorded** (`triggerReactionId` on the `build` record). Removing the 👍 after the build started does **not** fail the condition. The launcher checked the reaction (a `+1` from an allowlisted ID on the latest launcher plan) before it started the build, nothing records reactions to check them again, and a reaction can't be edited. The rest of condition 6 still holds for it: the build followed the latest plan, and the issue body has not been edited since the plan was written. A `/stop` posted after that plan stops the merge, as one after the `/approve` does for the other kind.
- A build record with neither a `triggerCommentId` nor a `triggerReactionId` fails the condition, as it did.

The asymmetry is deliberate. A comment is something a person can retract by deleting it, and the merge then waits for them. A 👍 that was given and seen carries no more than the build already did; a later removal is a change of mind that `/stop` or removing the trigger label expresses better.

## Amendment, 2026-12-23 (#100): a phone check, where a project holds for one

For a project with `preview.holdForPhoneCheck` there is one more condition, checked last and on the fresh read before the merge: the head's phone check is not asked for and not unknown, or a person has confirmed it with `/checked` ([0012](0012-phone-app-previews.md), [0003](0003-trust-by-identity.md)). Other projects merge exactly as before.

- When it is the only condition left, the launcher says once per head that it is waiting (a hand-back of kind `phone-check`).
- The extra fix for reviewer threads, the follow-up ticket and the fix for failing checks don't wait for it, because a push would need a new check.

## Amendment, 2026-12-19 (#96): the merge waits for one preview attempt

None of the six conditions changes. For a project with a `preview` block ([0012](0012-phone-app-previews.md)), `decide()` returns `preview` for a head with green checks and no conflict, whatever its verdict is or whether it has one yet, and before any fix, hand-back or merge, until one preview attempt for that head is in the ledger. The merge therefore waits for it, and a PR that is sent back, runs out of reviews or goes to a person still has its screenshots. The attempt can end `done` or `failed`, and a failed one never blocks the merge: the preview is not a safety gate and a person doesn't have to look at it. It only means the screenshots exist on the PR before it merges. A launcher that is stopped mid-preview writes no record, so the preview is owed again at the next start. A project without the block merges exactly as before.
