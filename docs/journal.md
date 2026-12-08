# Build journal

Surprises and failures from building this pipeline, newest first, written down before they fade.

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
