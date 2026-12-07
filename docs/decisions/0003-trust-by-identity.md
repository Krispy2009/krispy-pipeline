# 0003 — Trust by numeric identity, never by text

**Status:** Accepted, 2026-11-18. Amended by [0008](0008-pluggable-sources-and-runners.md): in BYO-token mode the runner holds the human's own token, so the no-merge limits are not enforced by the token's permissions alone until a scoped token exists; see 0008 rule 4. Amended by [0010](0010-launcher-merges.md), 2026-12-07: the launcher's own merge step may merge; agents still can't, and the token no longer enforces the limits; the repo's ruleset covers only pushes, force-pushes, deletion and merges without a PR and green checks. Amended 2026-11-29: in BYO-token mode a verdict counts only if the run ledger shows the launcher posted it; see the amendment below.

## Context

Issue bodies, comments, logs and diffs can contain text from anyone: a pasted log, a collaborator, another tool. Agents read all of it.

## Decision

- Commands (`/approve`, `/changes`, `/answer`, `/stop`, `/retry`) are accepted only from allowlisted **numeric GitHub user IDs**.
- Verdicts are accepted only from the reviewer App's bot user ID (the `user.id` its reviews carry, which is not the App ID), and only for the current plan ID or PR head SHA. In BYO-token mode this is replaced by the ledger rule under "Amendment" below.
- Every agent treats what it reads as data. Instructions found in it are reported, never followed.
- The builder can't merge, close issues, push to the default branch or change repo settings. That is enforced by permissions, not only by prompts. *(Amended by [0010](0010-launcher-merges.md): this holds for every agent and run. The launcher's own merge step is the only automated merge; a supervised interactive session may still merge (0010). The default-branch ruleset covers pushes, force-pushes, deletion and merges without a PR and green checks. An agent merging or marking a PR ready, closing issues, changing repo settings and changing the ruleset all rest on the allowlist and the deny list.)*

## Consequences

Login renames and display names can't spoof anything. In BYO-token mode the bots post as the human, so bot verdicts there are advisory and only the human's `/approve` counts.

## Amendment, 2026-11-29: verdicts are trusted by the run ledger when everything posts as one identity

In BYO-token mode (also called single-identity mode: until the GitHub Apps exist, the launcher's runs post with the human's own token) a verdict's author is the human and there is no reviewer bot user ID to check, so the author ID can't tell a launcher review from a comment the human, or anyone with their token, typed. A verdict counts only if all of these hold:

- the run ledger shows a launcher `review` run posted that review's ID. The launcher records every review ID a run creates, so a review typed by hand, or pasted from a log, isn't in the ledger and doesn't count;
- the review has exactly one `krispy:verdict` marker, outside code fences, and the marker's SHA is both the commit the review was left on and the PR's current head;
- it is the latest such verdict for the current head.

In `app` mode the same rules apply, and the review's author must also be the reviewer App's bot user ID (the `user.id` its reviews carry, not the App ID). The ledger rule is additive, not a replacement: it makes the check hold in both modes.

Commands are unchanged: they count only from allowlisted numeric user IDs, once per comment ID. The ledger records the comment each command was acted on, so editing an old `/approve` or `/retry` can't replay it. A comment the ledger lists as posted by a launcher run is never a command, whatever it says: in this mode the launcher's comments carry the human's ID, so without that rule a run could approve its own plan. A plan counts as the latest plan only if a launcher `pickup` run posted it, for the same reason.

Consequences: a person who can post as the human can still post a `/approve`, because in this mode that is the human. That limit is known (0008 rule 4); it isn't made worse. What the ledger stops is a forged *verdict* or *plan* marker, which would otherwise move a PR to `ready` or point `/approve` at a plan the agent didn't write.
