# 0009 — Five agent reviews per PR, follow-ups review only the new diff

**Status:** Accepted, 2026-11-29. Amends [0007](0007-supervised-merge.md): the PR-round cap drops from 10 to 3. [0010](0010-launcher-merges.md) supersedes 0007 and keeps this cap. Amended 2026-12-16 by [0011](0011-sync-conflicting-prs.md): with all the reviews used, a conflicting PR gets no `sync` and is handed back once, because no review is left to check the resolution. Amended 2026-12-16 (#85): the cap is 5, and an approval no longer resolves the reviewer's `[non-blocking]` threads; see the amendment below. Amended 2026-12-22 by [0015](0015-review-waits-for-checks.md) (#111): a new head is reviewed once its checks finish, and a failing check is a blocking finding. Amended 2026-12-22 (#121): the launcher passes the configured cap to the agents. Amended 2026-12-22 (#108): a fix leaves out-of-scope non-blocking findings open without asking. Amended 2026-12-29 (#190): the verdict review counts its blocking findings by kind, for the stats only.

## Context

0007 capped the PR loop at 10 rounds. In practice the loop doesn't run out of real problems; it runs out of big ones. Each `/review-pr` pass re-read the whole PR with fresh eyes, so every round found something, and each round's findings were smaller than the last: one PR went through six `/fix-review` rounds, the later ones for polish. Ten rounds of that cost a lot of agent time and change little that matters. A human glance after a couple of rounds is worth more.

## Decision

- **A PR round is one agent review**: a verdict review carrying the `krispy:verdict` marker from a trusted numeric ID (0003).
- **Each PR gets at most 3** (5 since #85, see the amendment). Past that, the reviewer posts nothing and returns `capped`, and the PR goes to the human, whatever was asked. `/fix-review` still works the last review's findings, then hands over instead of asking for another review.
- **The first review covers the whole PR. Follow-ups cover only `git diff <last reviewed sha> <head>`.** New findings must sit inside that diff, unless the diff breaks code outside it. Unresolved earlier findings are re-checked and repeated only if still open. Acceptance items already `met` carry over unless the diff touches their evidence.
- If the last reviewed commit is gone (a force-push), the follow-up falls back to a full review and says so.
- `maxPrRounds` defaults to 3 (5 since #85). The launcher passes the configured limit to `review` and `fix` runs as a fixed word, `cap=<n>` (since #121). The number in `claude/` is only the default for a command run by hand; a test fails if it differs from the schema default.

The plan-round cap (3) is unchanged.

## Consequences

The human sees PRs sooner, sometimes with non-blocking polish left in. That's the trade: the pipeline stops paying full rounds for nits. A real bug in code that a follow-up isn't allowed to re-read can slip past the agent; the first full review and the human's review are the two chances to catch it.

## Amendment, 2026-12-16 (#85): five reviews, and nothing is dropped on approval

Reviews that approved used to resolve the reviewer's own `[non-blocking]` threads, so a finding could vanish into a merge with no fix and no ticket. Now:

- **The cap is 5**, not 3. A project config that sets `maxPrRounds: 3` keeps 3 until it is edited. The hand-run number in `claude/` and the default are held equal by a test (#121).
- **An `approve` resolves only the threads it confirmed fixed or fairly pushed back.** Its unsettled `[non-blocking]` threads stay open, and none is raised again.
- **The reviewer opens a `[non-blocking]` thread for each follow-up the approved plan or the PR description names that has no issue link**, so a promise made in the PR can't merge unrecorded. This is exempt from the "worth another round" rule.
- **What happens to open reviewer threads on an approved, green PR** is the launcher's job, and is in [0010](0010-launcher-merges.md): one extra `fix` run per PR, then one follow-up ticket for what is still open.
- A person's thread is never touched, whoever wrote what is around it.
- **A `fix` leaves an out-of-scope `[non-blocking]` finding open without asking, on any verdict** (amended 2026-12-22, #108). It still asks about a `[blocking]` finding it can neither fix nor push back on.

## Amendment, 2026-12-29 (#190): the verdict counts what it blocks on

So that the pipeline can see what first reviews keep finding:

- **The reviewer gives each `[blocking]` finding one kind** (`failing-check`, `acceptance-not-met`, `bug`, `missing-test`, `docs`, `scope`, `other`) and writes a `<!-- krispy:blocking … -->` line above the verdict marker with a count for every kind.
- **The launcher copies the counts to the `review` record** from the verdict review that run posted, under the same trust rule as the verdict (0003). A missing or malformed line, or counts that contradict the verdict, means "not recorded".
- **Measurement only.** No decision reads the counts, and only numbers under the closed list are stored. What `[blocking]` means, the cap and the review scope don't change.

## Amendment, 2026-12-23 (#176): findings outside the PR skip the extra fix, and leftovers go on one list

- **The reviewer marks scope.** A `[non-blocking]` finding that belongs outside the PR ends with `<!-- krispy:scope=outside -->`. `[blocking]` and its meaning don't change.
- **A `fix` fixes small in-scope `[non-blocking]` findings, polish included.** It leaves open only what really belongs outside the PR.
- What happens to open threads is in [0010](0010-launcher-merges.md): no extra `fix` when every open reviewer thread is marked, and one rolling list per project in place of a follow-up ticket per PR. This replaces "one follow-up ticket" in the #85 amendment above.

## Amendment, 2026-12-21 (#113): a push-back gets one review of its own

A `fix` of a `changes` verdict may disagree with every finding and push nothing. That used to go straight to a person (0010, #81), though the reviewer is the one who can judge a push-back. Now:

- **A `fix` that ended `done` with the head unchanged, and posted at least one reply, gets one more review of the same head**, if the cap leaves one. The prompt carries the fixed word `replies=only`. The scope is empty: the reviewer judges only its own open threads, resolves a push-back that holds up, and raises again one that doesn't.
- **It counts against the cap** like any verdict review, so the PR has one fewer for later pushes. With none left, or with no reply posted, the hand-back is as before.
- **At most one per head.** A second `changes` on that head gets the `fix-no-push` hand-back, and no second fix starts. An `approve` goes to the merge gate as usual. A head already handed back before this change is not reviewed again.
