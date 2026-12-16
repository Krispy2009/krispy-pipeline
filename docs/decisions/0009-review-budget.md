# 0009 — Three agent reviews per PR, follow-ups review only the new diff

**Status:** Accepted, 2026-11-29. Amends [0007](0007-supervised-merge.md): the PR-round cap drops from 10 to 3. [0010](0010-launcher-merges.md) supersedes 0007 and keeps this cap. Amended 2026-12-16 by [0011](0011-sync-conflicting-prs.md): with all 3 reviews used, a conflicting PR gets no `sync` and is handed back once, because no review is left to check the resolution.

## Context

0007 capped the PR loop at 10 rounds. In practice the loop doesn't run out of real problems; it runs out of big ones. Each `/review-pr` pass re-read the whole PR with fresh eyes, so every round found something, and each round's findings were smaller than the last: one PR went through six `/fix-review` rounds, the later ones for polish. Ten rounds of that cost a lot of agent time and change little that matters. A human glance after a couple of rounds is worth more.

## Decision

- **A PR round is one agent review**: a verdict review carrying the `krispy:verdict` marker from a trusted numeric ID (0003).
- **Each PR gets at most 3.** Past that, the reviewer posts nothing and returns `capped`, and the PR goes to the human, whatever was asked. `/fix-review` still works the third review's findings, then hands over instead of asking for another review.
- **The first review covers the whole PR. Follow-ups cover only `git diff <last reviewed sha> <head>`.** New findings must sit inside that diff, unless the diff breaks code outside it. Unresolved earlier findings are re-checked and repeated only if still open. Acceptance items already `met` carry over unless the diff touches their evidence.
- If the last reviewed commit is gone (a force-push), the follow-up falls back to a full review and says so.
- `maxPrRounds` defaults to 3. The agent commands in `claude/` hard-code 3 until the launcher drives reviews and passes the configured limit to them.

The plan-round cap (3) is unchanged.

## Consequences

The human sees PRs sooner, sometimes with non-blocking polish left in. That's the trade: the pipeline stops paying full rounds for nits. A real bug in code that a follow-up isn't allowed to re-read can slip past the agent; the first full review and the human's review are the two chances to catch it.
