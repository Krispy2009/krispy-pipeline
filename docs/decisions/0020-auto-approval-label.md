# 0020 — A label can approve a low-risk plan in advance

**Status:** Accepted, 2026-12-24 (#177). Opt-in per project. Amends [0003](0003-trust-by-identity.md) (a third way to approve), [0008](0008-pluggable-sources-and-runners.md) (two more `Tracker` reads) and [0010](0010-launcher-merges.md) (condition 6, and one more condition for an auto-approved build).

## Context

[0010](0010-launcher-merges.md) moved the human gate to the start: a person approves every plan. For a small, low-risk ticket that approval is often a tap on a plan with nothing to decide, and the ticket waits until the person looks. 0010 said removing plan approval is a separate decision. This is that decision, for tickets a person marks one by one.

## Decision

A project may set `autoApprove: { label, holdPaths }`. Without it nothing changes. `label` must differ from `triggerLabel`, and `holdPaths` must hold at least one glob.

**The label approves a plan** only when all of this holds, each read from GitHub and the ledger, never from an event:

- the label and the trigger label are on the open issue, and the label's latest adder is in `commandUserIds`;
- the latest `pickup` run ended `done` and posted this plan, and the body is the one it was written from;
- the issue was last edited **strictly before** both the label and the start of that `pickup`;
- the plan says it is fit: its last line is the plan marker, the line above is `<!-- krispy:auto=fit -->`, and there is no other `krispy:auto` line outside fenced code;
- no `/stop` or `/changes` from an allowlisted ID since the `pickup` was decided;
- no comment on the issue by an ID that is neither allowlisted nor a launcher run's.

Anything that can't be read approves nothing. The `pickup` command writes `fit` only for a plan with no question, no choice for the person, no warning, nothing kept for a person at review, no contradicted decision, no ignored instruction and only commands the project allows.

A label-approved build is recorded with `approvedBy: "label"`. It is checked again just before it starts. A person's `/approve` or 👍 that still stands is preferred on a restart.

**The merge** of such a build asks the label again, in place of an approval comment: the label is still on the issue and its latest adder is allowlisted, the issue is unedited as above, and no `/stop` or `/changes` came since. A removed label or another adder is handed back. A read that failed only waits.

**Held paths.** An auto-approved PR that changes a file matching `holdPaths`, under its old or new name, isn't merged by itself. Nor is one whose list of files can't be known to be complete. The launcher says so once per PR and head (a hand-back of kind `hold-paths`), naming the globs from the config and never a file. A comment on the PR conversation that is only `/approve`, from an allowlisted ID and posted after that message, releases that head only. Fixes, conflict repairs and moved findings don't wait for it. A phone check ([0012](0012-phone-app-previews.md)) is asked for after the release.

## Consequences

- **Nobody reads the plan before it is built and, outside the held paths, before it merges.** The reviewer's verdict and CI are the gate, as for any merge, and now the plan's fitness is the planner's own judgement of its own plan.
- **The hold is by path only.** A risky change in a file the list doesn't name merges by itself. The list is the project's to keep.
- **Text is still the way in.** The label covers the body as it was when the label was added. An edit, or a stranger's comment, stops the approval.
- **A protected default branch matters more** ([0010](0010-launcher-merges.md)). Without a ruleset, a build nobody approved in person runs with a token that can push straight to the default branch.
- **One identity is weaker.** In BYO-token mode a run posts and labels as you, so a run allowed `gh api` could add the label to another ticket. The runner's deny list refuses the usual ways of adding a label ([0003](0003-trust-by-identity.md)), but it is best effort. Separate Apps ([0017](0017-three-github-apps.md)) close this.
- Adding the label to a plan that is already waiting approves it, at the next sweep. With `sweepMinutes: 0` it isn't noticed until something else decides the ticket.
- **Rolling back:** remove `autoApprove` first, because an older launcher refuses a config with the key. The ledger and `active.json` gain `approvedBy`, and the ledger a `hold-paths` hand-back kind. A launcher with #116 keeps those records, ignores `approvedBy` (so it won't merge a label-approved PR) and leaves a ticket with a `hold-paths` record alone. One from before #116 refuses the files.
