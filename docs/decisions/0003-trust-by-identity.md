# 0003 — Trust by numeric identity, never by text

**Status:** Accepted, 2026-11-18. Amended by [0008](0008-pluggable-sources-and-runners.md): in BYO-token mode the runner holds the human's own token, so the no-merge limits are not enforced by the token's permissions alone until a scoped token exists; see 0008 rule 4. Amended by [0010](0010-launcher-merges.md), 2026-12-07: the launcher's own merge step may merge; agents still can't, and the token no longer enforces the limits; the repo's ruleset covers only pushes, force-pushes, deletion and merges without a PR and green checks. Amended 2026-11-29: in BYO-token mode a verdict counts only if the run ledger shows the launcher posted it; see the amendment below. Amended 2026-12-08 (#50): a 👍 on the latest launcher plan from an allowlisted ID counts as `/approve`; see the amendments below. Amended 2026-12-16 (#87): a comment that looks like a mistyped command gets one reply. Amended 2026-12-23 by [0019](0019-digest-issue.md) (#175): the digest issue copies titles and PR text, made harmless and never read back. Amended 2026-12-24 by [0020](0020-auto-approval-label.md) (#177): where a project opts in, a label added by an allowlisted ID approves a plan the planner marked fit; see the amendment below.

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

## Amendment, 2026-12-08: a 👍 on the plan counts as `/approve`

Approving a plan by typing a comment is the one step that still needs a person on every ticket. A 👍 is one click and leaves the thread cleaner, so it counts too. `/approve` is unchanged, and `/changes` stays a comment because it needs text. A 👍 starts a build only when all of these hold:

- it is a `+1` reaction on the **latest plan comment**: the last comment a launcher `pickup` run posted (the ledger lists it) that carries a plan marker. A 👍 on an older plan, on a comment that only quotes a plan marker, or on any other comment does nothing. Any other reaction does nothing;
- the reacting user's **numeric ID** is in `commandUserIds`. A login or display name never counts. The reaction is read from the ticket as it is now, not from the event that rang the doorbell (0008 rule 1), so a forged event, or one for a 👍 that was removed meanwhile, starts nothing;
- the ledger has not acted on that **reaction ID**. The launcher records the reaction a build started from (`triggerReactionId`), as it records `triggerCommentId` for a comment, and under the same rule: not when the run was cancelled or never started, so that 👍 can start it again. Removing a 👍 and adding it again gives a new ID, but a plan that already has a finished build starts nothing more, so a re-added 👍 can't start a second one;
- the rest of what `/approve` needs also holds: no person's `/changes` after the plan, no `/stop` after the plan, the trigger label is on, the issue is open and no PR is open for the ticket.

**Order against `/stop` (and `/changes`).** A comment has a place in the thread; a reaction has only a `created_at`, and adding one doesn't touch the comment. So the rule is by position, and no timestamp is compared: **a person's `/stop` anywhere after the latest plan comment blocks a 👍, whether the 👍 was given before or after that `/stop`.** This is what a `/approve` already follows, and it is stricter than "no `/stop` before the 👍, by time": a `/stop` also cancels a 👍 whose build hasn't started yet. To restart a stopped ticket, add the label again, which starts a new plan that the old `/stop` sits before. For the PR steps (review, fix, merge) of a build a 👍 started, a `/stop` counts if it was posted after the plan the build ran on.

**A 👍 removed after the build started.** The approval stands, as the ledger recorded it. The launcher checked the reaction before it started the build, and a reaction has no body to edit, so removing it later takes nothing back. This is why merge condition 6 differs for the two kinds of approval; see [0010](0010-launcher-merges.md). Stopping later steps is what `/stop` and removing the label are for.

**No self-approval.** In BYO-token mode a run acts as the human and `gh api` is on its allowlist, so a run could react 👍 to its own plan. For comments the ledger stops this, because it lists every comment a run posted and such a comment never counts. Nothing records reactions, and GitHub doesn't say which process added one. So this rests on the **deny list**: `Bash(gh api *reactions*)` and `Bash(gh api *addReaction*)` are denied to every run (`deniedToolsFor` in `src/runners/local.ts`), and the project's `allowedTools` may not allow them. That is **best effort**, like the rest of the list (0008 rule 4): a rule matches the text of a command, so a request spelled another way or read from a file isn't caught. A person who can post as the human could always `/approve`; this doesn't make that worse, but it does add a way for a run that slips past the deny list to approve its own plan. The mitigations that remain are the allowlist, the "issue body unchanged since the plan" rule (0010 condition 6), the reviewer's verdict and the ruleset.

## Amendment, 2026-12-24 (#177): a label can approve, and `/approve` can release a held PR

For a project with `autoApprove` only ([0020](0020-auto-approval-label.md)).

