# 0015 — A new head is reviewed once its checks have finished

**Status:** Accepted, 2026-12-22 (#111). Amends [0009](0009-review-budget.md): a failing check is a blocking finding, so it can use a review round.

## Context

A review started the moment a PR got new commits, while the checks were still running. The reviewer could approve, and then the checks failed. Waiting for them lets the reviewer see a failure and ask for changes like any other finding.

## Decision

- **A `pending` head isn't reviewed.** `decide()` ignores a review owed for it, on a new head and on `checks-completed`. `unknown`, `green` and `failing` are reviewed at once.
- **`checks-completed` starts the review** of a head no `review` run is recorded for. A head with a review record is decided from its verdict, as before, and a conflicting PR still gets no `sync` from a checks event ([0011](0011-sync-conflicting-prs.md)).
- **The wait is capped at 20 minutes**, a constant. The age is counted from the end (or else the start) of the latest `build`, `fix` or `sync` record of the ticket, whatever its head, because those records don't say which commit they pushed. With no such record or time, nothing is waited for.
- **Only the sweep applies the cap.** It brings the time; other events have none, and always wait on `pending`. A poll can see a push before the run that made it is recorded, so a missing record on an event doesn't mean there is nothing to wait for.
- **The reviewer makes each failing check a blocking finding**, on the head, whatever the review's scope.

## Consequences

Each round takes as long as the checks. With `sweepMinutes: 0` there is no cap, so checks that never finish hold the review until another push. After a push by hand the latest record may be old, so the sweep may review before the checks end. Check suites with no runs yet read as `unknown`, so a head read seconds after a push can still be reviewed early; [0013](0013-fix-failing-checks.md) covers a failure after an approval. A flaky check now costs a review and a fix, unless the fix pushes back and the reviewer agrees. The `Tracker`, `EventSource` and `Runner` interfaces and the ledger's shape are unchanged.
