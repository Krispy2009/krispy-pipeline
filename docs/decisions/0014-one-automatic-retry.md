# 0014 — A step that fails in a way that may pass is tried once more by itself

**Status:** Accepted, 2026-12-22 (#110). Amends [0008](0008-pluggable-sources-and-runners.md) ("a failed step is never started again by itself"), [0011](0011-sync-conflicting-prs.md) (a failed `sync` is started again only by `/retry`) and [0013](0013-fix-failing-checks.md) (a checks fix that fails waits for a `/retry`). Amended 2026-12-22 (#124): a crashed run's edits are now kept (see Consequences).

## Context

Every failed run waited for a person to comment `/retry`. A dropped connection while fetching the repo, Claude Code crashing, or a run that ended without saying what it made usually passes the second time, so the wait bought nothing.

## Decision

- **Three codes are tried again:** `workspace`, `crashed` and `no-result`. Every other code, a failure with no code, and a `timeout` are handed back at once, as before.
- **Once per step, for all five commands.** The same step is the ticket and command, with the plan for a `build`, or the head for a `review`, `fix` or `sync`. A `pickup` has neither, so it gets one second try until a plan run finishes.
- **After 2 minutes, with no comment.** The launcher keeps the failed run's claim in `active.json`, marks the ticket busy (a `/retry` is dropped, an `/answer` held) and leaves the queue running for other tickets.
- **Every guard of a `/retry` holds.** The step is decided by the function that restarts it, so it carries the same approval and answers, and a stopped ticket, a ticket without its label, a moved head, a used-up limit or an open PR (for a build) start nothing. A closed issue starts nothing. A plan run that already posted its plan is not run again: a second plan would compete with the first. One difference: a `sync` still runs while GitHub hasn't worked out whether the PR conflicts, with the base of the failed run, as a resumed one does.
- **A stop during the wait is silent; a stop before the failure still gets the usual hand-back.**
- **A step overtaken during the wait is dropped in silence.** When a later step has run or the PR head has moved, a comment about the old step would only mislead.
- **A second failure is handed back once,** with a fixed sentence that the step was tried twice.
- **Exactly one, also across a restart.** The claim says a second try is owed, and is swapped for the second try's claim in one write. A restart finds one or the other, and makes the try without waiting. The second try's record and claim carry `autoRetry: true`, also when it is cut off (by a stop, a crash or the usage limit), so there is never a third.
- **The sweep never starts it.** It leaves a ticket with a claim alone, and it never retries a failure.

## Consequences

A passing fault costs one extra run instead of a wait for a person. A real fault is reported later, by the wait and the second run, and until then only the log shows the first failure. A review that crashed after posting its verdict is run again, as `/retry` does, and uses one more of the five reviews. A `build` or `fix` that crashed or ended without a result has its edits saved, and the second try starts with them, as a `/retry` does (amended 2026-12-22, #124; before that they were lost).

`pnpm status` shows the ticket as owed a second try during the wait. A launcher from before this change but with #116 ignores `autoRetry` and drops a waiting claim, and its sweep then posts the usual hand-back. One from before #116 refuses a ledger or an active store that holds the field (README, "Rolling back").
