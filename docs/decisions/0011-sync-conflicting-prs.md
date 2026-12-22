# 0011 — A PR that conflicts with its base branch gets one automatic `sync`

**Status:** Accepted, 2026-12-16. Amends [0008](0008-pluggable-sources-and-runners.md) (a fifth runner command), [0009](0009-review-budget.md) (a conflict fix counts against the review cap) and [0010](0010-launcher-merges.md) (the gate also waits for a clean merge). Amended 2026-12-22 by [0014](0014-one-automatic-retry.md) (#110): a `sync` that failed with `workspace`, `crashed` or `no-result` is tried once more by itself before a person is told.

## Context

Once the launcher merges (0010), a PR that fell behind the default branch and now conflicts with it sits there: GitHub refuses the merge, checks may still be green, and nothing in the loop notices. A person had to see it, merge the base branch in by hand and push, which is the kind of chore the pipeline exists to take away. Resolving a conflict is also code work, so it needs the same review as any other change.

## Decision

- **The tracker reports whether a PR merges cleanly**: `none`, `conflicting` or `unknown`, read from GitHub's `mergeable` field. Anything GitHub hasn't worked out yet, or that can't be read, is `unknown`. `unknown` never starts a `sync` and never lets a merge through; it is looked at again on the next event or sweep. For a `conflicting` PR it also reads the base branch's tip.
- **A fifth runner command, `sync`**, runs `/sync-pr <pr>` on the PR's own head branch. It merges the default branch in with a plain merge (never a rebase, never a force-push), resolves what it can with confidence, checks the result for leftover markers, commits and pushes, then says in plain words what it did. A conflict it can't resolve with confidence, or one in a CI workflow, is asked about on the ticket, as any step does (0008).
- **One automatic `sync` per head and base-branch tip, whatever its outcome.** A failed or cut-off one is told to a person once; only `/retry` starts it again. If the base branch moves, that is a new pair. A `sync` that finished but left the same head still conflicting is handed back once.
- **The conflict step comes before review, fix and merge** on the sweep, on a new head and after a finished review. It is not run on `checks-completed`. It also comes before the sweep's "the last review or fix of this head didn't finish" check, so a conflicting PR whose last `review` or `fix` failed still gets its `sync` or its hand-back: a `/retry` of that review would spend a run on a PR that can't merge.
- **The push makes a new head, and a new head needs a new review.** An approval is tied to a SHA (0003, 0010), so nothing merges until the merge commit is reviewed and approved and its checks pass. The reviewer is told to look at the conflict resolution itself.
- **A `sync` counts against the review cap (0009; 5 since #85).** With all of them used there is no review left to check a resolution, so the PR is handed back once and no `sync` starts. This holds on a new head too.
- **The merge gate waits (no hand-back) while the PR is `conflicting` or `unknown`.** A refused merge of a head is still never retried (0010).
- **Setup and the allow-list.** A `sync` runs the project's `setup` commands like `build` and `fix` (0008). The local runner needs the rule `Bash(git merge --no-edit origin/*)` in the project's `allowedTools`; without it the step fails with the `setup` code, and the launcher warns once per project at startup. `sync` never keeps saved edits: a patch taken mid-merge isn't the merge.

## Consequences

A conflicting PR gets fixed without anyone asking, and the fix is reviewed like any other change. The cost is one more agent run per base-branch move. That is bounded by the review cap only for a `sync` that pushes: its new head is reviewed, and each review uses one of the three. A `sync` that fails, times out or pushes nothing uses no review, and each move of the base branch is a new pair, so it can run again with a new hand-back comment each time, without limit. A project that lacks the merge rule in `allowedTools` (see above) hits this on every merge to its default branch; the startup warning is the guard. A resolution the agent gets subtly wrong can still reach a human only through the reviewer, so the reviewer prompt names merge commits as the thing to look at.

An older launcher refuses a ledger or `active.json` that holds a `sync` record or a `baseSha`. Roll the launcher back only after clearing those.
