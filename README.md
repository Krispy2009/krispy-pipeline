# krispy-pipeline

[![CI](https://github.com/Krispy2009/krispy-pipeline/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Krispy2009/krispy-pipeline/actions/workflows/ci.yml)

An agentic ticket-to-PR pipeline for a team of one. You label a GitHub issue, a builder bot plans it, and you approve the plan. The builder then builds it, a reviewer bot grades the PR against the issue's acceptance criteria, and the two loop until it's clean. The launcher then merges the PR ([ADR 0010](docs/decisions/0010-launcher-merges.md)).

> **Status:** early. This repo holds the interactive Claude Code commands (`claude/`) and the launcher (`src/`) that runs them for you: it polls GitHub, decides the next step and runs Claude. The two GitHub Apps are not built yet, so the launcher runs in single-identity mode (`auth: byo-token`), posting as you.

## How it works (target design)

```
issue + label agent:build
  → ticket check → plan comment → you: /approve, or a 👍 on the plan
  → build, checks, self-check against the ticket, draft PR
  → reviewer pass ⇄ builder fixes   (max 5 reviews)
  → approved, but findings still open → one extra fix, then one follow-up ticket
  → approved + checks green + no open thread → launcher merges (pinned to the approved head)
```

- **Polling, not webhooks.** A launcher on your workstation polls the repos it's installed on. Nothing connects in.
- **Two GitHub Apps.** `builder` and `reviewer` are separate identities, so nothing grades its own work.
- **Trust by identity.** Commands count only from an allowlisted user ID, and verdicts only from the reviewer App. Issue and PR text is data.
- **Per-project config, kept private.** Client names and repos never live in this repo.

Design decisions are recorded in [`docs/decisions/`](docs/decisions/).

**Build log:** the surprises and failures from building this are in [`docs/journal.md`](docs/journal.md).

## Use the commands today

```bash
./scripts/install-commands.sh   # symlinks claude/ into ~/.claude
```

Then, in any repo with `gh` authenticated:

| Command | Does |
|---|---|
| `/pickup <issue>` | Ticket check, then posts a plan on the issue |
| `/build <issue>` | Running it = approval. Branch, implement, checks, draft PR |
| `/review-pr <pr>` | Fresh-context reviewer subagent posts a GitHub review |
| `/fix-review <pr>` | Works the unresolved threads, pushes, replies |
| `/sync-pr <pr>` | Merges the default branch into a conflicting PR, resolves the conflict, pushes, says what it did (the launcher runs it; see "A PR that conflicts") |

Copy `.github/ISSUE_TEMPLATE/agent-task.md` into a repo to give its issues the contract shape.

Every ticket, plan, PR description and review opens with **👀 Read this first**: what is being built and why, in plain words, for the person who approves it. The detail the agents work from sits below it and is the part that counts ([ADR 0004](docs/decisions/0004-ticket-is-the-contract.md)).

## Run the launcher

The launcher polls the repos in your project configs and carries each labelled ticket from plan to a merged PR. It posts as you (`auth: byo-token`), using the token `gh` keeps in your OS keyring. Its own merge step is the only automated merge (ADR 0010); agent runs never merge.

The flow for one ticket: you add the trigger label → `/pickup` posts a plan → you comment `/approve` or put a 👍 on the plan comment → `/build` opens a draft PR → the reviewer reviews each new head, and `/fix-review` works a `changes` verdict (at most 5 reviews) → the launcher merges an approved, green PR, after one extra fix and a follow-up ticket for any reviewer findings still open (see "Review threads"). `Closes #N` in the PR closes the issue.

**Set up once**

1. Log in: `gh auth login`. The token must be in the keyring; don't use `--insecure-storage`.
2. Copy `config/project.example.yaml` to `~/.config/krispy-pipeline/projects/<id>.yaml` and fill it in. Set `auth: byo-token` and your numeric user ID in `commandUserIds`. All projects must share one `triggerLabel`.
3. Optional: copy `config/launcher.example.yaml` to `~/.config/krispy-pipeline/launcher.yaml`. Without it you get `sources: [polling]` and `runner: local`.
4. Install the commands the runs use: `./scripts/install-commands.sh`.

**Try it in a terminal**

```bash
pnpm start     # builds, then runs dist/main.js; Ctrl-C stops it cleanly
```

**Run it as a service** (Linux, `systemd --user`)

```bash
pnpm build
cp deploy/krispy-launcher.service ~/.config/systemd/user/   # then edit the Node path and the clone path in it
systemctl --user daemon-reload
systemctl --user enable --now krispy-launcher
loginctl enable-linger "$USER"                              # keep it running when you're logged out
```

| To | Run |
|---|---|
| Check it | `systemctl --user status krispy-launcher` |
| Follow the logs | `journalctl --user -u krispy-launcher -f` |
| Restart after `git pull && pnpm build` | `systemctl --user restart krispy-launcher` |
| Stop | `systemctl --user stop krispy-launcher` |

- **State** lives in `~/.local/state/krispy-pipeline/` (`$XDG_STATE_HOME`): `cursor.json` (what the poller has seen), `runs.json` (the run ledger) and `active.json` (the steps queued or running right now, so a restart can pick them up). The launcher refuses to start on a ledger or an `active.json` that isn't valid JSON or holds a bad value in a field it knows. Fix or move such a file; the launcher never starts from an empty one on its own.
- **Rolling back (#116).** From this version on, a launcher reads `runs.json` and `active.json` without refusing what a newer one added. An extra key on a record is left in the file and ignored. A record or claim whose command, outcome or failure code this version doesn't have is kept in the file as it is, takes no part in any decision, is never run, and is counted in one `warn` line at start (counts and `repo:issue` only). Its ticket is **left alone**, with no decision, sweep or recovery, until a launcher that knows the record runs again, because what the record used up (an approval, a retry) can't be seen from here. `pnpm stats` counts such records in its outcomes table and in one line, and nowhere else. So to go back to a version that has this change, restart it. A launcher from **before** this change still refuses any field or record kind that is newer than itself (`runId`, `failureCode`, `sync`, `baseSha`, `followup`, `preview` and the rest), so to go back past it move `runs.json` and `active.json` aside first; it then starts with an empty ledger and may start steps again that were finished, so check the open tickets.
- **Logs** in a terminal (`pnpm start`) are coloured, with a time and an icon per line: 📋 pickup, 🔨 build, 🔍 review, 🔧 fix, 🙋 handed back to you, 🔔 a reminder about a plan you posted by hand, 🎉 merged, 💤 nothing to do, ✅ / ❌ / ⏰ how a run ended. Set `NO_COLOR=1` to keep the icons and drop the colour. Under systemd, or when piped, lines are plain. Both go through one redaction helper that masks GitHub tokens and bearer headers. In journald, errors carry priority 3, so `journalctl -p err` shows them. A line saying `LOST DOORBELL` (🚨 in a terminal) means the launcher gave up on one event after retrying. With the sweep on (next bullet) the next round looks at that ticket anyway; with `sweepMinutes: 0` nothing rings again for it until something else happens on that ticket, so look at the ticket.
- **The sweep (#65).** Every `sweepMinutes` (default 5; `0` turns it off; at most 1440) the launcher lists the open tickets that carry the trigger label, plus the open ones with a pipeline PR, reads each one as it is now and does what the event path would have done if no doorbell had been missed: build an `/approve` or 👍 that came while it was off, start a plan from a label added while it was off, review a PR head nobody reviewed, run `/fix-review` on a verdict nobody acted on, merge an approved green PR through the merge step (ADR 0010), and hand a stuck ticket back. The first round runs at start, once the interrupted work is recovered; the next waits `sweepMinutes` after the previous round **ended**. It only reads GitHub (about one list and one read per open ticket per round, and it pauses for a rate limit). Each step it starts is logged as a `warn` line `sweep rescue: …` with the repo, issue, step and how long the ticket sat idle; a round with nothing to do logs one `info` line. **A rescue isn't always a missed event.** A ticket that changed in the last two minutes is left to the normal path, but that only looks at comments, recorded runs and the label. A new PR head, checks turning green and a 👍 aren't seen, so a review or conflict fix of a new head, a merge or failing-checks hand-back after checks finish, and a build from a 👍 can be logged as a rescue when the poller was seconds from taking the step, with an idle time counted from the last thing the sweep can see. The sweep never retries a failed step by itself: a step that failed or stopped to ask is said once (not if you stopped the ticket with `/stop` after the run), and only your `/retry` or `/answer` starts it again, also after a crash that left no end time for the run. A label counts as acted on if a plan run ended after it was added, so the same label starts no second plan after a restart; adding it again afterwards starts one. A ticket with a run in progress, or with a claim in `active.json`, is left alone. A comment the launcher posted but couldn't record is not repeated until the next start. Checks that stay pending or unknown for over an hour on an approved PR get one hand-back, and a PR whose approved head has failing checks gets one right away (see "When it won't merge"); the sweep never starts a fix because checks fail. A `cancelled` run posts nothing. **Upgrading:** the first round looks at every open ticket with the trigger label, so one that has no plan on record **gets planned**, and `runs.json` moved aside makes every open ticket look unplanned or unreviewed. An approved, green PR whose last review thread is resolved is merged by the sweep without anything prompting it, as the event path would.
- **Approving with a 👍.** A 👍 on the launcher's latest plan comment counts as `/approve` of that plan, if it comes from an ID in `commandUserIds` (ADR 0003, amended 2026-12-08). Any other reaction, or a 👍 on any other comment, does nothing. The poller reads the reactions on each plan that is waiting for approval, one extra request per such ticket per poll. Each 👍 starts at most one build: remove and add it again and the new 👍 is judged afresh, but it starts nothing on a plan that was already built. A `/stop` or a `/changes` after the plan blocks a 👍 as it does a `/approve`, whichever came first, because a reaction has no place among the comments. Once the build started, removing the 👍 changes nothing: the merge gate goes by what the ledger recorded. `/changes` stays a comment, since it needs text. **An edited issue (#106).** A `/approve` or a 👍 starts a build only if the issue body is still the one the plan was written from. If it was edited since, or the plan's record has no body hash, the launcher posts **one** reply in fixed words (the issue changed since the plan; comment `/changes` and say what changed to get a new plan) and starts no build. The reply is recorded against that comment or reaction, so a repeated event, a restart or the sweep doesn't post it again, and that approval doesn't start a build later even if you undo the edit: approve the new plan, or post a new `/approve`. A `/retry` of a build gets the same reply, recorded against the `/retry`.
- **A plan you posted by hand.** The launcher only acts on a plan one of its own `pickup` runs posted (ADR 0003), so a 👍 or `/approve` on a plan from a hand-run `/pickup` starts nothing. When it sees such a plan comment, it posts **one** reminder on the issue: it has no record of posting that plan, so approving it won't start a build; to have the launcher post its own plan, add the project's trigger label (if the label is already on, remove and re-add it, since only adding it starts a plan); or run `/build <issue>` by hand to use your plan. It does this only for a plan marker in a comment from an ID in `commandUserIds`, on an open issue with no open PR, and for a plan no `pickup` run recorded. It is recorded in the ledger as its own `remind` entry, once per ticket, so a restart, an edit to the comment or a second hand-posted plan posts nothing more, and it doesn't count towards the plan or review limits or hide the hand-back when the plan rounds run out. The launcher's own plan never gets it: while a `pickup` is running on a ticket, a plan comment seen meanwhile is held until that run is recorded. The comment copies nothing from your plan, and a 👍 or `/approve` on a hand-posted plan still starts no build. `pnpm stats` leaves these entries out.
- **Setup commands (`setup`).** A project's `setup` list (install packages, start the database, migrate) is run by the launcher, in order, in the run's fresh worktree, **before Claude starts**, for `build`, `fix` and `sync` runs only (a `sync` merges the default branch into a conflicting PR, so it runs your setup commands too, migrations included). `pickup` and `review` runs skip it: they don't need packages, so they stay fast and still work when setup is broken. The commands are not the agent's, so they need no `allowedTools` rule. Each one runs with `/bin/sh -c` and stdin closed, in an environment that is the launcher's own **without any GitHub token variable** (`GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GH_HOST`, and the like) and with `SLOT=1` added, so `${SLOT}` works in a command and in the scripts it calls. The slot is always 1 because the launcher runs one job at a time, so all tickets of a project share one set of containers. Setup shares `limits.runMinutes` with Claude: the clock starts before the first command and Claude gets what is left, and a run that used it all ends as `timeout` without starting Claude. A process a command leaves in the background is stopped when that command ends, so use `docker compose up -d`, not `&`. One that detaches into its own session (`setsid`) is not stopped: the launcher stops waiting for it a moment after the command ends. If a command exits nonzero, is ended by a signal or can't be started, the run stops there: later commands and Claude never start, the worktree is kept, the log names the command (its position and the text) and shows the last 4096 characters of its stdout and of its stderr with the token removed, and the ticket gets one comment (the `setup-command` reason below). Nothing from a command's output goes into a comment. A stop or a timeout during setup ends the run as `cancelled` or `timeout`, as for Claude. Edits an earlier run left when it stopped to ask something are put back **after** setup, never before it (see "When a run stops to ask something"). Each setup process is recorded for a restart like Claude's is, so a launcher that died during setup stops it at the next start (#64). **This is not a sandbox.** The token isn't in the command's environment, but a command runs as the launcher's user and could still ask `gh` for it, and on a `fix` the worktree is the PR's branch, so a script the PR changed (an install script, say) runs too. List only commands you trust. **Upgrading:** a `setup` list that is already in a project config has never run. It starts running at the first `build` or `fix` after you upgrade, migrations included, so read each list before you restart the launcher. The list is read when the launcher starts, so restart it after changing one.
- **The allowlist check (#103).** A build is refused any command its project's `allowedTools` doesn't allow, and used to find that out halfway. Now the launcher writes the project's allow rules and the always-denied rules, one per line (`allow <rule>`, `deny <rule>`), to `.krispy/allowed-tools.txt` in the worktree of each `pickup` run, and nothing else: no token, no path, no other config. The file is readable only by you, `.krispy/` is kept out of git, and it is never logged. The plan lists the commands the build will need, compares each with the rules, and for any that no rule allows asks a blocking question that names the rule to add. Add it to the project's config, **restart the launcher** (config is read at start), then `/answer`. A bare interpreter (`node`, `python`, `sh`) can't be allowed, so the plan uses a package script or asks. The file holds rules only, so the plan can't see the project's `setup` list: an install `setup` already does may still be asked about, and one answer settles it. A hand-run `/pickup` has no file, so it skips the check and says so in the plan. A `build`, `review`, `fix` and `sync` get no file. **Upgrading:** run `./scripts/install-commands.sh` again, or runs keep the old `/pickup` and skip the check.
- **When a run fails.** A `pickup`, `build`, `review` or `fix` run that ends `failed` or `timeout` (it crashed, couldn't start, or ran past `runMinutes`) gets one comment saying which step it was, **why it failed and what to do about it** (the table below), so the ticket doesn't look like it is still working. A `pickup` or `build` comment goes on the issue; a `review` or `fix` comment goes on the PR (on the issue if the PR is no longer open). It is the same hand-back the launcher uses elsewhere, recorded in the ledger against that run, so a run is reported once. To restart the same step, comment `/retry` on the issue or on its PR (see "Commands" below). The runner names the reason as a **failure code** from a closed list, and the launcher turns it into fixed sentences: the run's own text, an error's message, Claude's stderr and local paths are never copied into a comment. The only values from outside that appear are the step, `limits.runMinutes`, the time the run started (UTC) and, for `branch-in-the-way`, the PR's branch name, and only if it is a name a run could have worked on. The code is also in the ledger (`failureCode`) and in the "run finished" log line, and `pnpm stats` lists failures by code. A failure with no code, or one the launcher doesn't know, gets the general wording and a pointer to the log. The launcher doesn't retry on its own after a reset. A `cancelled` run (you stopped the launcher) posts nothing: the run is cut off by the stop, and it carries on by itself at the next start (see the next bullet), so a stop never makes the ticket look failed. The failure comment doesn't count towards the plan or review limits.

  | Reason (`failureCode`) | Kind | What happened | What to do |
  |---|---|---|---|
  | `branch-in-the-way` | 🛠️ fix first | The launcher's clone has a local branch with the PR's name that it didn't make, and it won't replace it in case it holds someone's work. | On the launcher machine, in the project's clone, run `git branch -d <the branch the comment names>`. If git refuses, look at the branch before deleting it. Then `/retry`. |
  | `workspace` | 🛠️ fix first | It couldn't prepare a copy of the repo: a failed fetch, a missing branch, a full disk. | Check the network, the disk and that the PR's branch still exists; the log has git's reason. Then `/retry`. |
  | `no-token` | 🛠️ fix first | It couldn't read the GitHub token (see "Keyring under systemd" below). | Log in on the launcher machine to unlock the keyring, or run `gh auth login`. Then `/retry`. |
  | `setup` | 🛠️ fix first | The project's settings on the launcher machine failed the launcher's checks (a bad `allowedTools`, a workdir that isn't a clone of the repo). | Fix the setting the log names, **restart the launcher** (it reads settings only at start), then `/retry`. |
  | `setup-command` | 🛠️ fix first | One of the project's `setup` commands failed, so Claude Code wasn't started (see "Setup commands" above). Earlier commands in the list did run. | Find the command and its output in the launcher's log, fix the cause, restart the launcher if you changed the `setup` list, then `/retry`. |
  | `could-not-start` | 🛠️ fix first | Claude Code couldn't be started. | Install it, or fix the `PATH` the launcher runs with, restart the launcher, then `/retry`. |
  | `usage-limit` | ⏳ wait | Claude Code hit its usage limit. | Wait for the reset, then `/retry`. |
  | `crashed` | 🔁 retry | Claude Code stopped with an error, or without a final result. | `/retry`; the log has the details. |
  | `no-result` | 🔁 retry | A `pickup` or `build` ended cleanly but without the marker that says what it produced. | Look at the ticket for anything it posted, then `/retry` if there is nothing. |
  | `tool-refused` | 🛠️ fix first | The run was refused a command (or tool) its project's `allowedTools` doesn't allow, and didn't end `done`. Whatever it printed, even a question, counts as this: a comment can't change what is allowed, so there is nothing to `/answer`. A run that was refused something and still finished `done` stays `done`. | Find the refused command in the launcher's log (`<step> #<n> was refused Bash: <command>`, token removed; it is never in a comment), add a rule for it to the project's `allowedTools` if it should be allowed, **restart the launcher**, then `/retry`. |
  | `timeout` (an outcome, not a code) | 🔁 retry | The run was still going after `limits.runMinutes`. | `/retry`. A ticket that times out twice probably needs splitting. |

  A 🛠️ comment says "nothing was started, so no work was lost" (for `setup-command`: "Claude Code wasn't started", because the commands before the failing one did run) and that `/retry` won't help until you have done the steps. `tool-refused` is the exception: the run did start, so its comment says, like the others below, that `/retry` starts the step again and that anything it hadn't pushed is thrown away (a run that ends `tool-refused` saves no edits, unlike one that stops to ask). The others say that `/retry` starts the step again and that anything it hadn't pushed is thrown away. A `/retry` that fails for the same reason is a new run and gets its own comment. A step that couldn't start for `no-token` or `setup` is thrown, not failed: it leaves its `/approve`, 👍 or `/retry` unused, so the same comment starts it once the fault is fixed. One limit: the comment is posted with the same GitHub token the step needed, so a keyring that stays locked, or a network that is down, can stop the comment too. The code is still in the ledger and the log.

  **Upgrading (#104).** Run `./scripts/install-commands.sh` again, or runs keep the old command words and may still post a question about a refused command; the launcher ends such a run as `tool-refused` either way once it is upgraded. The ledger gains the new code, so a launcher from before #116 refuses a `runs.json` that holds it (move `runs.json` and `active.json` aside first, see "Rolling back"); a launcher with #116 keeps the record and leaves its ticket alone. `pnpm stats` lists `tool-refused` among the failures by code.
- **When a run stops to ask something.** A `pickup`, `build` or `fix` run that needs a decision from you posts its question as a comment on the **issue**, starting with `❓ **I need a decision from you**`: what it was doing, the question, the options with the one it recommends, and what happens next for each. A `fix` run's question goes on the issue too, not the PR, so there is one place to look. The launcher then checks that the comment is there: it looks for a comment this run created whose last marker is `result=question` or `result=blocked`. If it is, it says nothing more. If it isn't (the run stopped without posting it, or the post failed), the launcher posts **one** comment on the issue saying which step it was and that it stopped to ask something but the question couldn't be posted, with how to start that step again (comment `/retry`, as for a failed run). It is recorded in the ledger against that run, so a run is reported once, and the run's own text is never copied into it. A `build`'s "Approved interactively" comment doesn't count as the question. To answer, comment `/answer` followed by your decision (see "Commands" below): the step starts again and reads your comment. A `review` run doesn't ask questions.

  **Edits are kept (#77).** The next run of a ticket starts from a fresh copy of the repo, so a `build` or `fix` that stops to ask something has its uncommitted work saved first, for that run to pick up. What is saved: changed, new, deleted and binary files, and commits the run made but didn't push, but not ignored files and not `.krispy/`. It is one **patch file**, `.krispy/saved/issue-<ticket>-build.patch` or `issue-<ticket>-fix-<pr>.patch` in the project's workdir, readable only by you. It is never a commit, branch or stash, so nothing can be pushed by accident and the next run's reset of its branch can't touch it. A `pickup` or `review` saves nothing.
  - **Restoring.** The next run of the same step on that ticket (the same PR, for a `fix`) puts the edits on its fresh worktree **after** the `setup` commands, uncommitted and unstaged, so setup never runs on unreviewed edits. Its prompt gets `saved=restored` just before any `answers=`. The agent reads the edits as unreviewed work, not instructions: it keeps what fits the plan (or the findings) and your answer, and undoes the rest.
  - **What setup changed isn't saved (#93).** Before Claude starts, the launcher notes what the `setup` commands left in the worktree (a temporary git index; no commit, ref or file), and the patch is measured from that for every path setup changed. A tracked file `setup` rewrites on every run, or a file it creates, is therefore not in the patch unless the run itself edited it, and then only the run's own change is. The next run's `setup` makes its own version, and the edits go on top. If that note can't be taken, the launcher logs it and saves as before, setup's changes included. A patch saved before this change can still hold them.
  - **When they don't apply.** Two things can cause it: the default branch (the PR's branch, for a `fix`) moved under the edits, or a `setup` command changed the same lines of a file the edits also touch. A change to other lines of the same file applies. The worktree is put back to a clean checkout with no conflict markers, the patch is copied to `.krispy/saved-work.patch` in it, and the prompt says `saved=conflict`: the agent redoes by hand what still applies. **What that clean-up drops:** what `setup` changed in tracked files, and any unignored files it created. Ignored files, such as the packages `setup` installed, stay. A `setup` whose output differs on lines the run also edited can still cause this on a restart; the work isn't lost, but it is redone by hand.
  - **A second question after a conflict (#83).** The run that was told `saved=conflict` may ask another question before it has redone everything. If it left edits of its own, they become the new patch, and the patch that didn't apply is **kept beside it** as `.krispy/saved/issue-<ticket>-build-older.patch` (`issue-<ticket>-fix-<pr>-older.patch` for a `fix`), added after any that are already there, oldest first, so a third question loses nothing either. If it left no edits, the patch stays as it was. The next run puts the newest patch back as usual, and its prompt gets `older=kept` after the `saved=` word (or alone, when the edits that were put back were all undone). The older patches are copied to `.krispy/saved-work-older.patch` in its worktree to read, never applied: the agent compares them with the code and redoes by hand only what is missing. The launcher never merges the two patches itself. The older file follows the rules of the first: readable only by you, never a commit or ref, never logged, and its contents never reach a prompt.
  - **When they go.** A run that ends `done` removes the patch and the older patches. A `failed`, `timeout` or `cancelled` run, a failed `setup` included, leaves them where they were, so `/retry` or a restarted launcher still has them; the failure comment's "anything it hadn't pushed is thrown away" is still true of that run's own edits. A patch not written to for more than **14 days** is removed when any run starts in that project, so an idle project keeps old ones until then, and an `/answer` after that starts clean (the log says which file went). Each file counts from its own last write, so the older file can go before the newest patch. To delete one yourself, remove its file.
  - **After a new plan.** Edits made under an old plan are kept, not dropped: the agent is told to check them against the current plan, and the checks and the review still apply.
  - **Private code.** A patch can hold code or a file that isn't ignored (ADR 0002). Its contents are never logged, only its file name, which is made of numbers.
- **Stopping cancels the run in flight, and the next start carries on.** The run is recorded as `cancelled`, and its `/approve` (or 👍) isn't used up. The step it was doing, and every step still waiting, stay in `active.json`, so the next start runs them again in order. Nobody needs to approve again, and a clean stop doesn't count as a failed attempt.
- **After a crash or a power cut.** A step is written to `active.json` before it is queued, marked as running before Claude starts, and removed after its ledger record is written. If the launcher dies in between, the next start finds it, stops any Claude process the dead launcher left behind (only one it can prove is the same process; a reused process number is never signalled), records the lost run as `cancelled`, and runs the step **once** more. If that run is cut off too, the launcher hands the ticket back with one comment and doesn't run it a third time; comment `/retry` to start it yourself. A build that was cut off after its PR opened is handed back rather than built again. A step that no longer makes sense (the issue closed, the label removed, `/stop`, a newer plan, a moved PR head, the round limits used) is dropped, with a line in the log. If a ticket can't be read at start, its step stays on file and is looked at again every minute and before the next event on that ticket. An `active.json` it can't read stops the launcher from starting, as for the ledger; fix or move it. Nothing in it is a ledger outcome, so `pnpm stats` is unchanged.
- **Keyring under systemd.** `gh auth token` needs your session's Secret Service keyring to be unlocked. If a step stops with "I couldn't read the GitHub token" (the `no-token` reason above), or the log says "could not get a GitHub token", that is why: log in to a desktop session or unlock the keyring, then restart the service and comment `/retry`. While the keyring stays locked the launcher can't read GitHub or post either, so the comment may only appear once it is unlocked; the reason is in the ledger and the log meanwhile. The failed attempt doesn't use up the comment or the 👍, but nothing re-rings the doorbell by itself.
- **A PR that conflicts with its base branch ([ADR 0011](docs/decisions/0011-sync-conflicting-prs.md)).** The launcher reads whether GitHub says a PR merges cleanly. If it conflicts, it runs `/sync-pr` on the PR's branch before any review, fix or merge: the agent merges the default branch in (no rebase, no force-push), resolves it, checks for leftover markers, pushes, and posts what it did on the PR. The push is a new head, so it is reviewed and approved again before anything merges. A conflict it isn't sure about, or one in `.github/workflows/`, goes to you as a question.
  - **One try per head and base-branch tip.** A failed or cut-off `sync` is told to you once, and only `/retry` runs it again. A base branch that moves is a new try. It counts against the agent reviews (`maxPrRounds`, 5 by default): with all of them used, the PR is handed back instead.
  - **Config.** Add `Bash(git merge --no-edit origin/*)` to the project's `allowedTools` (see `config/project.example.yaml`). Without it a `sync` fails with the `setup` reason, and the launcher warns once per project at start. Then run `scripts/install-commands.sh` again to get `/sync-pr`, and restart the launcher.
  - **Limits.** With `sweepMinutes: 0` nothing re-reads a PR that fell behind while the launcher was idle, so a conflict is only noticed on a new head or a finished review. A PR whose base isn't the default branch is asked about, not synced.
- **Commands.** A command counts only from an ID in `commandUserIds` (ADR 0003), once per comment, on an open issue that still has the trigger label and isn't stopped.

  | Command | Where | What it does |
  |---|---|---|
  | `/approve` | issue | Builds the latest plan. |
  | `/changes <text>` | issue | Asks for a new plan. |
  | `/stop` | issue only | Stops the ticket. |
  | `/retry` | issue or PR conversation | Starts the latest `pickup`, `build`, `review`, `fix` or `sync` again, when it ended `failed`, `timeout`, `question` or `cancelled`. |
  | `/answer <text>` | issue or PR conversation | The same, for a step that stopped to ask something. The decision goes on the same line or below it, in a new comment: an edit isn't read. |

  A restart runs the same step from the start (a `build` or `fix` that stopped to ask something starts with its saved edits, see "When a run stops to ask something"), and counts against the plan-round and review limits like any other run. The run's prompt carries only the **ID** of each answer comment, never its text: the run reads it itself and treats it as data, so the hard rules still apply. Answers add up across restarts. A restarted `build` keeps the original `/approve` or 👍 for the merge gate, so deleting that approval stops the merge. `/retry` on a `fix` works on a head that already has a failed `fix`, but a repeated event alone starts nothing. With nothing to retry, no open question, an empty answer, or a PR already open for a `build`, the launcher posts one short reply and starts no run. A command typed while a step is running on the ticket is dropped (`/retry`) or held until that step is recorded (`/answer`, and a mistyped command, see the next paragraph). Several held answers start the step once: the first restarts it, and the others are held again for that restart. An answer held at the moment the launcher stops is dropped, and logged: type it again after the launcher is back. `pnpm stats` leaves `reply` entries out.

  **A command that looks mistyped (#87).** A comment that isn't a command but looks like one gets one reply and starts or stops nothing: `/approve.` and `/approve please` (a known command with something wrong after it), `/Approve`, and a name one letter off (`/aprove`, `/retyr`, `/chnages`, `/answers`). The launcher never guesses: `/approve.` doesn't approve, and editing it into `/approve` doesn't either, because the comment was already answered and an edit isn't read for `/approve`, `/retry` or `/answer`. An edited `/stop.` or `/changes.` still counts where those are read (a `/stop` stops the ticket; a `/changes` blocks a later `/approve` of that plan). Post a new comment. The reply is fixed words, never a quote of your comment, and names the accepted form (for an approval, the 👍 too). It is judged on the same line commands are read from (the first non-empty line, outside a fenced block), and only when the first word is letters only: paths and file names (`/api/users`, `/stop.txt`), other slash words (`/merge`), a name two letters off (`/aproove`), a few ordinary words one letter off (`/shop`, `/step`, `/top`, `/retro`, `/charges`, `/chances`), quoted lines and commands mentioned mid-text get no reply. The same guards as for a command apply: an ID in `commandUserIds`, not a comment a launcher run posted, an open issue with the trigger label on, and not stopped. On the PR conversation only a mistyped `/retry` or `/answer` is answered, on the PR; the other commands don't count there even when spelled right. It is recorded as a `reply` entry against the comment, so a repeated event, an edit or a restart posts no second one. While a step is running on the ticket the reply waits until that step is recorded, because until then the launcher can't tell your comment from one the run posted under your name; one held when the launcher stops, or whose step can't be recorded, is dropped and logged. The sweep doesn't look for these, so a lost one isn't recovered. If the launcher dies between posting the reply and recording it, a redelivered event can post a second one.
- **Merge.** The launcher merges a PR only when every ADR 0010 condition holds for its current head: the latest trusted verdict approves it, the checks are green (every check suite and status, not only the required ones), no review thread is unresolved, no more than `maxPrRounds` agent reviews were used, the ticket isn't stopped and still has its trigger label, and the build ran the latest plan, approved by your `/approve` or your 👍, with the issue body unchanged since that plan was written. That last part is checked twice: when you approve the plan (an edited issue gets a reply and no build, see "Approving with a 👍") and again at the merge, which still catches an edit made while the build or the reviews were running. Just before merging it reads the PR again and checks it all again. It marks the draft ready, then merges with `mergeMethod` from the project config and the approved head's SHA, so a push after the approval makes GitHub refuse. Nothing is posted when it merges; the ledger records the merge commit.
- **Merge method.** `mergeMethod` defaults to `merge`: a merge commit, so the builder's commits and the fixes after each review stay in the history. `git log --first-parent` still shows one entry per PR, and `git revert -m 1 <merge>` undoes one. `squash` and `rebase` are there if a repo wants a linear history. Whichever you choose, the repo must allow it (Settings → General → Pull Requests), and for `merge` the ruleset must not require a linear history, or GitHub refuses every merge and the launcher hands each PR back.
- **When it won't merge.** If an approved, green PR fails a condition you have to settle (an open thread, the review cap, an edited issue or a changed plan), the launcher comments once on that head saying which and leaves the PR to you. If GitHub refuses the merge (a conflict, the ruleset, a moved head), it comments once with GitHub's reason and never retries that head. A new push starts a new review.
- **Dead ends that used to be silent (#81).** Four more states that no step moves on each get one comment on the PR, in fixed words, from the event path and the sweep alike. Each is recorded under its own `failedRunId`, so none hides another and none is posted twice, also after a restart; none is posted on a stopped ticket or one that lost its trigger label. **`/retry` doesn't apply to any of them**: the steps finished, so push a commit or settle the PR yourself.

  | Stuck because | Said | Once per |
  |---|---|---|
  | The head is approved but its checks are failing (a conflict is fixed first; no fix starts for failing checks) | `checks-failing:<pr>:<head>` | head |
  | A `fix` of a `changes` verdict ended `done` with the head unchanged (it may only have pushed back on the findings) | `fix-no-push:<pr>:<head>` | head |
  | A `review` ended `done` with a recorded review but no verdict that counts for the head (ADR 0003), or with no recorded review | `no-verdict:<pr>:<head>` | head |
  | The agent reviews ran out, whatever the PR was handed back for earlier | `reviews-used` | ticket |

  Hand-backs from before this change are sorted by the reviews of their head, so an upgrade repeats none of them. Nothing in the ledger's shape changes. **Upgrading:** an open PR already stuck in one of these ways gets its comment at the first sweep.
- **Phone-app previews (#96, [ADR 0012](docs/decisions/0012-phone-app-previews.md)).** A project with a `preview` block in its config (see `config/project.example.yaml`) gets one comment on each PR, as soon as its checks are green, whatever the review says, and before it merges: web screenshots of the screens you list, a phone update or a note that a new build is needed, and either "please check this on a phone" (naming the area) or "screenshots and tests are enough". A project without the block behaves exactly as before. **One attempt per head; a failed preview never blocks the merge**, it only leaves the PR without its comment. The preview uses the one job slot, so other tickets wait up to `preview.minutes`.

  | Part | What it does | Needs |
  |---|---|---|
  | Screenshots | Runs `web.command` in a fresh worktree at the PR's head (after `setup`), serves `web.outputDir` on `127.0.0.1`, and asks the installed Chromium for one screenshot per screen. The images are committed to the branch `krispy-previews` of the project's repo (no parent, no link to the code) and linked from the comment. | An installed Chromium (`web.chromium`); no browser is downloaded. |
  | Phone update | Takes the PR's native fingerprint (`@expo/fingerprint`) and compares it with `phone.installedFingerprint`. Same: bundles the app and runs `eas update --branch pr-<number>` once from a staging folder (the bundle, the resolved config as plain JSON, a `package.json` with no scripts), then posts a link built from `phone.account` and `phone.project`. Different or unreadable: publishes nothing and says why (a package name, or "the native configuration"). **It never starts an EAS build.** | `phone.easBin`, the Expo token, and a saved fingerprint (below). |
  | Phone check | The PR's changed files against `nativeAreas` globs: any match asks for a phone check and names the area. | Nothing. |

  **Set up once, per project with a phone update**
  1. Store the Expo token in the OS keyring, under service `krispy-pipeline` and account `expo:<project id>`: `secret-tool store --label "krispy expo" service krispy-pipeline account expo:<project id>` on Linux (it asks for the token), or `security add-generic-password -s krispy-pipeline -a expo:<project id> -w` on macOS. It is read only for the publish step, and never from config, the environment or an argument. A launcher that holds `EXPO_TOKEN` in its own environment doesn't pass it to any run or `setup` command (`scrubbedEnv` removes `EXPO_*TOKEN`).
  2. After each native build of the dev app, save its fingerprint to the file `phone.installedFingerprint` names (outside the repo): run `npx @expo/fingerprint fingerprint:generate --platform <ios|android>` in the project at the commit the build was made from and save the output. A PR whose fingerprint differs says a new build is needed; after you make one, save its fingerprint again.
  3. Restart the launcher: the config is read at start.

  **Limits.** The Expo CLI commands and the JSON they print are written from memory of the CLI, not from its documentation, so try the preview against a throwaway Expo project before relying on it. Screens behind a login show the login page. Screenshots are visible to anyone who can see the repo, and stay on `krispy-previews` until you delete the branch. The project's `setup`, web export, fingerprint and bundle commands run as the launcher's user and without any token, as `setup` does; the PR's code is in them, so this is not a sandbox. `pnpm stats` leaves `preview` records out.
- **Stopping a ticket.** Comment `/stop` on the issue, or remove the trigger label. No further step starts on it: no build from an `/approve` or a 👍, no new plan from `/changes`, and no review, fix or merge. A run already in flight finishes. Only a `/stop` from an allowlisted ID counts, and only one posted after the latest plan (for `/approve` and `/changes`) or after the `/approve` the build ran on (for the PR steps; for a build a 👍 started, after the plan it was given on). To restart a stopped ticket that has no open PR, add the trigger label again: that starts a new plan, and the old `/stop` sits before it. A stopped ticket with an open PR is yours to finish. Undoing a merge is a normal revert PR.
- **macOS** has no `systemd --user`; run `pnpm start` in a terminal or write a launchd plist.

## Metrics

`pnpm stats` turns the run ledger (`runs.json`) into numbers, so you can tell whether the pipeline is getting better. It reads only that file: no GitHub calls, no token, and it never changes the ledger.

```bash
pnpm stats                          # the last 30 days, as text
pnpm stats --since 7d               # the last 7 days
pnpm stats --since 2026-12-01       # since a date (or a date and time with a zone, e.g. 2026-12-01T06:00:00Z)
pnpm -s stats --json                # the same data as JSON; -s keeps pnpm's banner out of a pipe
```

It prints one block for all repos and one per repo. A run counts for a window when it **started** in it. A ticket is `repo#issue`.

| Metric | Means |
|---|---|
| tickets | Tickets with at least one run in the window. |
| review rounds | `review` runs per ticket that has one (every outcome counts): mean, max, and how many tickets had each count. |
| first-pass yield | Of the tickets that reached review, the share with no `fix` run after their first `review`. |
| loop tax | Time in `review`, `fix` and `sync` runs ÷ time in all Claude runs (those with both a start and an end). Overall, and for the worst 5 tickets in the text (every ticket in `--json`). |
| human touch rate | Tickets with a run that ended in a question, a handback, or a merge GitHub refused ÷ tickets. |
| human wait | From the end of such a run to the start of the next run on that ticket: p50, p90 and the total, in hours. It includes time queued behind other tickets' runs. A wait with no next run yet is counted as `open` and left out of the percentiles. |
| outcomes | Per command, how many runs ended `done`, `question`, `failed`, `timeout` or `cancelled`. A command the stats don't know (`merge`, or a later one) gets its own row. |
| failures | `failed` runs of `pickup`, `build`, `review`, `fix` and `sync`, by the reason the runner gave (`failureCode`, see "When a run fails"): only reasons that occur are listed, and `no reason recorded` counts failed runs with none (records from before it existed, and failures the runner couldn't name). `--json` has `failures.byCode` and `failures.unrecorded`. A `timeout` is its own outcome and isn't counted here. |
| cost | What Claude Code reported, summed: total, mean per run, and per ticket (top 5 in the text). A run that reported no cost is counted as **unknown**, never as free. |
| merged tickets (throughput) | Tickets whose merge went through (a `merge` run that ended `done`) and started in the window. A ticket merged twice counts once. |
| lead time | For each merged ticket, hours from its earliest `pickup` to the merge, and from its earliest `build` to the merge: p50, p90 and how many tickets each covers. A merged ticket with no such run on record is counted as `missing` and left out of that percentile. A pickup or build that started after the merge doesn't count. |
| merged cost | What the merged tickets' runs cost up to their merges: total, and mean per merged ticket with a cost. Unknown cost is counted as unknown, as above. |
| merged first-pass yield | As first-pass yield, over the merged tickets' runs up to their merges. A merged ticket with no `review` run is `not reviewed` and left out of the rate. |

p50 and p90 use the **nearest-rank** method: the value at rank ⌈q·n⌉ of the sorted list. With no values the answer is `n/a`, and with one value it is that value.

**Cost on a resumed run.** A `build` resumes the session of the `pickup` that planned it, and Claude Code reports a resumed session's *running total* as `total_cost_usd`. So a build's cost already includes its pickup, and the totals count that pickup twice. That overstates cost, which is left as it is: the numbers are for watching the trend, not for exact spend. The ledger keeps the raw values.

**Merged numbers and the window.** A ticket counts as merged in the window when its merge *started* in it, but the ticket's own history is read from the whole ledger. So a ticket picked up last month and merged this week is counted this week, with its lead time and cost running from that earlier pickup, even though `--since` would hide the pickup itself. If an issue was merged, then reopened and merged again, the later merge is timed and costed only from the runs after the earlier merge.

**Only the launcher's merges are seen.** The launcher writes a `merge` record when it merges (ADR 0010). A PR merged by hand, with `gh pr merge` or on GitHub, isn't in the ledger, so it isn't in throughput, lead time or the merged numbers.

**The output names real repos.** Never commit it, paste it into an issue or a PR in this repo, or save it under this repo (ADR 0002). It goes to stdout only; the tests use invented `acme/*` repos.

## Default-branch ruleset

ADR 0010 relies on a ruleset on each project repo's default branch, because no token can push a branch without being able to merge. Create it under Settings → Rules → Rulesets (target: the default branch):

| Setting | Value |
|---|---|
| Require a pull request before merging | on |
| Required approving reviews | **0**. GitHub won't let a PR's author approve it, and in `byo-token` mode that is you |
| Require status checks to pass | on, with the project's CI job names |
| Block force pushes | on |
| Restrict deletions | on |
| Bypass list | empty |

GitHub enforces this for any token that can't change repo rules: direct pushes, force-pushes, deletion, and merges without a PR and green checks. In `byo-token` mode your token is an admin token, so it can still change or delete the ruleset. An agent merging or marking a PR ready, closing issues, changing repo settings and changing the ruleset all rest on the agents' tool allowlist and deny list, as they did. The launcher's merge step checks every condition in ADR 0010 itself: the verdict, the checks, the threads, the review cap, that the ticket isn't stopped and still has its label, and that the plan is approved and the issue unedited since.

### Review threads

ADR 0010 merges a PR only when none of its review threads is unresolved. The reviewer agent resolves its own threads once it has checked them (#41, changed by #85):

- On a follow-up review, it resolves each of its earlier threads that the new commits fix, or whose `Pushed back:` reply holds up. A `[blocking]` thread it finds still open stays open and is raised again.
- An approval resolves only those. Its `[non-blocking]` threads that nobody settled stay open, and the reviewer opens one for each follow-up the plan or PR description promises without an issue link.
- **What the launcher does with them.** An approved, green PR whose only open threads are the reviewer's gets exactly one extra `fix` run per PR, told which reviews to work. A push from it gets a follow-up review. If reviewer threads are still open after that, the launcher opens exactly one follow-up issue. It has no trigger label, links the PR and every thread, and has an Acceptance list. Each thread gets a reply linking the issue and is resolved, and the PR merges through the usual gate. A restart or a repeated event opens no second issue.
- **If it can't.** When the issue can't be created or a thread can't be resolved, the PR isn't merged and one hand-back says so. `/stop` or removing the trigger label stops the extra fix and the issue.
- "Its own" means a thread that started in one of its verdict reviews. In `byo-token` mode you, the builder and the reviewer all post as one user, so the user ID alone can't tell them apart.
- No other run may resolve a thread: `pickup`, `build` and `fix` runs are denied the `resolveReviewThread` call, and `/fix-review` is told never to.
- Any other thread, yours included, is never resolved by an agent. A new review comment from you stops the merge until you resolve it.
- A reply you add inside one of the reviewer's threads doesn't hold the merge: the launcher can still move that thread to a follow-up ticket. To hold the merge, start a new comment of your own.
- **The review cap is 5 now.** `maxPrRounds` defaults to 5, and the commands in `claude/` say 5 (a test keeps them equal). A project config that sets `maxPrRounds: 3` keeps 3 until you edit it, so change it if you want the new number. After you update, run `scripts/install-commands.sh` again, rebuild and restart the launcher.

That deny rule is best effort, like the rest of the deny list: it matches the command text, so a run that sends the call another way (a query read from a file, say) could resolve a thread, a person's included. Resolving threads alone still can't make a PR mergeable: the merge also needs an approval that the launcher's own `review` run posted (ADR 0003).

## Development

Requires Node 26 (`nvm use` reads `.nvmrc`) and pnpm.

```bash
pnpm install
pnpm typecheck && pnpm lint && pnpm test   # the checks
pnpm build                                 # compiles src/ to dist/
```

CI runs typecheck, lint, test and gitleaks on every pull request and every push to `main`.

```bash
pip install pre-commit && pre-commit install   # gitleaks on every commit
```

Never commit real project configs, client names, logs or run transcripts. See [ADR 0002](docs/decisions/0002-public-engine-private-config.md).

### Sandbox review check

A headless run can only use the tools in the project's `allowedTools`, so a command the agent instructions need but the list doesn't allow fails only in a real unattended run. `src/claude-commands.test.ts` checks the commands written in `claude/` against the example config. This script checks the real thing: a headless `/review-pr` run against a throwaway repo you own.

```bash
pnpm build
node scripts/sandbox-review-check.mjs <owner/repo> <pr> <clone dir>
```

- **When:** after changing anything in `claude/`, the example `allowedTools`, or the runner's deny list.
- **What it does:** runs `claude -p "/review-pr <pr>"` in the clone with the flags the local runner passes for a review run. It prints the verdict, whether a new verdict review landed on the PR, every refused command, and the cost. It exits 0 only when a review was posted and nothing was refused.
- **Setup:** use a sandbox repo with a small PR that has a planted bug and links an issue with an `## Acceptance` list. The clone must ignore `.krispy/`, where the reviewer writes its payload (add it to `.git/info/exclude`); the script refuses to run otherwise.
- **Token:** read from the `gh` keyring like the runner, passed to the run only in its environment, never printed.
- **Never commit** the script's output or the sandbox repo's name (ADR 0002). It never runs in CI (ADR 0006).

Interactive sessions write the same files under `.krispy/` in your own clone. Add `.krispy/` to that clone's `.git/info/exclude` so they don't show up as untracked.

## Licence

MIT. See [LICENSE](LICENSE).