- The auto-approval label counts as approval when its **latest adder's numeric ID** is in `commandUserIds`. An unknown adder approves nothing.
- The fit marker in the plan is text a run wrote, so it approves nothing alone. It is read only from the latest plan a launcher `pickup` run posted.
- **No self-approval by label.** As for a 👍, a run could add the label as the human and nothing records who did. So every run is denied `Bash(gh issue edit:*)`, `Bash(gh pr edit:*)`, `Bash(gh api *labels*)`, `Bash(gh api *addLabelsToLabelable*)` and `Bash(gh api *labelIds*)` (`deniedToolsFor`), which also stops a run reading labels through `gh api`. **Best effort**, as for reactions above.
- A comment on the PR conversation that is only `/approve` releases the PR head that the launcher's held-paths message named. It is the one place `/approve` counts on a PR. Like `/checked` it isn't recorded, so deleting it takes it back.

## Amendment, 2026-12-13: `/retry` and `/answer`

Two more commands restart a stuck step: `/retry` starts the ticket's latest `pickup`, `build`, `review` or `fix` again, and `/answer <text>` does the same for a step that stopped to ask something. They follow every rule above, and add these:

- **The prompt carries IDs, never text.** A restarted run is told only the numeric IDs of the answer comments (`answers=501,502`), and reads each comment itself, as data. Its own rules and the hard rules still win over what an answer says. Answers add up across restarts, and an ID counts only if its comment still stands as a person's `/answer` with text, so an edit or a deletion takes it back.
- **The approval is never replaced.** A restarted `build` keeps the original `/approve` (or 👍) in `triggerCommentId` / `triggerReactionId`, and the `/retry` is recorded in its own `retryCommentId`. The merge gate (0010 condition 6) therefore still reads the approval a person gave, and fails if it was deleted. A restart checks that the approval still stands before it builds.
- **Once per comment, from an allowlisted ID.** The launcher's own comments are told apart by the ledger, as for any command. A command typed while a step is running on the ticket is dropped (`/retry`) or held until that step is recorded (`/answer`), so a run's own question, which carries the human's ID in BYO-token mode, can't be taken for an answer.
- **Where.** Both can be typed on the issue or on the PR conversation of a pipeline PR. `/approve`, `/changes` and `/stop` stay on the issue only.
- **A command that starts nothing gets one fixed-words reply**, recorded as a `reply` run, so an edit to the comment isn't answered twice. The reply never quotes the comment.

## Amendment, 2026-12-23 (#100): `/checked` confirms a phone check

For a project with `preview.holdForPhoneCheck`, `/checked` on the PR conversation confirms a phone check. It follows the rules above (allowlisted numeric ID, never a comment a launcher run posted) and these:

- It is the whole comment. Words after it, or below it, confirm nothing.
- It counts for the head named by the newest launcher preview comment or waiting message before it (by comment ID), and for no other head.
- It isn't recorded: the merge gate reads it from the PR each time, so deleting it before the merge takes it back.
- A `/checked` on the issue, or a mistyped one, gets one fixed-words reply. A comment already answered that way never confirms, even if edited.
- **Known limit in single-identity mode:** a run posts under the human's ID, and the ledger lists its comments only when it ends. A run that wrote `/checked` itself could let a merge through if every other condition became true while it was still running.

## Amendment, 2026-12-16 (#87): a comment that looks like a mistyped command gets a reply

A command that is spelled slightly wrong (`/approve.`, `/approve please`, `/aprove`) used to be ignored, so a person could think a plan was approved when nothing had started. It now gets **one fixed-words reply**, and still starts or stops nothing. What is accepted as a command doesn't change, and the launcher never guesses what was meant.

- **What counts as a near miss.** On the line commands are read from (the first non-empty line, outside a fenced block), a word of letters only after the slash that is a known command with something wrong after it, or one edit away from one (a letter missing, extra or wrong, or two swapped). Anything with a `/`, `-`, `_`, digit or inner dot in that word (paths, file names), a word two edits away, a short list of ordinary words (`/shop`, `/step`, `/top`) and a command that isn't on that line get silence.
- **Same guards as any command.** The author's numeric ID is in `commandUserIds`, the comment isn't one a launcher run posted (the ledger decides, as above), the issue is open with the trigger label on, and the ticket isn't stopped. A comment the ledger already holds as answered gets nothing: the reply is recorded as a `reply` run against the comment, so an edit, a repeated event or a restart doesn't answer it twice.
- **On the PR conversation** only a mistyped `/retry` or `/answer` is answered, on the PR (and, since #100, a mistyped `/checked` where `preview.holdForPhoneCheck` is on), because the other commands don't count there when spelled right.
- **While a step is running on the ticket** the decision is held until the step is recorded, as for `/answer`: in BYO-token mode the run's own comments carry the human's ID, and only the ledger can tell them apart.
- **The words are fixed.** They name the accepted form, say that nothing was started or stopped and to post a new comment, and never quote the comment, so nothing from GitHub text reaches a comment. Only the `onComment` path checks that a comment was answered, so an edited `/approve.`, `/retry!` or `/answer.` starts nothing. An edited `/stop.` or `/changes.` still counts where those are read: `/stop` stops the ticket (the safe side, the merge included), and `/changes` blocks a later `/approve` or 👍 on that plan. The `/approve`, `/retry` and `/answer` replies therefore say an edit isn't read, and the `/stop` and `/changes` ones only say to post a new comment.
