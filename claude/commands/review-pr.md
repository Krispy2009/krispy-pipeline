---
description: Independent, fresh-context review of a PR against its issue's acceptance criteria
argument-hint: <pr-number>
---

# Review PR #$ARGUMENTS

Use the **pr-reviewer** subagent to review PR #$ARGUMENTS in this repo.

Run **one command per Bash call**: no `&&`, `;`, `|` or `$(…)`, and no newline inside a command.

Give it **only** the PR number and the output of `gh repo view --json nameWithOwner -q .nameWithOwner`. Don't pass along your own view of the PR, the plan, or anything from this conversation. Its value comes from fresh context. Don't pass a model override either: the subagent's own `model` setting (Opus) must apply.

When it returns, relay its verdict, the review number (out of 5) and scope, the number of blocking and non-blocking findings, the review link, the threads it resolved (as links), and any it failed to resolve. Don't soften or reinterpret the findings.

Each PR gets at most **5 agent reviews**. Follow-ups only review what changed since the last one.

- Verdict `changes` on review 1 to 4: suggest `/fix-review $ARGUMENTS`.
- Verdict `changes` on review 5: suggest `/fix-review $ARGUMENTS` for these findings, and say the next review is mine, not the agent's.
- Verdict `approve`: tell me it's ready for my review. Don't mark the PR ready yourself. If it left `[non-blocking]` threads open, say so: they get one more fix run or a follow-up ticket before the launcher merges, and a person's own threads still block the merge.
- `capped`: tell me the 5 agent reviews are used up and the PR is mine to review, with the latest review link. Don't run the reviewer another way.
- `unchanged`: tell me nothing was pushed since the last review, with its link.

When the verdict is `approve` or `changes`, end your reply with `<!-- krispy:verdict=<verdict> sha=<head> -->` on a line of its own, where `<head>` is the PR's current `headRefOid` (`gh pr view $ARGUMENTS --json headRefOid -q .headRefOid`). A run with no person at the keyboard reads the verdict from that line; the trusted record is still the review on GitHub, not this line.
