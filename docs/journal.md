# Build journal

Surprises and failures from building this pipeline, newest first, written down before they fade.

## 2026-12-16 — The sweep and an event can reach the same step

Building the sweep showed that the event path and a sweep can reach the same step from two sides, so the dedupe store had to be told when a sweep acted on a label. We kept `onLabelled` as it was and made the sweep record the label's event, instead of changing the rule and every fixed-time test with it (#65).

## 2026-12-16 — A saved patch next to a changed line counted as a conflict

A saved patch that touched a line next to one the default branch had changed was reported as a conflict, because git's 3-way apply counts neighbouring lines as overlapping (the first draft of the "merge" test failed on a one-line file). The tests now use a longer file with changes far apart; `saved=conflict` can still happen more often than expected on short files, and the agent is told to redo the edits by hand when it does (#77).

## 2026-12-16 — A setup command that exits fast is never reported

The first `onProcess` test for setup got two calls instead of three, because a command that exits before its process identity is read (`true`) counts as gone and is never reported. That is what #64 wants, so the test now uses commands that live for a moment. Takeaway: a restart can only find a setup command that was still running when its identity was read, which is the only kind a restart needs to stop (#76).

## 2026-12-08 — One `--jq` and the launcher sat silent

The reviewer added `--jq` to its review POST, so the run recorded no review ID and the launcher, rightly, didn't trust the `approve`, but sat over 30 minutes without saying why. The prompts now say to add nothing to posting commands, a test guards them, and a review that leaves nothing to trust is handed back. The ID parser stays strict (#53).

## 2026-12-07 — A config key that already existed, and threads the fixer never saw

Ticket #29 said the project config had no reviewer bot user ID key, but `reviewerBotUserId` was already in `src/config.ts` and the example YAML. The prompts now name it, and a test checks the name against the config schema so a rename can't leave them stale (#48). Separately, the reviewer resolves its own non-blocking threads when it approves, so `/fix-review 47` found nothing to work. Changing that is left to a follow-up.

## 2026-12-07 — Hand merges never reach the ledger

Only the launcher writes `merge` records (ADR 0010), so PRs merged by hand (`gh pr merge`, the GitHub button) are missing from throughput and lead time in `pnpm stats`. #45 and #46 are examples. The README and `pnpm stats` now say so. Reading merges from GitHub would need its own ticket, because `pnpm stats` is deliberately offline (#47).

## 2026-12-07 — Resumed sessions report a running cost total

Claude Code reports `total_cost_usd` for a resumed session as the session's running total, not that invocation's cost. Four small resumes of one session showed it. A `build` resumes its `pickup`, so a ticket's summed cost counts the pickup twice. Left uncorrected on purpose: cost is for trends, and overstating is safer than undercounting. The ledger keeps the raw values, and the README and `pnpm stats` say so (#46).

## 2026-11-18 — A review finding nobody could fix

The reviewer put a non-blocking finding only in its summary, not in a review thread, so `/fix-review` reported nothing to fix. It was fixed by hand. Takeaway: `/fix-review` only reads unresolved review threads, so anything the builder must act on belongs in one.

## 2026-11-18 — The first commit travelled as a git bundle

The chat that bootstrapped the repo was linked to the Linux workstation, while the work happened on the Mac. The first commit was carried across as a git bundle. Takeaway: check which machine a session is linked to before starting work in it.
