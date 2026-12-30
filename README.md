# krispy-pipeline

[![CI](https://github.com/Krispy2009/krispy-pipeline/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Krispy2009/krispy-pipeline/actions/workflows/ci.yml)

An agentic ticket-to-PR pipeline for a team of one. You label a GitHub issue, a builder bot plans it, and you approve the plan. The builder then builds it, a reviewer bot grades the PR against the issue's acceptance criteria, and the two loop until it's clean. The launcher then merges the PR ([ADR 0010](docs/decisions/0010-launcher-merges.md)).

> **Status:** early. This repo holds the interactive Claude Code commands (`claude/`) and the launcher (`src/`) that runs them for you: it polls GitHub, decides the next step and runs Claude. The two GitHub Apps are not built yet, so the launcher runs in single-identity mode (`auth: byo-token`), posting as you.

## How it works (target design)

```
issue + label agent:build
  → ticket check → plan comment → you: /approve, or a 👍 on the plan
     (or, opt-in, a label added beforehand approves a low-risk plan)
  → build, checks, self-check against the ticket, draft PR
  → the PR's checks finish (waited for up to 20 minutes)
  → reviewer pass ⇄ builder fixes   (max 5 reviews)
  → approved, but findings still open → one extra fix (none if all are outside the PR), then the rolling list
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
./scripts/install-commands.sh         # symlinks claude/ into ~/.claude
./scripts/install-commands.sh --dev   # the same, always from this clone
```

Without a flag the links point into the launcher's own copy of the repo when there is one (see "Run it as a service"), so commands you run by hand match what the launcher runs. Use `--dev` while you edit the commands, and run it without the flag again when you're done: until then **the launcher's runs use your clone's commands too**, because they read the same `~/.claude`.

Then, in any repo with `gh` authenticated:

| Command | Does |
|---|---|
| `/pickup <issue>` | Ticket check, then posts a plan on the issue |
| `/build <issue>` | Running it = approval. Branch, implement, checks, draft PR |
| `/review-pr <pr>` | Fresh-context reviewer subagent posts a GitHub review |
| `/fix-review <pr>` | Works the unresolved threads, pushes, replies |
| `/sync-pr <pr>` | Merges the default branch into a conflicting PR, resolves the conflict, pushes, says what it did (the launcher runs it; see "A PR that conflicts") |

A command you run by hand uses your session's model: the command files don't name one (#119). The launcher chooses the model per step from the project's `models` (see "Run the launcher").

Copy `.github/ISSUE_TEMPLATE/agent-task.md` into a repo to give its issues the contract shape.

Every ticket, plan, PR description and review opens with **👀 Read this first**: what is being built and why, in plain words, for the person who approves it. The detail the agents work from sits below it and is the part that counts ([ADR 0004](docs/decisions/0004-ticket-is-the-contract.md)).

## Run the launcher

The launcher polls the repos in your project configs and carries each labelled ticket from plan to a merged PR. It posts as you (`auth: byo-token`), using the token `gh` keeps in your OS keyring. Its own merge step is the only automated merge (ADR 0010); agent runs never merge.

The flow for one ticket: you add the trigger label → `/pickup` posts a plan → you comment `/approve` or put a 👍 on the plan comment → `/build` opens a draft PR → the reviewer reviews each new head once its checks have finished (see "The review waits for checks"), and `/fix-review` works a `changes` verdict (at most `maxPrRounds` reviews, 5 by default) → the launcher merges an approved, green PR, after one extra fix (where a finding belongs in the PR) and a move of any reviewer findings still open to the project's rolling list (see "Review threads"), or after one fix of its failing checks (see "Failing checks on an approved head"). `Closes #N` in the PR closes the issue. A project can also let a label approve a low-risk plan in advance (see "Auto-approval").

**The review waits for checks ([ADR 0015](docs/decisions/0015-review-waits-for-checks.md)).** While a new head's checks are `pending`, no review starts. The checks-finished event or the sweep starts it once they end, and the reviewer makes each failing check a blocking finding, so a failure is fixed like any other. A head with no checks (`unknown`) is reviewed at once. The wait is capped at **20 minutes**, counted from the end of the latest `build`, `fix` or `sync` run, and **only the sweep applies the cap**: it looks every `sweepMinutes`, so expect up to about 25, and with `sweepMinutes: 0` there is no cap. A review started after the cap is logged as a `sweep rescue`. After a push by hand the latest run may be old, so the sweep may review before the checks end. Run `./scripts/update.sh` after upgrading, so the reviewer gets the new rule.

**Models.** A project's `models` setting names the model for each step (`pickup`, `build`, `review`, `fix`, `sync`); a step left out uses its default (`pickup` and `review` on `opus`, the others on `sonnet`). The launcher starts each run with `--model`, and the run record in `runs.json` keeps the model. `review` is the reviewer helper's model, which `--model` doesn't reach, so the launcher adds `model=<value>` to the review prompt when `models.review` is set, and `/review-pr` passes it as the helper's model override; use a short name there (`opus`, `sonnet`). The command files name no model, so **a command you run by hand now uses your session's model**; `/review-pr` still runs the reviewer on Opus unless it is given a `model=` word.

**Set up once**

1. Log in: `gh auth login`. The token must be in the keyring; don't use `--insecure-storage`.
2. Copy `config/project.example.yaml` to `~/.config/krispy-pipeline/projects/<id>.yaml` and fill it in. Set `auth: byo-token` and your numeric user ID in `commandUserIds`. All projects must share one `triggerLabel`.
3. Optional: copy `config/launcher.example.yaml` to `~/.config/krispy-pipeline/launcher.yaml`. Without it you get `sources: [polling]` and `runner: local`.
4. Install the commands the runs use: `./scripts/install-commands.sh`. To run the launcher as a service, `./scripts/install.sh` does this for you.
5. Check the project before its first ticket: `pnpm check-project <id>` (see "Check a project").

**Try it in a terminal**

```bash
pnpm start     # builds, then runs dist/main.js; Ctrl-C stops it cleanly
```

**Run it as a service** (Linux, `systemd --user`)

The service runs from **its own copy of the repo**, in `~/.local/share/krispy-pipeline/app` (`$XDG_DATA_HOME`), so switching branch, editing or building in your clone changes nothing it does ([ADR 0016](docs/decisions/0016-launcher-runs-from-its-own-copy.md)). The copy moves only when you run a script.

```bash
./scripts/install.sh                                        # or: ./scripts/install.sh <tag, branch or commit>
systemctl --user enable --now krispy-launcher
loginctl enable-linger "$USER"                              # keep it running when you're logged out
```

`scripts/install.sh [<ref>]` clones your clone's `origin` into the copy (or fetches, if it is there), checks out `<ref>` (default `origin/main`), runs `pnpm install --frozen-lockfile` and `pnpm build`, links the commands and agents from the copy, and writes the unit from `deploy/krispy-launcher.service` with the copy's path, your `node`, and the folders of `node`, `pnpm`, `claude`, `gh` and `git` on its `PATH`. A unit that was different is saved as `krispy-launcher.service.bak`; put your own settings in `systemctl --user edit krispy-launcher`, which a reinstall leaves alone. It never starts or restarts the service. It also doesn't wait for the launcher to be idle, so once installed, take new versions with `update.sh`.

`scripts/update.sh [<ref>] [--now] [--wait <minutes>]` takes a new version:

1. It refuses if the copy has local changes (never edit it by hand), and fetches.
2. It waits until no step is waiting or running (`active.json` holds no claim), for up to `--wait` minutes (default 60, `0` looks once). If that runs out, nothing has changed.
3. It checks out `<ref>`, installs, builds and relinks. If that fails, it puts the old commit back and doesn't restart.
4. It waits again, the same way, for a step that started during the build, then restarts the service. If that wait runs out, the copy has moved but the service hasn't restarted: run it again.

`--now` doesn't wait. The restart then stops every run in flight, which start again afterwards but lose what they hadn't pushed. A step that waits out a usage limit counts as waiting, as does a claim from a newer launcher that this one can't run, so use `--now` when you don't want to wait for those. A phone preview isn't a claim: a restart can cut one off, and the sweep starts it again. A step that starts between the last look and the restart is stopped cleanly and runs again. A stopped service is updated at once and not started. The running commit is on the `launcher started` line of the log (`commit`).

**Moving over from a unit that runs your clone:** run `./scripts/install.sh`, then `./scripts/update.sh`, which waits for an idle launcher and restarts it onto the copy. **Going back:** `./scripts/update.sh <tag or commit>`.

| To | Run |
|---|---|
| Check it | `systemctl --user status krispy-launcher` |
| Follow the logs | `journalctl --user -u krispy-launcher -f` |
| Take the latest `main` | `./scripts/update.sh` |
| Restart after changing a config | `systemctl --user restart krispy-launcher` |
| Stop | `systemctl --user stop krispy-launcher` |

- **State** lives in `~/.local/state/krispy-pipeline/` (`$XDG_STATE_HOME`): `cursor.json` (what the poller has seen), `runs.json` (the run ledger) and `active.json` (the steps queued or running right now, so a restart can pick them up). The launcher refuses to start on a ledger or an `active.json` that isn't valid JSON or holds a bad value in a field it knows. Fix or move such a file; the launcher never starts from an empty one on its own.
- **Rolling back (#116).** From this version on, a launcher reads `runs.json` and `active.json` without refusing what a newer one added. An extra key on a record is left in the file and ignored. A record or claim whose command, outcome or failure code this version doesn't have is kept in the file as it is, takes no part in any decision, is never run, and is counted in one `warn` line at start (counts and `repo:issue` only). Its ticket is **left alone**, with no decision, sweep or recovery, until a launcher that knows the record runs again, because what the record used up (an approval, a retry) can't be seen from here. `pnpm stats` counts such records in its outcomes table and in one line, and nowhere else. So to go back to a version that has this change, restart it. A launcher from **before** this change still refuses any field or record kind that is newer than itself (`runId`, `failureCode`, `sync`, `baseSha`, `followup`, `preview` and the rest), so to go back past it move `runs.json` and `active.json` aside first; it then starts with an empty ledger and may start steps again that were finished, so check the open tickets.
- **Being told when a ticket waits for you (`notify`, #115).** In `byo-token` mode every comment is posted as you, and GitHub doesn't notify you about your own. Set `notify` in `launcher.yaml` to a command and the launcher runs it with `/bin/sh -c`, stdin closed, each time a ticket starts waiting. Without the setting nothing runs. It gets these variables, and nothing anyone wrote:

  | Variable | Holds |
  |---|---|
  | `KRISPY_KIND` | `plan` (waiting for approval), `question` (a `pickup`, `build`, `fix` or `sync` stopped to ask, a blocked plan included), `handback`, `not-started` (a command, a 👍 or a plan posted by hand started nothing, and the launcher's comment says why), `merge-refused`, and `merged` only with `notifyOnMerge: true` |
  | `KRISPY_REPO` | `owner/name`, lowercased |
  | `KRISPY_NUMBER` | the ticket's number, also when the link is its PR |
  | `KRISPY_URL` | the ticket's or the PR's page |

  - **What leaves the machine.** Whatever your command sends. If it sends these to a notification service, that service sees the repo name and the ticket number.
  - **One try, 10 seconds.** A command that fails or runs longer is stopped and logged, and nothing else changes: the launcher doesn't wait for it before the next step, and the comment is still on GitHub. A ping isn't stored, so a launcher that dies between a comment and its ping loses it. What the command leaves running in the background is stopped when it ends.
  - **Writing it.** Quote the variables. Use full paths under systemd, whose `PATH` is short. Keep any secret in the keyring and have the command read it. The command's text and output are never logged. It runs without any GitHub token variable, but as your user, so it isn't a sandbox.
  - **Not said.** A run it starts again by itself, a usage-limit pause, a merge it retries quietly and a command it ignores without replying.
  - **A command that branches on `KRISPY_KIND`** needs a case for `not-started` (#151).
  - **Changing it.** The config is read at start, so restart the launcher. A launcher from before this change refuses a `launcher.yaml` with `notify` or `notifyOnMerge`, so remove them before you roll back.
- **Logs** in a terminal (`pnpm start`) are coloured, with a time and an icon per line: 📋 pickup, 🔨 build, 🔍 review, 🔧 fix, 🙋 handed back to you, 🔔 a reminder about a plan you posted by hand, 🎉 merged, 💤 nothing to do, ✅ / ❌ / ⏰ how a run ended. Set `NO_COLOR=1` to keep the icons and drop the colour. Under systemd, or when piped, lines are plain. Both go through one redaction helper that masks GitHub tokens and bearer headers. In journald, errors carry priority 3, so `journalctl -p err` shows them. A line saying `LOST DOORBELL` (🚨 in a terminal) means the launcher gave up on one event after retrying. With the sweep on (next bullet) the next round looks at that ticket anyway; with `sweepMinutes: 0` nothing rings again for it until something else happens on that ticket, so look at the ticket.
- **The sweep (#65).** Every `sweepMinutes` (default 5; `0` turns it off; at most 1440) the launcher lists the open tickets that carry the trigger label, plus the open ones with a pipeline PR, reads each one as it is now and does what the event path would have done if no doorbell had been missed: build an `/approve` or 👍 that came while it was off, start a plan from a label added while it was off, review a PR head nobody reviewed (once its checks have finished or the wait is over, see "The review waits for checks"), run `/fix-review` on a verdict nobody acted on, merge an approved green PR through the merge step (ADR 0010), and hand a stuck ticket back. The first round runs at start, once the interrupted work is recovered; the next waits `sweepMinutes` after the previous round **ended**. It only reads GitHub (about one list and one read per open ticket per round, and it pauses for a rate limit). Each step it starts is logged as a `warn` line `sweep rescue: …` with the repo, issue, step and how long the ticket sat idle; a round with nothing to do logs one `info` line. **A rescue isn't always a missed event.** A ticket that changed in the last two minutes is left to the normal path, but that only looks at comments, recorded runs and the label. A new PR head, checks turning green and a 👍 aren't seen, so a review or conflict fix of a new head, a merge or failing-checks hand-back after checks finish, and a build from a 👍 can be logged as a rescue when the poller was seconds from taking the step, with an idle time counted from the last thing the sweep can see. The sweep never retries a failed step by itself (the steps the launcher starts again on its own aren't the sweep's: see "The second try" and "When Claude Code hits its usage limit"), with one exception below: a step that failed or stopped to ask is said once (not if you stopped the ticket with `/stop` after the run), and only your `/retry` or `/answer` starts it again, also after a crash that left no end time for the run. **The exception (#107): a plan that stopped on its blockers.** When the latest plan run ended with "blocked" and every issue under the ticket's `## Blockers` is now closed, the sweep starts the plan again, with the same guards as a first plan: the trigger label added by an ID in `commandUserIds`, no `/stop` after the blocked run, no open PR and plan rounds left. It reads the blockers' state only for such a ticket, one read each. The list comes from the issue body, so only plain `#N` of the same repo count, at most 10 distinct ones; with another repo's reference, a link, a number it can't read as an issue, more than 10, or a blocker whose state it can't read, it starts nothing. It plans **once per blocked run**: if that plan is blocked again the ticket waits for your `/retry`, which can be followed by one more automatic plan. A ticket blocked because its acceptance list is missing, or one with `sweepMinutes: 0`, still needs your `/retry`. A label counts as acted on if a plan run ended after it was added, so the same label starts no second plan after a restart; adding it again afterwards starts one. A ticket with a run in progress, or with a claim in `active.json`, is left alone. A comment the launcher posted but couldn't record is not repeated until the next start. Checks that stay pending or unknown for over an hour on an approved PR get one hand-back, and a PR whose approved head has failing checks gets one fix run and then, if that doesn't help, one hand-back (see "Failing checks on an approved head" below); the sweep starts that one fix for the same reasons the event path does, and never a second one. A `cancelled` run posts nothing. **Upgrading:** the first round looks at every open ticket with the trigger label, so one that has no plan on record **gets planned**, and `runs.json` moved aside makes every open ticket look unplanned or unreviewed. An approved, green PR whose last review thread is resolved is merged by the sweep without anything prompting it, as the event path would.
- **Approving with a 👍.** A 👍 on the launcher's latest plan comment counts as `/approve` of that plan, if it comes from an ID in `commandUserIds` (ADR 0003, amended 2026-12-08). Any other reaction, or a 👍 on any other comment, does nothing. The poller reads the reactions on each plan that is waiting for approval, one extra request per such ticket per poll. Each 👍 starts at most one build: remove and add it again and the new 👍 is judged afresh, but it starts nothing on a plan that was already built. A `/stop` or a `/changes` after the plan blocks a 👍 as it does a `/approve`, whichever came first, because a reaction has no place among the comments. Once the build started, removing the 👍 changes nothing: the merge gate goes by what the ledger recorded. `/changes` stays a comment, since it needs text. **An edited issue (#106).** A `/approve` or a 👍 starts a build only if the issue body is still the one the plan was written from. If it was edited since, or the plan's record has no body hash, the launcher posts **one** reply in fixed words (the issue changed since the plan; comment `/changes` and say what changed to get a new plan) and starts no build. The reply is recorded against that comment or reaction, so a repeated event, a restart or the sweep doesn't post it again, and that approval doesn't start a build later even if you undo the edit: approve the new plan, or post a new `/approve`. A `/retry` of a build gets the same reply, recorded against the `/retry`.
- **A plan you posted by hand.** The launcher only acts on a plan one of its own `pickup` runs posted (ADR 0003), so a 👍 or `/approve` on a plan from a hand-run `/pickup` starts nothing. When it sees such a plan comment, it posts **one** reminder on the issue: it has no record of posting that plan, so approving it won't start a build; to have the launcher post its own plan, add the project's trigger label (if the label is already on, remove and re-add it, since only adding it starts a plan); or run `/build <issue>` by hand to use your plan. It does this only for a plan marker in a comment from an ID in `commandUserIds`, on an open issue with no open PR, and for a plan no `pickup` run recorded. It is recorded in the ledger as its own `remind` entry, once per ticket, so a restart, an edit to the comment or a second hand-posted plan posts nothing more, and it doesn't count towards the plan or review limits or hide the hand-back when the plan rounds run out. The launcher's own plan never gets it: while a `pickup` is running on a ticket, a plan comment seen meanwhile is held until that run is recorded. The comment copies nothing from your plan, and a 👍 or `/approve` on a hand-posted plan still starts no build. `pnpm stats` leaves these entries out.
- **What runs at once (#174, [ADR 0018](docs/decisions/0018-lanes.md)).** Plans (`pickup`) and reviews run beside builds: `readSlots` of them at a time across all projects (`launcher.yaml`, 1 to 8, default 2). Each project also runs one `build`, `fix`, `sync` or preview at a time, so two projects build together and two builds of one project take turns. Two steps of one ticket never run together. A preview with a `phone` block runs **alone**: it waits until no project runs a `build`, `fix`, `sync` or preview, and those wait for it, while plans and reviews carry on. A usage limit pauses every lane.
  - **Two projects may not share a port, a database or containers.** Their `setup` commands and tests can now run at the same time, and the launcher can't tell that they clash. Read each project's `setup` list before you upgrade.
  - **One clone.** Steps of a project share its clone. The launcher takes turns at its own git changes to it. A running agent's `git fetch` or push can still find a ref locked and has to try again itself.
  - **Upgrading and rolling back.** `readSlots` defaults to 2, so nothing needs setting; `readSlots: 1` runs one plan or review at a time, and the write lanes still apply. A launcher from before this change refuses a `launcher.yaml` with `readSlots`, so remove it before you roll back.
- **Setup commands (`setup`).** A project's `setup` list (install packages, start the database, migrate) is run by the launcher, in order, in the run's fresh worktree, **before Claude starts**, for `build`, `fix` and `sync` runs only (a `sync` merges the default branch into a conflicting PR, so it runs your setup commands too, migrations included). `pickup` and `review` runs skip it: they don't need packages, so they stay fast and still work when setup is broken. The commands are not the agent's, so they need no `allowedTools` rule. Each one runs with `/bin/sh -c` and stdin closed, in an environment that is the launcher's own **without any GitHub token variable** (`GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GH_HOST`, and the like) and with `SLOT=1` added, so `${SLOT}` works in a command and in the scripts it calls. The slot is always 1 because the launcher runs one `build`, `fix` or `sync` of a project at a time, so all tickets of a project share one set of containers. Another project's run can be going at the same time (see "What runs at once"). Setup shares `limits.runMinutes` with Claude: the clock starts before the first command and Claude gets what is left, and a run that used it all ends as `timeout` without starting Claude. A process a command leaves in the background is stopped when that command ends, so use `docker compose up -d`, not `&`. One that detaches into its own session (`setsid`) is not stopped: the launcher stops waiting for it a moment after the command ends. If a command exits nonzero, is ended by a signal or can't be started, the run stops there: later commands and Claude never start, the worktree is kept, the log names the command (its position and the text) and shows the last 4096 characters of its stdout and of its stderr with the token removed, and the ticket gets one comment (the `setup-command` reason below). Nothing from a command's output goes into a comment. A stop or a timeout during setup ends the run as `cancelled` or `timeout`, as for Claude. Edits an earlier run left when it stopped to ask something are put back **after** setup, never before it (see "When a run stops to ask something"). Each setup process is recorded for a restart like Claude's is, so a launcher that died during setup stops it at the next start (#64). **This is not a sandbox.** The token isn't in the command's environment, but a command runs as the launcher's user and could still ask `gh` for it, and on a `fix` the worktree is the PR's branch, so a script the PR changed (an install script, say) runs too. List only commands you trust. **Upgrading:** a `setup` list that is already in a project config has never run. It starts running at the first `build` or `fix` after you upgrade, migrations included, so read each list before you restart the launcher. The list is read when the launcher starts, so restart it after changing one.
- **The allowlist check (#103).** A build is refused any command its project's `allowedTools` doesn't allow, and used to find that out halfway. Now the launcher writes the project's allow rules and the always-denied rules, one per line (`allow <rule>`, `deny <rule>`), to `.krispy/allowed-tools.txt` in the worktree of each `pickup` run, and nothing else: no token, no path, no other config. The file is readable only by you, `.krispy/` is kept out of git, and it is never logged. The plan lists the commands the build will need, compares each with the rules, and for any that no rule allows asks a blocking question that names the rule to add. Add it to the project's config, **restart the launcher** (config is read at start), then `/answer`. A bare interpreter (`node`, `python`, `sh`) can't be allowed, so the plan uses a package script or asks. The file holds rules only, so the plan can't see the project's `setup` list: an install `setup` already does may still be asked about, and one answer settles it. A hand-run `/pickup` has no file, so it skips the check and says so in the plan. A `build`, `review`, `fix` and `sync` get no file. **Upgrading:** run `./scripts/update.sh`, or runs keep the old `/pickup` and skip the check.
- **Read-only lookups (#173).** The example config now allows searching the code, listing files at a commit and listing issues, which reviews and plans were often refused. An existing project config needs these three lines added to its `allowedTools`: `Bash(git grep:*)`, `Bash(git ls-tree:*)` and `Bash(gh issue list:*)`. Then **restart the launcher** (config is read at start). `git grep -O` / `--open-files-in-pager` runs a program, so it is always denied, for every project. The deny rules match the command's text and can't tell the flag from the search text, so a search that uses an option and has a capital `O` after it (`git grep -n TODO`) is refused too. Search with no options instead (`git grep TODO`).
- **When a run fails.** A `pickup`, `build`, `review` or `fix` run that ends `failed` or `timeout` (it crashed, couldn't start, or ran past `runMinutes`) gets one comment saying which step it was, **why it failed and what to do about it** (the table below), so the ticket doesn't look like it is still working. A `workspace`, `crashed` or `no-result` failure is first tried once more by itself, with no comment (see "The second try" below). A `pickup` or `build` comment goes on the issue; a `review` or `fix` comment goes on the PR (on the issue if the PR is no longer open). It is the same hand-back the launcher uses elsewhere, recorded in the ledger against that run, so a run is reported once. To restart the same step, comment `/retry` on the issue or on its PR (see "Commands" below). The runner names the reason as a **failure code** from a closed list, and the launcher turns it into fixed sentences: the run's own text, an error's message, Claude's stderr and local paths are never copied into a comment. The only values from outside that appear are the step, `limits.runMinutes`, the time the run started (UTC) and, for `branch-in-the-way`, the PR's branch name, and only if it is a name a run could have worked on. The code is also in the ledger (`failureCode`) and in the "run finished" log line, and `pnpm stats` lists failures by code. A failure with no code, or one the launcher doesn't know, gets the general wording and a pointer to the log. The launcher also carries on by itself from the usage limit, which isn't recorded as a failure at all (see "When Claude Code hits its usage limit" below). A `cancelled` run (you stopped the launcher) posts nothing: the run is cut off by the stop, and it carries on by itself at the next start (see the next bullet), so a stop never makes the ticket look failed. The failure comment doesn't count towards the plan or review limits.

  | Reason (`failureCode`) | Kind | Second try by itself | What happened | What to do |
  |---|---|---|---|---|
  | `branch-in-the-way` | 🛠️ fix first | no | The launcher's clone has a local branch with the PR's name that it didn't make, and it won't replace it in case it holds someone's work. | On the launcher machine, in the project's clone, run `git branch -d <the branch the comment names>`. If git refuses, look at the branch before deleting it. Then `/retry`. |
  | `workspace` | 🛠️ fix first | yes, once | It couldn't prepare a copy of the repo: a failed fetch, a missing branch, a full disk. | Check the network, the disk and that the PR's branch still exists; the log has git's reason. Then `/retry`. |
  | `no-token` | 🛠️ fix first | no | It couldn't read the GitHub token (see "Keyring under systemd" below). | Log in on the launcher machine to unlock the keyring, or run `gh auth login`. Then `/retry`. |
  | `setup` | 🛠️ fix first | no | The project's settings on the launcher machine failed the launcher's checks (a bad `allowedTools`, a workdir that isn't a clone of the repo). | Fix the setting the log names, **restart the launcher** (it reads settings only at start), then `/retry`. |
  | `setup-command` | 🛠️ fix first | no | One of the project's `setup` commands failed, so Claude Code wasn't started (see "Setup commands" above). Earlier commands in the list did run. | Find the command and its output in the launcher's log, fix the cause, restart the launcher if you changed the `setup` list, then `/retry`. |
  | `could-not-start` | 🛠️ fix first | no | Claude Code couldn't be started. | Install it, or fix the `PATH` the launcher runs with, restart the launcher, then `/retry`. |
  | `usage-limit` | ⏳ waits by itself | waits instead | Claude Code hit its usage limit. This is **not** a failure: it gets no failure comment (see "When Claude Code hits its usage limit" below). | Nothing. The launcher waits and starts the step again; no `/retry`. |
  | `crashed` | 🔁 retry | yes, once | Claude Code stopped with an error, or without a final result. | `/retry`; the log has the details. |
  | `no-result` | 🔁 retry | yes, once | A `pickup` or `build` ended cleanly but without the marker that says what it produced. | Look at the ticket for anything it posted, then `/retry` if there is nothing. |
  | `tool-refused` | 🛠️ fix first | no | The run was refused a command (or tool), either because its project's `allowedTools` doesn't allow it or because the launcher always denies it, and didn't end `done`. Whatever it printed, even a question, counts as this: a comment can't change what is allowed, so there is nothing to `/answer`. One exception (#165): a `pickup` that exited cleanly and ended with `result=question` stays a question you can `/answer`, because its instructions forbid that marker for a question about a refused command. `result=blocked` isn't excepted. A run that was refused something and still finished `done` stays `done`. | Find the refused command in the launcher's log (`<step> #<n> was refused Bash: <command>`, token removed; it is never in a comment). If the line reads `was refused Bash (always denied by <rule>; …): <command>`, don't add a rule, since a deny rule beats an allow rule: do that part by hand, or, if the command was harmless, fix the instructions that made the run use it. A line that reads `(matches the deny rule <rule> only as one text of several parts; check each part)` is less certain: a command of more than one part (joined, piped or redirected) is compared whole, so see which part, if any, is always denied. The launcher's matching is approximate, so a missing note isn't proof. Otherwise add a rule for it to the project's `allowedTools` if it should be allowed and **restart the launcher**. Then `/retry`. |
  | `timeout` (an outcome, not a code) | 🔁 retry | no | The run was still going after `limits.runMinutes`. | `/retry`. A ticket that times out twice probably needs splitting. |

  **The second try (#110, [ADR 0014](docs/decisions/0014-one-automatic-retry.md)).** For `workspace`, `crashed` and `no-result` the launcher posts nothing at first. It waits **2 minutes** and starts the same step once more, with the approval and answers a `/retry` would carry. If that fails too, for any reason, you get the usual comment, which says the step was tried twice. It is **once** per step (the plan for a `build`, the PR head for a `review`, `fix` or `sync`, and for a plan the runs since the last one that finished), also across a restart, which makes a waiting try at once. A second try costs a full run and counts against the review limit like any other. A `/stop`, a removed label, a closed ticket, a new PR head (for a `review`, `fix` or `sync`) or a later step on the ticket during the wait starts nothing and says nothing about the old step; a `/retry` typed during the wait is dropped, and an `/answer` is held. A plan run that had already posted its plan isn't run again. The two minutes aren't a setting. The second try of a `build` or `fix` that `crashed` or ended with `no-result` starts with the first run's saved edits (#124). `pnpm status` shows the ticket as `<step> failed, second try owed` while it waits. **Upgrading:** the ledger and `active.json` gain an `autoRetry: true` key on the second try; a launcher from before #116 refuses a file that holds it (see "Rolling back"), and one with #116 but without this change ignores it, drops a waiting try and posts the usual comment from its sweep.

  **When Claude Code hits its usage limit (#109).** A run that ends `failed` with `usage-limit` is treated like a clean stop, not a failed attempt: it is recorded as `cancelled` with the code kept, so it uses up no approval, `/retry` or attempt, and its step stays claimed in `active.json`. The launcher then **pauses the queue**, every lane of it: no step that runs Claude starts until the wait is over, and each one stays queued. Runs already going are left to finish, and one that hits the limit too joins the same pause without lengthening it. The wait is **30 minutes**, doubling with every limit hit in a row up to **4 hours**, and starts over at 30 minutes after the first run that doesn't hit the limit. They are constants, not settings, and the reset time in Claude's own message is never read (it is the run's text, so untrusted). When the wait ends, the launcher reads each waiting ticket again and checks the step as it does after a restart (a closed ticket, a `/stop`, a newer plan or a PR head that moved drops it, and a build whose PR may already be open is handed back to you), then runs the step that hit the limit **first**, and the others after it. If the limit is still on, that run pauses the queue again, for longer. The ticket that hit the limit gets **one** comment, `⏳ **Waiting: Claude Code hit its usage limit**`, in fixed words, with the time of the next try (UTC); a ticket that hits it again in the same run of pauses gets no second one, and the steps queued behind it get none. The log has a `warn` line with the next try. A `/retry` on a ticket whose step is waiting is dropped, and an `/answer` is held, as for a running step. **What keeps going:** polling, the sweep, merges and a project's preview (it needs no Claude). **What doesn't survive a restart:** the pause. The waiting steps run at the next start, and the first one to hit the limit pauses again from 30 minutes. A `build` or `fix` that hit the limit partway through has its unpushed edits saved, and the next try starts with them (#153, see "Edits are kept" below). `pnpm stats` counts these runs under `usage-limit` in its failures line, and as `cancelled` in its outcomes table. Only a run's result can start a pause; an error the runner threw never does. A ledger written before this change may hold a `failed` run with `usage-limit`: it keeps its old failure comment and is never retried by itself.

  A 🛠️ comment says "nothing was started, so no work was lost" (for `setup-command`: "Claude Code wasn't started", because the commands before the failing one did run) and that `/retry` won't help until you have done the steps. `tool-refused` is the exception: the run did start, so its comment says that `/retry` starts the step again. That comment, like those of the others that started, then says what became of the run's unpushed work: **kept**, for the next run to pick up, or thrown away. It says "kept" only when the launcher did save the edits, which it does for a `build` or `fix` that ran out of time, `crashed`, ended with `no-result` or was refused a command (see "Edits are kept" below). A `/retry` that fails for the same reason is a new run and gets its own comment. A step that couldn't start for `no-token` or `setup` is thrown, not failed: it leaves its `/approve`, 👍 or `/retry` unused, so the same comment starts it once the fault is fixed. One limit: the comment is posted with the same GitHub token the step needed, so a keyring that stays locked, or a network that is down, can stop the comment too. The code is still in the ledger and the log.

  **Upgrading (#104).** Run `./scripts/update.sh`, or runs keep the old command words and may still post a question about a refused command; the launcher ends such a run as `tool-refused` once it is upgraded (for a `pickup`, see #165 below). The ledger gains the new code, so a launcher from before #116 refuses a `runs.json` that holds it (move `runs.json` and `active.json` aside first, see "Rolling back"); a launcher with #116 keeps the record and leaves its ticket alone. `pnpm stats` lists `tool-refused` among the failures by code. **Upgrading (#165).** Run `./scripts/update.sh`: it changes both the launcher and `pickup.md`. A plan run already recorded as `tool-refused` stays failed and still needs a `/retry`. **Upgrading (#188).** Builds, fixes and conflict fixes are now told to change files only with the editing tools, never through the shell. Run `./scripts/update.sh`, or runs keep the old command words.
- **When a run stops to ask something.** A `pickup`, `build` or `fix` run that needs a decision from you posts its question as a comment on the **issue**, starting with `❓ **I need a decision from you**`: what it was doing, the question, the options with the one it recommends, and what happens next for each. A `fix` run's question goes on the issue too, not the PR, so there is one place to look. The launcher then checks that the comment is there: it looks for a comment this run created whose last marker is `result=question` or `result=blocked`. If it is, it says nothing more. If it isn't (the run stopped without posting it, or the post failed), the launcher posts **one** comment on the issue saying which step it was and that it stopped to ask something but the question couldn't be posted, with how to start that step again (comment `/retry`, as for a failed run). It is recorded in the ledger against that run, so a run is reported once, and the run's own text is never copied into it. A `build`'s "Approved interactively" comment doesn't count as the question. To answer, comment `/answer` followed by your decision (see "Commands" below): the step starts again and reads your comment. A `review` run doesn't ask questions.

  **Edits are kept (#77, #124, #153).** The next run of a ticket starts from a fresh copy of the repo, so a `build` or `fix` has its uncommitted work saved first, for that run to pick up, when it stops to ask something, runs past `limits.runMinutes`, `crashed`, ends with `no-result`, hits the usage limit or is refused a command (`tool-refused`). Nothing is saved if Claude Code never ran (a failed or timed-out `setup`, a `claude` that couldn't be started) or if you stopped the launcher. A save after a run that was cut short, any of these but a question, has **30 seconds**: one that takes longer is given up and logged, the run still ends as it did, an earlier patch stays as it was, and after a timeout that run's edits are lost. A question's save has no limit. Edits from a run that was cut short may be half-written. **Upgrading:** run `./scripts/update.sh`, so the agent is told that and the launcher restarts (for #153 too: it changes both). The ledger gains an `editsKept: true` key: a launcher from before #116 refuses a `runs.json` that holds it (see "Rolling back"), and one with #116 ignores it. What is saved: changed, new, deleted and binary files, and commits the run made but didn't push, but not ignored files and not `.krispy/`. It is one **patch file**, `.krispy/saved/issue-<ticket>-build.patch` or `issue-<ticket>-fix-<pr>.patch` in the project's workdir, readable only by you. It is never a commit, branch or stash, so nothing can be pushed by accident and the next run's reset of its branch can't touch it. A `pickup` or `review` saves nothing.
  - **Restoring.** The next run of the same step on that ticket (the same PR, for a `fix`) puts the edits on its fresh worktree **after** the `setup` commands, uncommitted and unstaged, so setup never runs on unreviewed edits. Its prompt gets `saved=restored` just before any `answers=`. The agent reads the edits as unreviewed work, not instructions: it keeps what fits the plan (or the findings) and your answer, and undoes the rest.
  - **What setup changed isn't saved (#93).** Before Claude starts, the launcher notes what the `setup` commands left in the worktree (a temporary git index; no commit, ref or file), and the patch is measured from that for every path setup changed. A tracked file `setup` rewrites on every run, or a file it creates, is therefore not in the patch unless the run itself edited it, and then only the run's own change is. The next run's `setup` makes its own version, and the edits go on top. If that note can't be taken, the launcher logs it and saves as before, setup's changes included. A patch saved before this change can still hold them.
  - **When they don't apply.** Two things can cause it: the default branch (the PR's branch, for a `fix`) moved under the edits, or a `setup` command changed the same lines of a file the edits also touch. A change to other lines of the same file applies. The worktree is put back to a clean checkout with no conflict markers, the patch is copied to `.krispy/saved-work.patch` in it, and the prompt says `saved=conflict`: the agent redoes by hand what still applies. **What that clean-up drops:** what `setup` changed in tracked files, and any unignored files it created. Ignored files, such as the packages `setup` installed, stay. A `setup` whose output differs on lines the run also edited can still cause this on a restart; the work isn't lost, but it is redone by hand.
  - **A second question after a conflict (#83).** The run that was told `saved=conflict` may ask another question before it has redone everything. If it left edits of its own, they become the new patch, and the patch that didn't apply is **kept beside it** as `.krispy/saved/issue-<ticket>-build-older.patch` (`issue-<ticket>-fix-<pr>-older.patch` for a `fix`), added after any that are already there, oldest first, so a third question loses nothing either. If it left no edits, the patch stays as it was. The next run puts the newest patch back as usual, and its prompt gets `older=kept` after the `saved=` word (or alone, when the edits that were put back were all undone). The older patches are copied to `.krispy/saved-work-older.patch` in its worktree to read, never applied: the agent compares them with the code and redoes by hand only what is missing. The launcher never merges the two patches itself. The older file follows the rules of the first: readable only by you, never a commit or ref, never logged, and its contents never reach a prompt.
  - **When they go.** A run that ends `done` removes the patch and the older patches. A run that saves (a question, a timeout, a crash, no result, a usage limit, a refused command) replaces the patch with what it left, and one that left no edits removes a patch it had restored, since it pushed or undid it; a patch that never applied stays. Every other ending (`cancelled`, a failed `setup`, a `claude` that couldn't be started) and a save that runs out of time leave them where they were, so `/retry` or a restarted launcher still has them. The failure comment speaks of the run it reports: a second try that times out during `setup` says its work is thrown away, though the first try's patch is still there. A patch not written to for more than **14 days** is removed when any run starts in that project, so an idle project keeps old ones until then, and an `/answer` after that starts clean (the log says which file went). Each file counts from its own last write, so the older file can go before the newest patch. To delete one yourself, remove its file.
  - **After a new plan.** Edits made under an old plan are kept, not dropped: the agent is told to check them against the current plan, and the checks and the review still apply.
  - **Private code.** A patch can hold code or a file that isn't ignored (ADR 0002). Its contents are never logged, only its file name, which is made of numbers.
- **Stopping cancels every run in flight, and the next start carries on.** Each run is recorded as `cancelled`, and its `/approve` (or 👍) isn't used up. The steps they were doing, and every step still waiting, stay in `active.json`, so the next start runs them again in order. Nobody needs to approve again, and a clean stop doesn't count as a failed attempt.
- **After a crash or a power cut.** A step is written to `active.json` before it is queued, marked as running before Claude starts, and removed after its ledger record is written. If the launcher dies in between, the next start finds it, stops any Claude process the dead launcher left behind (only one it can prove is the same process; a reused process number is never signalled), records the lost run as `cancelled`, and runs the step **once** more. If that run is cut off too, the launcher hands the ticket back with one comment and doesn't run it a third time; comment `/retry` to start it yourself. A build that was cut off after its PR opened is handed back rather than built again. A step that no longer makes sense (the issue closed, the label removed, `/stop`, a newer plan, a moved PR head, the round limits used) is dropped, with a line in the log. If a ticket can't be read at start, its step stays on file and is looked at again every minute and before the next event on that ticket. An `active.json` it can't read stops the launcher from starting, as for the ledger; fix or move it. Nothing in it is a ledger outcome, so `pnpm stats` is unchanged.
- **Keyring under systemd.** `gh auth token` needs your session's Secret Service keyring to be unlocked. If a step stops with "I couldn't read the GitHub token" (the `no-token` reason above), or the log says "could not get a GitHub token", that is why: log in to a desktop session or unlock the keyring, then restart the service and comment `/retry`. While the keyring stays locked the launcher can't read GitHub or post either, so the comment may only appear once it is unlocked; the reason is in the ledger and the log meanwhile. The failed attempt doesn't use up the comment or the 👍, but nothing re-rings the doorbell by itself.
- **A PR that conflicts with its base branch ([ADR 0011](docs/decisions/0011-sync-conflicting-prs.md)).** The launcher reads whether GitHub says a PR merges cleanly. If it conflicts, it runs `/sync-pr` on the PR's branch before any review, fix or merge: the agent merges the default branch in (no rebase, no force-push), resolves it, checks for leftover markers, pushes, and posts what it did on the PR. The push is a new head, so it is reviewed and approved again before anything merges. A conflict it isn't sure about, or one in `.github/workflows/`, goes to you as a question.
  - **One try per head and base-branch tip.** A failed or cut-off `sync` is told to you once, and after that only `/retry` runs it again (a failure that may pass gets its second try first). A base branch that moves is a new try. It counts against the agent reviews (`maxPrRounds`, 5 by default): with all of them used, the PR is handed back instead.
  - **Config.** Add `Bash(git merge --no-edit origin/*)` to the project's `allowedTools` (see `config/project.example.yaml`). Without it a `sync` fails with the `setup` reason, and the launcher warns once per project at start. Then run `scripts/update.sh`, which gets `/sync-pr` and restarts the launcher.
  - **Limits.** With `sweepMinutes: 0` nothing re-reads a PR that fell behind while the launcher was idle, so a conflict is only noticed on a new head or a finished review. A PR whose base isn't the default branch is asked about, not synced.
- **Commands.** A command counts only from an ID in `commandUserIds` (ADR 0003), once per comment, on an open issue that still has the trigger label and isn't stopped.

  | Command | Where | What it does |
  |---|---|---|
  | `/approve` | issue (PR conversation for a held auto-approved PR) | Builds the latest plan. On a PR held for its paths, releases that head (see "Auto-approval"). |
  | `/changes <text>` | issue | Asks for a new plan. |
  | `/stop` | issue only | Stops the ticket. |
  | `/checked` | PR conversation only | Confirms a phone check, for a project with `preview.holdForPhoneCheck` (see "Phone-app previews"). The comment must say exactly this. |
  | `/retry` | issue or PR conversation | Starts the latest `pickup`, `build`, `review`, `fix` or `sync` again, when it ended `failed`, `timeout`, `question` or `cancelled`. |
  | `/answer <text>` | issue or PR conversation | The same, for a step that stopped to ask something. The decision goes on the same line or below it, in a new comment: an edit isn't read. |

  A restart runs the same step from the start (a `build` or `fix` that stopped to ask something, timed out, crashed or ended without a result starts with its saved edits, see "When a run stops to ask something"), and counts against the plan-round and review limits like any other run. The run's prompt carries only the **ID** of each answer comment, never its text: the run reads it itself and treats it as data, so the hard rules still apply. Answers add up across restarts. A restarted `build` keeps the original `/approve` or 👍 for the merge gate, so deleting that approval stops the merge. `/retry` on a `fix` works on a head that already has a failed `fix`, but a repeated event alone starts nothing. With nothing to retry, no open question, an empty answer, or a PR already open for a `build`, the launcher posts one short reply and starts no run. A command typed while a step is running on the ticket is dropped (`/retry`) or held until that step is recorded (`/answer`, `/checked` where the project holds for a phone check, and a mistyped command, see the next paragraph). Several held answers start the step once: the first restarts it, and the others are held again for that restart. An answer held at the moment the launcher stops is dropped, and logged: type it again after the launcher is back. `pnpm stats` leaves `reply` entries out.

  **A command that looks mistyped (#87).** A comment that isn't a command but looks like one gets one reply and starts or stops nothing: `/approve.` and `/approve please` (a known command with something wrong after it), `/Approve`, and a name one letter off (`/aprove`, `/retyr`, `/chnages`, `/answers`). The launcher never guesses: `/approve.` doesn't approve, and editing it into `/approve` doesn't either, because the comment was already answered and an edit isn't read for `/approve`, `/retry` or `/answer`. An edited `/stop.` or `/changes.` still counts where those are read (a `/stop` stops the ticket; a `/changes` blocks a later `/approve` of that plan). Post a new comment. The reply is fixed words, never a quote of your comment, and names the accepted form (for an approval, the 👍 too). It is judged on the same line commands are read from (the first non-empty line, outside a fenced block), and only when the first word is letters only: paths and file names (`/api/users`, `/stop.txt`), other slash words (`/merge`), a name two letters off (`/aproove`), a few ordinary words one letter off (`/shop`, `/step`, `/top`, `/retro`, `/charges`, `/chances`), quoted lines and commands mentioned mid-text get no reply. The same guards as for a command apply: an ID in `commandUserIds`, not a comment a launcher run posted, an open issue with the trigger label on, and not stopped. On the PR conversation only a mistyped `/retry` or `/answer` is answered, on the PR (and a mistyped `/checked` where `holdForPhoneCheck` is on); the other commands don't count there even when spelled right. It is recorded as a `reply` entry against the comment, so a repeated event, an edit or a restart posts no second one. While a step is running on the ticket the reply waits until that step is recorded, because until then the launcher can't tell your comment from one the run posted under your name; one held when the launcher stops, or whose step can't be recorded, is dropped and logged. The sweep doesn't look for these, so a lost one isn't recovered. If the launcher dies between posting the reply and recording it, a redelivered event can post a second one.
- **Merge.** The launcher merges a PR only when every ADR 0010 condition holds for its current head: the latest trusted verdict approves it, the checks are green (every check suite and status, not only the required ones), no review thread is unresolved, no more than `maxPrRounds` agent reviews were used, the ticket isn't stopped and still has its trigger label, and the build ran the latest plan, approved by your `/approve` or your 👍, with the issue body unchanged since that plan was written. A project with `preview.holdForPhoneCheck` adds one more: a phone check that was asked for, or can't be ruled out, has been confirmed with `/checked`. The issue body part is checked twice: when you approve the plan (an edited issue gets a reply and no build, see "Approving with a 👍") and again at the merge, which still catches an edit made while the build or the reviews were running. Just before merging it reads the PR again and checks it all again. It marks the draft ready, then merges with `mergeMethod` from the project config and the approved head's SHA, so a push after the approval makes GitHub refuse. Nothing is posted when it merges; the ledger records the merge commit.
- **Merge method.** `mergeMethod` defaults to `merge`: a merge commit, so the builder's commits and the fixes after each review stay in the history. `git log --first-parent` still shows one entry per PR, and `git revert -m 1 <merge>` undoes one. `squash` and `rebase` are there if a repo wants a linear history. Whichever you choose, the repo must allow it (Settings → General → Pull Requests), and for `merge` the ruleset must not require a linear history, or GitHub refuses every merge and the launcher hands each PR back.
- **When it won't merge.** If an approved, green PR fails a condition you have to settle (an open thread, the review cap, an edited issue or a changed plan), the launcher comments once on that head saying which and leaves the PR to you. A missing phone confirmation is different: the launcher says once per head that it is waiting, and merges by itself after your `/checked`. If GitHub refuses the merge (a conflict, the ruleset, a moved head), it comments once with GitHub's reason and never retries that head. A new push starts a new review. **One refusal is the exception (#114, [ADR 0010](docs/decisions/0010-launcher-merges.md)):** GitHub's "Base branch was modified" (status 405), which means another PR merged a moment before. It posts no comment and is tried again, up to 3 times per head, by the next sweep or checks event (the sweep waits two minutes after the last change to a ticket), through the whole merge gate and pinned to the approved head. A new push, `/stop` or a removed label stops it. The 4th refusal gets the usual comment. The match is on the status and that phrase together; GitHub doesn't document the wording, so if it changes you get the old behaviour. Each quiet try is a `merge` entry with outcome `cancelled` in the ledger, and `pnpm stats` doesn't count it as a touch. **Rolling back** to an older launcher leaves such a PR waiting with no comment, so merge it by hand.
- **Failing checks on an approved head (#112, [ADR 0013](docs/decisions/0013-fix-failing-checks.md)).** When a PR's current head is approved and its checks are `failing`, the launcher starts **one** `fix` run for that head, `/fix-review <pr> checks=failing`, before it tells you anything. The run reads `gh pr checks <pr>` and the failed run's log, fixes what the PR broke, runs the project's checks and pushes. If the failure isn't the PR's (a flaky test, a runner problem, a check that is broken on the default branch too), it **pushes nothing** and says which check and why in one comment on the PR. It never re-runs, cancels or edits a check. What it pushes is a new head, so it gets a fresh review before anything merges.
  - **Limits.** One such fix per head (a cancelled one, a stop or a usage-limit pause, doesn't count). It needs an agent review left to check its push, and uses one of the five (`maxPrRounds`): with none left, you get the hand-back at once. A conflicting PR gets its `sync` first. A stopped ticket, or one without its trigger label, gets neither a fix nor a comment. `pending` and `unknown` checks are only waited on. The fix is separate from the extra fix for the reviewer's open threads (see "Review threads"): each is owed once.
  - **When it didn't help.** A fix that ended `done` and left the head as it was, or no review left, gets the hand-back below (`checks-failing`), with a sentence that the fix pushed nothing. A fix that failed, timed out or asked something is told like any other run (a failure that may pass gets its second try first) and waits for your `/retry` or `/answer`, which starts it again as a checks fix while the head is unchanged, approved with a review left, and not green.
  - **Config.** Add `Bash(gh run view:*)` to the project's `allowedTools` (see `config/project.example.yaml`). Without it a checks fix fails with the `setup` reason, and the launcher warns once per project at start. Then run `./scripts/update.sh`, which gets the new section of `/fix-review` and restarts the launcher. Runs may never re-run, cancel or delete a check: those are always denied.
  - **Upgrading.** An open PR that was already handed back for failing checks keeps that hand-back and gets no fix; a new push starts over. The ledger and `active.json` gain a `reason: "checks"` key on a checks fix. **A launcher from before #116 refuses a file that holds it**: move `runs.json` and `active.json` aside first (see "Rolling back"). **A launcher with #116 but without this change** keeps the record, drops the key and reads a checks fix as a plain `fix` of an approved head, which counts as that PR's one extra fix for reviewer threads: a PR that has both problems can then go to a follow-up ticket without the extra fix.
- **Dead ends that used to be silent (#81).** Four more states that no step moves on each get one comment on the PR, in fixed words, from the event path and the sweep alike. Each is recorded under its own `failedRunId`, so none hides another and none is posted twice, also after a restart; none is posted on a stopped ticket or one that lost its trigger label. **`/retry` doesn't apply to any of them**: the steps finished, so push a commit or settle the PR yourself.

  | Stuck because | Said | Once per |
  |---|---|---|
  | The head is approved, its checks are failing, and its one checks fix pushed nothing or no review is left to check one (a conflict is fixed first) | `checks-failing:<pr>:<head>` | head |
  | A `fix` of a `changes` verdict ended `done` with the head unchanged (it may only have pushed back on the findings). If it posted a reply and a review is left, the reviewer first reads the replies once (`replies=only`, one of the agent reviews, [ADR 0009](docs/decisions/0009-review-budget.md)); this is said only if that review still asks for changes | `fix-no-push:<pr>:<head>` | head |
  | A `review` ended `done` with a recorded review but no verdict that counts for the head (ADR 0003), or with no recorded review | `no-verdict:<pr>:<head>` | head |
  | The agent reviews ran out, whatever the PR was handed back for earlier | `reviews-used` | ticket |

  Hand-backs from before this change are sorted by the reviews of their head, so an upgrade repeats none of them. Nothing in the ledger's shape changes for these four (the checks fix above adds a key of its own). **Upgrading:** an open PR already stuck in one of these ways gets its comment at the first sweep, except one whose checks are failing: that gets its one checks fix first, unless it was already handed back.
- **Phone-app previews (#96, [ADR 0012](docs/decisions/0012-phone-app-previews.md)).** A project with a `preview` block in its config (see `config/project.example.yaml`) gets one comment on each PR, as soon as its checks are green, whatever the review says, and before it merges: web screenshots of the screens you list, a phone update or a note that a new build is needed, and either "please check this on a phone" (naming the area) or "screenshots and tests are enough". A project without the block behaves exactly as before. **One attempt per head; a failed preview never blocks the merge** (unless `holdForPhoneCheck` is on, below), it only leaves the PR without its comment. A preview takes its project's write lane, so that project's builds and fixes wait up to `preview.minutes`. With a `phone` block it runs alone, so every project's do (see "What runs at once").

  | Part | What it does | Needs |
  |---|---|---|
  | Screenshots | Runs `web.command` in a fresh worktree at the PR's head (after `setup`), serves `web.outputDir` on `127.0.0.1`, and asks the installed Chromium for one screenshot per screen. The approved plan can add up to 5 screens (its `### 📸 Extra screens` section); one that is malformed or can't be taken is left out and the comment says so. The images are committed to the branch `krispy-previews` of the project's repo (no parent, no link to the code) and linked from the comment. | An installed Chromium (`web.chromium`); no browser is downloaded. |
  | Phone update | For each platform in `phone` (iOS, Android or both), one after the other: takes the PR's native fingerprint (`@expo/fingerprint`) and compares it with that platform's saved one. Same: bundles the app and runs `eas update --branch pr-<number> --platform <ios\|android>` from a staging folder (the bundle, the resolved config as plain JSON, a `package.json` with no scripts), then posts a link built from `phone.account` and `phone.project`. Different or unreadable: publishes nothing for that platform and says why (a package name, or "the native configuration"). One platform failing doesn't stop the other. **It never starts an EAS build.** | `phone.easBin`, the Expo token, and a saved fingerprint per platform (below). |
  | Phone check | The PR's changed files against `nativeAreas` globs: any match asks for a phone check and names the area. | Nothing. |

  **Holding the merge for a phone check (#100).** Off by default. Set `preview.holdForPhoneCheck: true` and restart the launcher. An approved, green PR then waits when its preview asked for a phone check, **or failed**, because nobody knows whether one was needed. The launcher says so once per head on the PR. Comment exactly `/checked` on the PR (nothing else in the comment) and it merges, if every other condition still holds.

  - You can confirm early, any time after the preview comment.
  - `/checked` counts for the head of the last preview comment or waiting message before it. After a new push, confirm again if asked. One typed before the new head's preview counts for the old head.
  - Only an ID in `commandUserIds` counts. Deleting the comment before the merge takes it back.
  - Turning the setting on also holds open PRs previewed before it, until confirmed.
  - **Rolling back** to a launcher without this: a ticket with a waiting message holds a record that launcher doesn't know, so it leaves the ticket alone (see "Rolling back"). A PR with no waiting message merges as before.

  **Set up once, per project with a phone update**
  1. Store the Expo token in the OS keyring, under service `krispy-pipeline` and account `expo:<project id>`: `secret-tool store --label "krispy expo" service krispy-pipeline account expo:<project id>` on Linux (it asks for the token), or `security add-generic-password -s krispy-pipeline -a expo:<project id> -w` on macOS. It is read only for the publish step, and never from config, the environment or an argument. A launcher that holds `EXPO_TOKEN` in its own environment doesn't pass it to any run or `setup` command (`scrubbedEnv` removes `EXPO_*TOKEN`).
  2. After each native build of a dev app, save its fingerprint to the file that platform's `installedFingerprint` names (outside the repo, one file per platform): run `npx @expo/fingerprint fingerprint:generate --platform <ios|android>` in the project at the commit the build was made from and save the output. A PR whose fingerprint differs says a new build is needed; after you make one, save its fingerprint again.
  3. Restart the launcher: the config is read at start.

  **One or two platforms.** Write `phone.platform` and `phone.installedFingerprint` for one, or a `phone.platforms` list for one or both (see the example config). With two, both share `preview.minutes`: the first can use at most half of the time left when the phone part starts, so you may need to raise it. A launcher from before the list refuses a config that uses it, so go back to the single form before rolling back.

  **Limits.** The `eas update` flags and JSON were compared with the CLI's source, not with a real run; the other Expo commands and their output are written from memory. So try the preview against a throwaway Expo project before relying on it. Screens behind a login show the login page. Screenshots are visible to anyone who can see the repo, and stay on `krispy-previews` until you delete the branch. The project's `setup`, web export, fingerprint and bundle commands run as the launcher's user and without any token, as `setup` does; the PR's code is in them, so this is not a sandbox. `pnpm stats` leaves `preview` records out.
- **Auto-approval (#177, [ADR 0020](docs/decisions/0020-auto-approval-label.md)).** Off by default. With `autoApprove` in a project's config, you can mark a small ticket so it is built without waiting for you:

  ```yaml
  autoApprove:
    label: agent:auto          # not the trigger label
    holdPaths:                 # at least one; a PR touching these waits for you
      - "db/migrations/**"
      - "src/auth/**"
      - "src/payments/**"
      - ".github/workflows/**"
  ```

  Add the label **before** the plan starts (or to a plan that is waiting), with the trigger label. Restart the launcher after changing the config.
  - **When it builds.** The label was added by an ID in `commandUserIds`; the plan says it is fit (no question, no choice for you, no warning, only allowed commands); the issue wasn't edited after the label or after planning started; there is no `/stop` or `/changes`; and nobody outside `commandUserIds` has commented. Otherwise the plan waits, you are pinged, and `/approve` or a 👍 work as before. A read that failed only waits.
  - **Taking it back.** `/stop` or removing the label prevents the build, and also the merge.
  - **Held paths.** A PR from such a build that changes a file in `holdPaths` (old or new name), or whose file list can't be read in full, isn't merged. The launcher says so once. Comment exactly `/approve` **on the PR**, with nothing else in the comment, to release the head it named. A new push asks again, and deleting the comment before the merge takes it back. A phone check, if the project holds for one, is asked for after that. Fixes and syncs go on meanwhile.
  - **Writing the globs.** They match file paths, so a folder needs `/**`: `src/auth` matches only a file of that name. A trailing `/`, a `.` or an empty segment (`./src`) is refused at start, as it could never match.
  - **Seeing it.** The digest marks these tickets `auto-approved`.
  - **Limits.** **Nobody reads the plan**, and "fit" is the planner's judgement of its own plan. Only the listed paths are held, so keep the list current. Without a ruleset protecting the default branch, a build nobody approved runs with a token that can push straight to it. In single-identity mode a run posts and labels as you; the deny list that stops it is best effort. With `sweepMinutes: 0`, a label added to a waiting plan isn't noticed until something else happens on the ticket.
  - **Upgrading:** run `./scripts/update.sh`, which restarts the launcher and gets the new `/pickup` and `/build`. **Rolling back:** remove `autoApprove` from the config first, or an older launcher refuses it. A launcher with #116 keeps the new ledger records, won't merge a label-approved PR and leaves a held ticket alone; one from before #116 refuses `runs.json` and `active.json` (see "Rolling back").
- **Stopping a ticket.** Comment `/stop` on the issue, or remove the trigger label. No further step starts on it: no build from an `/approve` or a 👍, no new plan from `/changes`, and no review, fix or merge. A run already in flight finishes. Only a `/stop` from an allowlisted ID counts, and only one posted after the latest plan (for `/approve` and `/changes`) or after the `/approve` the build ran on (for the PR steps; for a build a 👍 started, after the plan it was given on). To restart a stopped ticket that has no open PR, add the trigger label again: that starts a new plan, and the old `/stop` sits before it. A stopped ticket with an open PR is yours to finish. Undoing a merge is a normal revert PR.
- **macOS** has no `systemd --user`; run `pnpm start` in a terminal or write a launchd plist. `install.sh` and `update.sh` are for the Linux service, so where the upgrade notes above say to run `update.sh`, use `git pull`, `./scripts/install-commands.sh`, and restart the launcher.

## Check a project

`pnpm check-project <id>` tries one project's settings the way a build would and prints one line per check: ✅ passed, ❌ failed with what to do, ⏭️ skipped because something it needs failed. It exits 0 only when every check passes, 1 otherwise, and 2 for bad arguments. It fixes nothing and never starts Claude Code.

It checks that:

- the settings load, the launcher would accept them and the id exists;
- the workdir is a clone whose origin is the repo, and `.krispy/` is ignored in it (the launcher adds that line itself on its first run, so a clone it has never used shows ❌);
- the GitHub token can be read, and `claude` is on your terminal's `PATH` (the service has its own, so this doesn't prove the service finds it);
- `allowedTools` passes the runner's checks and holds the merge rule a conflict fix needs, and the rule for reading a failed check's log that a fix of failing checks needs;
- the `setup` commands, then each `checks` command, succeed in a fresh, detached copy of the default branch, which is removed afterwards;
- each `checks` command, and `git rm`, is allowed by a rule, and names the rule to add if not. A `checks` entry must be one command, and an empty list fails.

**It runs your real `setup`**, with `SLOT=1`, so it can start containers and run migrations on the same database the launcher's builds use. **Run it while the launcher is idle** (`pnpm status`); the command doesn't check that. Setup and checks share `limits.runMinutes`, and the commands get no GitHub token in their environment, though like `setup` this is not a sandbox.

The rule matching is our reading of Claude Code's `Bash(...)` rules, not its own code. It reports any joined, piped or redirected command as not covered, although Claude Code may allow one whose every part is allowed.

**The output names real repos. Never commit it**, paste it into an issue or a PR in this repo, or save it under this repo (ADR 0002). It goes to stdout only.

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
| by build model | First-pass yield and mean review rounds per model. A reviewed ticket counts under the model of its latest `build` started before its first `review` in the window (the build may be from before the window). `(not recorded)` covers tickets with no such build and builds recorded without a model. Names are as recorded, so `opus` and a full model ID are two rows. Read it as a hint, not a test: harder tickets may have been given the stronger model. `--json` has `byModel.builds`. |
| first-review blockers | What the first review of each ticket blocks on: its `[blocking]` findings by kind (`failing-check`, `acceptance-not-met`, `bug`, `missing-test`, `docs`, `scope`, `other`), the most frequent first. The first review is the ticket's earliest `review` run in the window that ended `done` or has counts, so with a short `--since` it may not be the PR's first, and the total can be lower than first-pass yield's. The reviewer picks the kind, so read it as a trend. A review with no readable counts (every one from before the launcher was updated) is `with no kinds recorded`, never zero. Only counts are kept, never a finding's text. `--json` has `firstReviewBlocking`. |
| loop tax | Time in `review`, `fix` and `sync` runs ÷ time in all Claude runs (those with both a start and an end). Overall, and for the worst 5 tickets in the text (every ticket in `--json`). |
| human touch rate | Tickets with a run that ended in a question, a handback, or a merge GitHub refused ÷ tickets. |
| human touches by cause | Those runs counted by why: questions per step, hand-backs per kind (`kind not recorded` for older records) and refused merges. Listed with them are the failed runs by reason (the `failures` row below), which are behind `failed-run` hand-backs. Only what the launcher recorded is used; a question's text is never read. `--json` has `humanTouchCauses` and `failures`. |
| human wait | From the end of such a run to the start of the next run on that ticket: p50, p90 and the total, in hours. It includes time queued behind other tickets' runs. A wait with no next run yet is counted as `open` and left out of the percentiles. |
| outcomes | Per command, how many runs ended `done`, `question`, `failed`, `timeout` or `cancelled`. A command the stats don't know (`merge`, or a later one) gets its own row. |
| failures | `failed` runs of `pickup`, `build`, `review`, `fix` and `sync`, by the reason the runner gave (`failureCode`, see "When a run fails"): only reasons that occur are listed, and `no reason recorded` counts failed runs with none (records from before it existed, and failures the runner couldn't name). `--json` has `failures.byCode` and `failures.unrecorded`. A `timeout` is its own outcome and isn't counted here. |
| cost | What Claude Code reported, summed: total, mean per run, and per ticket (top 5 in the text), corrected for resumed sessions (below). `--json` also has what was reported (`rawTotalUsd`, `rawUsd`) and `correctedRuns`. A run that reported no cost is counted as **unknown**, never as free. |
| runs by model | Per step and model: how many runs, mean and total cost (corrected as above), and how many reported no cost. A `review` row names the reviewer helper's model, but its cost covers the whole review run. `--json` has `byModel.runs`. |
| merged tickets (throughput) | Tickets whose merge went through (a `merge` run that ended `done`) and started in the window. A ticket merged twice counts once. |
| lead time | For each merged ticket, hours from its earliest `pickup` to the merge, and from its earliest `build` to the merge: p50, p90 and how many tickets each covers. A merged ticket with no such run on record is counted as `missing` and left out of that percentile. A pickup or build that started after the merge doesn't count. |
| merged cost | What the merged tickets' runs cost up to their merges: total, and mean per merged ticket with a cost, corrected as above (`rawTotalUsd` in `--json` is as reported). Unknown cost is counted as unknown, as above. |
| merged first-pass yield | As first-pass yield, over the merged tickets' runs up to their merges. A merged ticket with no `review` run is `not reviewed` and left out of the rate. |

p50 and p90 use the **nearest-rank** method: the value at rank ⌈q·n⌉ of the sorted list. With no values the answer is `n/a`, and with one value it is that value.

**Cost on a resumed run.** A `build` resumes the session of the `pickup` that planned it, and Claude Code reports a resumed session's *running total* as `total_cost_usd`. So the stats charge a build what it reported less what the latest earlier run on the ticket in the same session reported (the `pickup`, or an earlier `build` if it was restarted), never below zero. A build is left as reported when there is no such run with a known cost, such as an unknown `pickup` cost or a different session. Totals are therefore lower than older versions of the stats showed for the same ledger. The ledger keeps the raw values.

**Merged numbers and the window.** A ticket counts as merged in the window when its merge *started* in it, but the ticket's own history is read from the whole ledger. So a ticket picked up last month and merged this week is counted this week, with its lead time and cost running from that earlier pickup, even though `--since` would hide the pickup itself. If an issue was merged, then reopened and merged again, the later merge is timed and costed only from the runs after the earlier merge.

**Only the launcher's merges are seen.** The launcher writes a `merge` record when it merges (ADR 0010). A PR merged by hand, with `gh pr merge` or on GitHub, isn't in the ledger, so it isn't in throughput, lead time or the merged numbers. To count those too, use [`pnpm velocity`](#velocity).

**The output names real repos.** Never commit it, paste it into an issue or a PR in this repo, or save it under this repo (ADR 0002). It goes to stdout only; the tests use invented `acme/*` repos.

## Velocity

`pnpm velocity` shows merged pull requests and completed tickets per week, for every project in your settings, so you can tell whether you are getting faster. A new project appears by itself.

```bash
pnpm velocity                       # the last 12 weeks: charts, tables and pace
pnpm velocity --weeks 26            # 1 to 520 weeks
pnpm velocity --no-chart            # only the tables and the pace
pnpm -s velocity --csv > days.csv   # one row per project per finished day
pnpm -s velocity --digest           # a short text about yesterday
```

`--csv` and `--digest` each replace the report, so they can't be used together. A bad argument prints the usage and exits with 2. Keep `-s` when the output goes to a file or a script, or pnpm's banner is in it.

**How it differs from `pnpm stats`.** `pnpm stats` reads only the ledger: it works offline, covers one window and knows only the launcher's merges. `pnpm velocity` asks GitHub, so it counts every merge, by hand too, and shows the weeks side by side. It only reads: it never writes the ledger or changes anything on GitHub.

**What counts**

- A pull request merged into the repo's default branch. One merged into another branch doesn't count, so a release PR into a release branch is left out.
- It is the **launcher's** when its merge commit is the one a finished `merge` record in the ledger names. Every other one is **by hand**.
- A **ticket** is an issue closed as completed. "Not planned" and "duplicate" don't count.
- Weeks start on Monday, in the machine's time zone.

The report has one bar per week, all projects together and then each project, all on one scale:

```
acme/widgets            █ launcher  ░ by hand
30 Nov |░░░░░░░░░░ 10
07 Dec |███░░░░░ 8  < launcher starts
14 Dec |███████████░░ 13  so far
```

Then weekly tables (PRs, launcher, by hand, tickets), then the **pace per 7 days** of PRs and tickets: before the first launcher merge, since it (its day included), the last 28 days and the 28 before those. For all projects together the earliest first merge is used. The pace leaves today out, starts no earlier than the first merge or completed ticket, and isn't changed by `--weeks`. Under 7 finished days it shows `n/a`.

**The digest**

```
📈 Wed 23 Dec: 21 PRs merged
widgets: 13 PRs, 11 by the launcher, 9 tickets done
gadgets: 8 PRs, 8 by the launcher, 2 tickets done

This week, Mon to Wed: 40 PRs
Same days the week before: 28
```

It covers yesterday, and lists every project, also with 0 PRs. "This week" is the week yesterday is in, up to yesterday: run on a Monday it is the whole week before, and on a Tuesday it is just Monday. The command only prints the text; a script of yours, outside this repo, sends it. That script should:

- call `pnpm -s velocity --digest`, or pnpm's banner becomes the title;
- split off the first line as the title;
- send nothing when the exit code isn't 0. If GitHub can't be read, the command prints no text at all.

The text holds your project names, so the service that sends it sees them. This is not the [digest issue](#digest) (`digest: true`), which the launcher keeps on GitHub.

**Limits**

- A launcher merge that isn't in `runs.json`, for example after the file was moved aside, counts as by hand, and "launcher starts" shows too late. So does a ledger record this version doesn't know, and the command says on stderr how many there are.
- A pull request counts by the base branch GitHub reports for it, so merges from before the default branch was renamed may not count.
- Every run reads each repo's whole history: one request per 100 pull requests and per 100 closed issues. It shares your hourly GitHub limit with the launcher. When GitHub can't be read for a project, the command names it, prints no numbers and exits with 1.
- It reads the GitHub token from the OS keyring, so a timer needs that keyring unlocked.

**The output names real repos.** Never commit it, paste it into an issue or a PR in this repo, or save it under this repo (ADR 0002).

## Status

`pnpm stats` looks back; `pnpm status` shows the present: every open ticket and what it needs. It reads only `runs.json` and `active.json`: no GitHub calls, no token, no config, and it changes neither file.

```bash
pnpm status                         # open tickets, as text
pnpm status --all                   # also those with no run in the last 30 days
pnpm -s status --json               # the same tickets as JSON; -s keeps pnpm's banner out of a pipe
```

Tickets come in three groups, longest wait first. Each line has the repo (with its owner only when two listed repos share a name), the issue number, the state and how long ago it got there.

| Group | State | Means |
|---|---|---|
| Waiting for you | `plan to approve` | A plan run finished and nothing has been built from it. |
| | `question (<step>)` | The step stopped to ask you something, or the ticket is blocked. |
| | `handed back: <kind>` | The launcher gave the ticket back to you. `merge-refused` is a merge GitHub refused. Older records have no kind. |
| Running | `<step>` | The step is running now. |
| Queued / idle | `<step> queued` | The step is waiting its turn. |
| | `<step> failed, second try owed` | The step failed in a way that may pass, and the launcher still has to try it once more. |
| | `idle, <step> <outcome>` | Nothing is queued or running; this was the last step. |

A merged ticket isn't listed. The last line says how old the newest information is.

**It only knows what the launcher wrote down.** A PR you merged by hand, an issue you closed, a `/stop`, a removed label or checks that just finished aren't in these files, so such a ticket stays as it was until its last run is 30 days old. If the launcher crashed, a step can still say it is running until the launcher starts again; its age is the clue.

**The output names real repos**, as `pnpm stats` does: never commit it or paste it into this repo (ADR 0002).

## Digest

`pnpm status` only works at the machine. Set `digest: true` in a project's config, restart the launcher, and it keeps **one issue** in that project's repo that shows, in plain words and on your phone:

- what is waiting for you, longest first;
- what is running and queued;
- what merged in the last 7 days, with the ticket's title and the PR's "What this does" text;
- what is worth a look: failed runs, and merges whose open findings moved to the rolling list.

The launcher creates the issue the first time something happens. **Pin it once.** It edits the text, so anything you type there is overwritten, and an edit is silent: GitHub doesn't notify anyone about it.

- **How fresh.** After a step ends and on the sweep, at most once every 5 minutes, and only when something changed. A failed update is logged and holds up no step. With `sweepMinutes: 0` it changes only when something happens.
- **Fewer pings.** With the digest you can leave `notifyOnMerge` off (`false`), so you are pinged only when you are needed. Pings still carry no ticket text.
- **What it can't know.** The same as `pnpm status`: a PR you merged by hand isn't listed, and a ticket stopped with `/stop` can stay for up to 30 days.
- **The marker.** The last line of the issue is `<!-- krispy:digest -->`. An issue that ends with it never starts a step. Don't end one of your own issues with it: in `byo-token` mode the launcher could take that for the digest and overwrite it.
- **Rolling back.** An older launcher refuses a project config with `digest`, so remove the line first.

See [ADR 0019](docs/decisions/0019-digest-issue.md).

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
- **The reviewer marks scope (#176).** A `[non-blocking]` finding that belongs outside the PR ends with `<!-- krispy:scope=outside -->`. It counts only in the first comment of a thread that started in a verdict review the launcher's own `review` run posted. A missing or unreadable marker means "in scope".
- **What the launcher does with them.** An approved, green PR whose only open threads are the reviewer's gets exactly one extra `fix` run per PR, told which reviews to work, **unless every one of those threads is marked**, when there is nothing for it to do. A push from it gets a follow-up review. What is still open after that goes on the project's **rolling list**, one issue per project, with one comment per PR that links each thread. The list and its comments are fixed words, and no finding text is copied. Each thread gets a reply linking the list and is resolved, and the PR merges through the usual gate. A restart or a repeated event adds no second comment.
- **The rolling list.** It has no trigger label, and it never starts a step even if someone adds one. Make a ticket from an item when it is worth one. Close the list when you've dealt with it, and the next leftovers start a new one. The launcher finds it by a marker at the end of its body and its own numeric user ID.
- **If it can't.** When the list can't be found, made or commented on, or a thread can't be resolved, the PR isn't merged and one hand-back says so. `/stop` or removing the trigger label stops the extra fix and the move.
- **Upgrading and rolling back (#176).** Follow-up issues already opened stay as they are, and a PR partway through the old flow finishes with its ticket. An older launcher reads a finished list record as an old follow-up ticket, so that PR still finishes. With only the "about to move" record it hands the PR back.
- "Its own" means a thread that started in one of its verdict reviews. In `byo-token` mode you, the builder and the reviewer all post as one user, so the user ID alone can't tell them apart.
- No other run may resolve a thread: `pickup`, `build` and `fix` runs are denied the `resolveReviewThread` call, and `/fix-review` is told never to.
- Any other thread, yours included, is never resolved by an agent. A new review comment from you stops the merge until you resolve it.
- A reply you add inside one of the reviewer's threads doesn't hold the merge: the launcher can still move that thread to the rolling list. To hold the merge, start a new comment of your own.
- **The review cap.** `maxPrRounds` defaults to 5. The launcher stops there, and tells each `review` and `fix` run the number with a `cap=<n>` word in the prompt, so the agents stop at the same place. A command run by hand has no such word and uses 5 (a test keeps that equal to the default).
- **Upgrading (#121).** `planApproval`, `decisions` and `tracker: linear` were read by nothing and are now refused: one left in any project file stops the launcher at start, and the error names the file and the key. Delete those lines (a person still approves every plan). Then run `scripts/update.sh`, which relinks the commands, rebuilds and restarts the launcher; until then the agents keep using 5.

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
