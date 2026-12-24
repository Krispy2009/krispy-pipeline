# 0017 — Three GitHub Apps: a builder, a reviewer and the launcher

**Status:** Proposed, 2026-12-22 (#125). Nothing here is built. Once accepted it would amend [0003](0003-trust-by-identity.md) (a third bot identity; plans and threads are also told by author), [0008](0008-pluggable-sources-and-runners.md) rules 3 and 4 (three keys in the keyring, a short-lived token in a run's environment, and a merge limit GitHub enforces), [0010](0010-launcher-merges.md) (a second ruleset, with a bypass list) and [0012](0012-phone-app-previews.md) (the launcher bot writes the screenshots). `byo-token` mode stays, unchanged, for repos where Apps can't be installed.

## Context

Every part of the pipeline acts as the human today (`byo-token`). Three things follow:

- GitHub sends no notification for a person's own comments, so a plan, a question or a hand-back arrives silently. The `Notifier` (#115) works around it.
- The builder, the reviewer and the person share one user ID. Who posted a verdict, a plan or a review thread is known only from the launcher's ledger (0003, amendment of 2026-11-29).
- Every run holds a login that can do whatever the person can. "An agent can't merge" rests on the tool allowlist and the deny list, which match the text of a command and are best effort (0008 rule 4, 0010).

`auth: app` has been in the config since the start, and `decide()` already checks the reviewer bot's ID on a verdict, but nothing creates an App token and `LocalRunner` needs `byo-token`.

Facts from GitHub's documentation that shape the answer (read 2026-12-22):

- An App proves who it is with a JWT signed with its private key, `RS256`, valid for at most 10 minutes, with `iat` set 60 seconds back. ([Generating a JWT](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app))
- With that JWT, `POST /app/installations/{installation_id}/access_tokens` returns an installation token that expires after one hour. The request can narrow it to named repositories and to a subset of the App's permissions, never more. ([REST: Apps](https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app))
- Pushing over git needs the *Contents* permission, and changing a file under `.github/workflows` needs the separate *Workflows* permission. ([Choosing permissions](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app))
- A ruleset has a rule, *Restrict updates*: "only users with bypass permissions can push to branches or tags whose name matches the pattern". A GitHub App can be on a ruleset's bypass list, either "Always allow" or "For pull requests only". ([Available rules](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets), [Creating rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository))
- A private key doesn't expire, an App can have up to 25, and GitHub's advice is a key vault and never the code. ([Managing private keys](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps))

0010 said no token can push a branch without being able to merge, because both need *Contents: write*. That is still true of the permission. What changes is that with separate identities a ruleset can tell them apart.

## Decision

### 1. Three Apps, three identities

| App | Used by | Posts |
|---|---|---|
| **Builder** | `pickup`, `build`, `fix` and `sync` runs | plans, questions, commits, PRs, replies to review threads |
| **Reviewer** | `review` runs | reviews and their verdicts; resolves its own threads |
| **Launcher** | the launcher process itself, never a run | hand-backs, replies, reminders, the list of left-over findings and its comments, the preview comment and its screenshots, "ready for review", the merge |

The person keeps their own login for what only a person does: the trigger label, `/approve` or 👍, `/changes`, `/answer`, `/retry`, `/stop`. In `app` mode the launcher never uses the person's `gh` login for that project, including for reading.

A third App, and not the builder's identity for the merge, because only then can GitHub refuse a merge by a run (section 5).

The Apps belong to the person who runs the pipeline and are installed on each project repo. They are private Apps with no webhook URL and no user authorization.

### 2. Keys and tokens

- **Each App's private key lives in the OS keyring**, service `krispy-pipeline`, accounts `github-app:builder`, `github-app:reviewer` and `github-app:launcher`. Never in config, a file the launcher reads, an argument or the environment. The value is the PEM file base64-encoded onto one line, because a keyring tool may not return a multi-line secret unchanged.
- **The App's client ID is not a secret** and goes in `launcher.yaml` (private, outside the repo), one per App. The installation ID isn't configured: the launcher asks GitHub for the repo's installation with the JWT.
- **Only the launcher process reads a key.** It signs the JWT itself with Node's `crypto` (no new dependency), asks for an installation token, and drops the key from memory when the request returns. A key or a JWT never reaches a run, a log line or a comment.
- **One token per run**, asked for when the run starts, narrowed to **that project's one repository** and to the permissions in section 3 for that step's role. It is never reused by another run.
- **The run gets the token in its environment** (`GH_TOKEN`), added after `scrubbedEnv` has removed whatever the launcher held. This is the one new thing 0008 rule 3 has to allow: a short-lived, single-repo token, derived from a keyring secret, in the environment of the one process tree it was made for. `gh` and git's credential helper both read it from there. Git's author and committer are set to the bot.
- **The token lives one hour, so a step's time limit must be under 50 minutes in `app` mode.** The launcher refuses at start a project whose limits are longer. No refresh inside a run. (Up to 2026-12-20 the longest recorded run was 20 minutes.)
- **The launcher's own token** is kept in memory and replaced five minutes before it expires. It is never written to disk.
- **A key that can't be read, or a token GitHub refuses**, is the existing `no-token` failure: the step doesn't start, and the hand-back says to unlock the keyring or check that the App is installed.
- **Rotation.** Add a second key on GitHub, replace the keyring entry, delete the old key. No restart: the key is read each time a token is asked for.

### 3. Permissions

Repository permissions only. No organization or account permissions, no webhook events.

| Permission | Builder | Reviewer | Launcher | Needed for |
|---|---|---|---|---|
| Metadata | read | read | read | required by GitHub |
| Contents | **write** | read | **write** | builder: push the ticket's branch. Launcher: the merge, and the `krispy-previews` branch (0012) |
| Pull requests | write | write | write | builder: open the PR, reply to threads. Reviewer: post a review, resolve its threads. Launcher: mark ready, reply to and resolve threads moved to the findings list |
| Issues | write | read | write | builder: the plan and questions. Launcher: hand-backs, replies, the findings list |
| Checks | read | read | read | the state of a head |
| Commit statuses | read | read | read | the same |
| Actions | read | read | none | the log of a failed check (0013), and the reviewer's failing-check findings (0015) |
| Workflows | **none** | none | none | see below |
| Administration | **none** | none | none | no App can change repo settings or a ruleset |

What the builder must not have:

- **Administration.** In `byo-token` mode a run holds an admin token and could change the ruleset. In `app` mode no token on the machine can, except the person's own login.
- **Workflows.** A run can't change a file under `.github/workflows`; GitHub refuses the push. A ticket that needs one is handed to a person. A project may grant it knowingly, and the README will say what that gives a run.
- **Anything outside the one repo.** The token names the repository.

*Issues: write* still lets the builder close an issue, edit a comment or add a reaction. Those stay on the deny list, and section 4 says why none of them can approve or command anything.

### 4. Trust (0003)

- **Commands are unchanged**: only from `commandUserIds`, once per comment ID. Config gains `builderBotUserId` and `launcherBotUserId` beside `reviewerBotUserId`, and refuses at start a project that lists any of the three in `commandUserIds`. So a bot's comment or 👍 is never a command, whatever it says, and **a run can no longer approve its own plan**: the builder's 👍 carries the builder's ID. The reaction deny rules stay as a second layer.
- **A verdict counts** when its author is the reviewer bot's user ID, it names the current head, and the ledger shows a launcher `review` run posted it. Both checks, as 0003 already says for `app` mode.
- **A plan is the latest plan** when its author is the builder bot's user ID and the ledger shows a `pickup` run posted it. A person can no longer post a plan by hand in `app` mode.
- **A review thread is the reviewer's own** when its first comment's author is the reviewer bot. A person's thread is a person's, visibly.
- **What stays in the ledger**, because an ID can't say it: which run posted a comment, which head a run pushed, a command acted on once, rounds used, hand-backs told once, the approval a build ran on. The ledger rule stays as written in both modes; the author check is added to it and replaces nothing.
- A bot user ID is the `user.id` on what the bot posts, not the App's ID or client ID.

### 5. The default-branch rulesets

Two rulesets on the default branch, because a bypass applies to a whole ruleset:

| | Ruleset A: how a change gets in | Ruleset B: who may land it |
|---|---|---|
| Rules | Require a pull request; require the status checks; block force pushes; restrict deletions | Restrict updates |
| Bypass list | **empty** | the launcher App, "For pull requests only"; and the repo's admin role if the person wants to merge by hand |

The effect: only the launcher bot (and, if listed, the person) can move the default branch, only by merging a PR, and that PR still needs green checks because ruleset A has no bypass. A builder or reviewer token that calls the merge endpoint is refused by GitHub. That is the limit 0003 first asked a token to enforce.

- **Required approving reviews stays 0** until the trial (ticket 1 below) shows whether GitHub counts an App's approval. The PR's author is now the builder bot, so a reviewer approval is no longer a self-approval, and if it counts, ruleset A can require one. The launcher's merge gate checks the verdict either way.
- The `krispy-previews` branch and the `krispy/*` ticket branches are matched by neither ruleset.
- The launcher's merge gate (0010) is unchanged. The ruleset is a second lock, not a replacement.

### 6. Moving a project from `byo-token` to `app`

- **Per project**, by changing `auth` in its config and restarting. `byo-token` remains supported.
- **Finish what is in flight first.** A plan posted under the person's ID isn't the builder bot's, so it wouldn't count after the switch. The launcher refuses to start a project in `app` mode while the ledger shows a ticket of it with a plan or an open PR and no merge or stop. `pnpm status` lists them.
- **Order:** create the three Apps and install them on the repo; put the keys in the keyring and the client IDs in `launcher.yaml`; add the three bot user IDs to the project; add ruleset B; let open tickets finish; switch `auth`; restart.
- **Going back** is the same in reverse: finish what is open, set `byo-token`, and remove the launcher App from ruleset B's bypass list or delete ruleset B, or nothing can merge.
- The default of `auth` becomes `byo-token`, since that is what works without any setup. Today it defaults to `app`, which no runner accepts.

### 7. The tickets that follow, in order

1. **Try it on a throwaway repo (a person, with notes).** Create the three Apps and both rulesets and settle what the documentation didn't: the list under "Not checked" below.
2. **An App token provider.** Reads a key from the keyring, signs the JWT, gets an installation token for one repo and a permission set, keeps the launcher's own until five minutes before it expires. Behind `TokenProvider`; tests use a fake GitHub.
3. **Config.** The `apps` block in `launcher.yaml`, the two new bot IDs, the start-up checks in sections 2, 4 and 6, and the `byo-token` default.
4. **The launcher acts as the launcher bot** for a project in `app` mode: polling, the tracker's writes, the merge, the preview. The tracker's lookups of the launcher's own issues and comments (`findDigest`, `findFindingsList`, `findMovedComment` and `findOpenedIssue`) compare the author with the configured `launcherBotUserId` instead of asking `GET /user`, which identifies a person's token (#181).
5. **`LocalRunner` accepts `app` mode.** A token per run for the step's role, in the run's environment, with the bot as git author.
6. **`decide()` uses the author** for plans and for "the reviewer's own thread", in `app` mode only.
7. **Setup guide and checks.** README sections for the Apps, the keyring entries, both rulesets and the move; `pnpm check-project` (#117) checks each.

## Consequences

- GitHub notifies the person about plans, questions, reviews and hand-backs in the usual way, because someone else posted them. The `Notifier` stays for people who want both.
- A review shows on GitHub as the reviewer's, and a merge as the launcher's.
- **Not a sandbox, and this must be said plainly.** A local run is still a process of the launcher's OS user. The token it is given can't merge, change settings or reach another repo, but the same user's keyring also holds the App keys and, if the person is logged in with `gh` on that machine, their own token. The deny list still stands between a run and those. GitHub enforcing the limits against a run that goes looking needs the run to be another OS user or a container, which is a runner of its own and its own ADR.
- Three Apps to create once, and one install plus one more ruleset per repo.
- Each run costs one extra request for its token. Each App installation has its own rate limit, so reading no longer shares the person's.
- A project that can't install Apps (someone else's organization that won't approve them) stays on `byo-token` with everything that mode implies.
- A step can't run longer than 50 minutes in `app` mode.

## Not checked

These came from memory or from a summary of a page too long to read whole, and ticket 1 has to confirm each before this is accepted:

- Merging through the API needs *Contents: write* (0010 says so too; the endpoint's page doesn't state it).
- Which permission the GraphQL calls need: marking a draft ready, resolving a review thread.
- *Restrict updates* refuses a PR merge by an actor that isn't on the bypass list, and a "For pull requests only" bypass on ruleset B leaves ruleset A's required checks in force.
- Whether an App's approving review counts toward required approvals.
- A push or a PR from an installation token starts the repo's Actions workflows.
- The bot's login and email form, and that its user ID differs from the App's ID.
- The macOS keyring returns a one-line base64 secret unchanged.
- An issue comment on a PR can be posted with *Pull requests: write* alone (the reviewer has *Issues: read*).
