# Decisions

These are binding for humans and agents. A plan that contradicts one must say so and ask, and the reviewer flags any unflagged contradiction.

New decision: copy the shape of an existing ADR, take the next number, and set status to `Accepted` or `Superseded by NNNN`.

| # | Decision | Status |
|---|---|---|
| [0001](0001-polling-first.md) | Poll GitHub; no inbound connections | Superseded by 0008 |
| [0002](0002-public-engine-private-config.md) | Public engine, private config | Accepted, amended by 0008 |
| [0003](0003-trust-by-identity.md) | Trust by numeric identity, never by text | Accepted, amended by 0008 and 0010; amended 2026-11-29 (ledger trust for verdicts); amended 2026-12-13 (`/retry` and `/answer`); amended 2026-12-16 (#87: a mistyped command gets one reply); amended 2026-12-23 (#100: `/checked` confirms a phone check) |
| [0004](0004-ticket-is-the-contract.md) | The issue body is the contract | Accepted, amended 2026-12-13 (a section for people comes first) |
| [0005](0005-human-merges.md) | A human merges, always | Superseded by 0007 |
| [0006](0006-ci-without-secrets.md) | CI on GitHub Actions, without secrets | Accepted |
| [0007](0007-supervised-merge.md) | A human merges, or explicitly asks for the merge | Superseded by 0010 |
| [0008](0008-pluggable-sources-and-runners.md) | Pluggable event sources and runners | Accepted, amended 2026-12-22 by 0014 (one automatic second try); amended 2026-11-29 (delivery; dedupe by object); rule 4 amended by 0010; amended 2026-12-13 (`/answer` ids; claims for in-progress work); amended 2026-12-15 (failure codes); amended 2026-12-16 (`setup` commands run before `build` and `fix`); amended 2026-12-16 (a `build` or `fix` that asks a question keeps its edits); amended 2026-12-16 (#65: the sweep); amended 2026-12-16 (#66: the `sync` command); amended 2026-12-17 (#83: edits that didn't apply survive a second question); amended 2026-12-17 (#93: what `setup` changed isn't saved with a run's edits); amended 2026-12-19 (#96: a third plug point, `Previewer`; the Expo token comes from the keyring, see 0012); amended 2026-12-20 (#116: the ledger and active store are read forward-compatibly; unknown records are kept, out of every decision, and pause their ticket); amended 2026-12-21 (#109: a usage limit pauses the queue and the step runs again by itself, recorded as a clean stop); amended 2026-12-21 (#119: the launcher chooses each step's model, and run records carry it); amended 2026-12-22 (#115: an optional `Notifier` tells a person when a ticket waits for them); amended 2026-12-22 (#151: also when a command or a hand-posted plan starts nothing); amended 2026-12-22 (#124: a `build` or `fix` that times out, crashes or ends without a result keeps its edits); amended 2026-12-22 (#153: so does one that hits the usage limit or is refused a command); amended 2026-12-22 (#145: the log says when a refused command is one the launcher always denies) |
| [0009](0009-review-budget.md) | Five agent reviews per PR, follow-ups review only the new diff | Accepted, amended 2026-12-16 (a conflict fix counts, see 0011); amended 2026-12-16 (#85: the cap is 5, an approval leaves non-blocking threads open); amended 2026-12-22 (#111: a failing check is a blocking finding, see 0015); amended 2026-12-22 (#108: a fix leaves out-of-scope non-blocking findings open without asking) |
| [0010](0010-launcher-merges.md) | The launcher merges an approved, green PR | Accepted, supersedes 0007; amended 2026-12-16 (the gate waits for a clean merge, see 0011); amended 2026-12-16 (#85: open reviewer threads get one extra fix, then a follow-up ticket); amended 2026-12-16 (#81: failing checks on an approved head are told once); amended 2026-12-19 (#96: a project with a `preview` block merges after one preview attempt, see 0012); amended 2026-12-21 (#112: failing checks on an approved head get one `fix` first, see 0013); amended 2026-12-23 (#100: a project can hold the merge for a phone check) |
| [0011](0011-sync-conflicting-prs.md) | A conflicting PR gets one automatic `sync` per head and base tip | Accepted, amended 2026-12-22 by 0014 |
| [0012](0012-phone-app-previews.md) | A phone-app PR gets screenshots, and a phone update when it's safe, before it merges | Accepted, amended 2026-12-23 (#98, #100) |
| [0013](0013-fix-failing-checks.md) | An approved head whose checks fail gets one `fix` run | Accepted, amended 2026-12-22 by 0014 |
| [0014](0014-one-automatic-retry.md) | A step that fails in a way that may pass is tried once more by itself | Accepted, amended 2026-12-22 (#124: a crashed run's edits are kept) |
| [0015](0015-review-waits-for-checks.md) | A new head is reviewed once its checks have finished | Accepted, amends 0009 |
| [0016](0016-launcher-runs-from-its-own-copy.md) | The launcher runs from its own copy of the repo | Accepted |
| [0017](0017-three-github-apps.md) | Three GitHub Apps: a builder, a reviewer and the launcher, with keys in the keyring | Proposed (#125) |
