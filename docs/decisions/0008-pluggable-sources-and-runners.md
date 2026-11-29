# 0008 — Pluggable event sources and runners

**Status:** Accepted, 2026-11-21. Supersedes [0001](0001-polling-first.md). Amends [0002](0002-public-engine-private-config.md), [0003](0003-trust-by-identity.md) and [0007](0007-supervised-merge.md). Amended 2026-11-29: delivery is at-least-once with a bounded retry (see the delivery bullet under Decision).

## Context

0001 made the launcher a workstation process that polls GitHub. That was an MVP choice, the quickest way to prove the loop helps: no public endpoint, and no secret outside the keyring. It wasn't meant as a principle.

The engine is open source, and its users will want different trade-offs. Some want everything on their own machine. Others want no machine at all, and some work in orgs where pointing a webhook at a server is a hard conversation. These are two separate choices. A webhook only says that something happened; something else still has to run Claude Code with a checkout and a token. A small edge worker can receive the webhook, but it can't do the run.

## Decision

The launcher has two plug points. `decide()` sits between them and doesn't know which implementation is plugged into either.

| Plug point | Interface | Question it answers | First implementation | Later implementations |
|---|---|---|---|---|
| Source | `EventSource` | How do events arrive? | `PollingSource` | `WebhookSource`, `ActionsSource` |
| Runner | `Runner` | Where does Claude Code run? | `LocalRunner` | `ActionsRunner`, `ContainerRunner` |

- **`EventSource`**: `start(onEvent)` and `stop()`. Every source emits the same normalised, zod-validated events, each with the repo, an event ID and numeric user IDs rather than logins. The first event types are `labelled`, `comment` (new or edited), `issue-edited` (the body is the contract, [0004](0004-ticket-is-the-contract.md)), `pr-head-changed` and `checks-completed`. Adding a type is an additive change to the union.
- **Delivery is at-least-once, with a bounded retry.** A source awaits `onEvent` and delivers one event at a time. If the handler rejects, the source delivers that event again on a later poll, up to a cap (`PollingSource` defaults to 5 attempts). At the cap the source skips the event for good and reports it as a `DeliveryAbandonedError`, so that one bad event can't hold up every later event on its repo. The attempt count lives in memory, so a restart gives events still under the cap a fresh start. An abandoned event is a lost doorbell: nothing rings again until something else happens on that ticket. The main loop must log it loudly or trigger a reconcile, and a handler should catch errors that retrying won't fix. Every source follows this, and the `EventSource` doc comment says so.
- **Event IDs name the GitHub object, not the transport**: `comment:<commentId>:<updatedAt>`, `head:<prNumber>:<sha>`, `labelled:<issueNumber>:<label>:<labelledAt>`, `issue-edited:<issueNumber>:<bodyHash>` (the first 12 hex characters of the SHA-256 of the body, so other activity on the issue doesn't make an event) and `checks-completed:<sha>:<checkSuiteId>:<updatedAt>`. IDs are unique within a repo, so dedupe keys on the repo plus the ID. Any two sources should derive the same ID for the same change from fields GitHub gives all of them. Dedupe only saves duplicate work: where a source can't see a field (a webhook `labeled` payload has no labelled-at time), it uses the closest one, and polling reconciles anything a push source missed, except events a source abandoned after the retry cap (see the delivery bullet above).
- **`Runner`**: `run(request, signal)` resolves when the run ends. The request holds the project, ticket, command, the branch to work on (a fresh one for `/pickup` and `/build`, the PR's head branch for `/fix-review`) and an optional session ID to resume. The result is `{ outcome, marker, sessionId, commentIds, durationMs }`, where `outcome` is one of `done`, `question`, `failed`, `timeout` or `cancelled`. Aborting the signal stops the run with `cancelled`; hitting `runMinutes` stops it with `timeout`. A remote runner waits for its job inside `run()`; if that proves wrong, changing the shape is a new ADR.
- **Config picks a list of sources and one runner**, defaulting to `sources: [polling]` and `runner: local`. Events from all sources go through one dedupe step before `decide()`.
- **`decide()` stays pure.** The main loop treats each event as a trigger: it reads the ticket's current state through the `Tracker`, loads the ledger, and passes both to `decide(event, state, history, config)`. The core (`decide()`, markers, ledger, queue) imports only the interfaces. Code specific to GitHub or a host lives behind them, like the `Tracker`.
- Polling keeps 0001's rules: conditional requests (ETag), a 30–60 s interval, and state re-read from GitHub after downtime.

Every implementation keeps these rules:

1. **An event is a doorbell, not the truth.** Nothing acts on an event's payload alone. The main loop re-reads state through the `Tracker` before `decide()` runs, so a forged, duplicated or late event can't cause a step on its own. Commands and verdicts still count only by numeric ID ([0003](0003-trust-by-identity.md)), and a command counts once per comment ID: the ledger records the comment a command was acted on, so editing an old `/approve` or `/retry` (which gives it a new event ID) can't replay it.
2. **Inbound means verified.** A source that accepts connections checks the webhook signature and drops anything unsigned. Redeliveries are caught by the object-based event ID. Polling may run beside any other source as a reconciler, to catch what arrived while it was down.
3. **Each runner names where its secrets come from and which identity it posts as.** `LocalRunner` reads its token from the OS keyring, unchanged from [0002](0002-public-engine-private-config.md), and posts as that token's owner (BYO-token mode, [0003](0003-trust-by-identity.md)). A runner that keeps secrets anywhere else, such as Actions secrets or a host's secret store, needs its own ADR before it ships. [0006](0006-ci-without-secrets.md) already requires that for any workflow with a secret. The identity matters because verdict trust depends on who posted ([0003](0003-trust-by-identity.md), and the ledger check in BYO-token mode).
4. **Same limits wherever it runs.** Whatever runs Claude can't merge, mark a PR ready, close an issue or push to the default branch ([0003](0003-trust-by-identity.md), [0007](0007-supervised-merge.md)). Approvals still come only from the human, in their own words, from their numeric ID. These limits are enforced by the token's permissions once the runner has a scoped token (a GitHub App or a fine-grained token without merge rights). Until then, in BYO-token mode (the term 0003 uses), the runner holds the human's own token: the limits rest on the prompts, the tool allowlist and the launcher never asking for those steps, and that gap is known. The launcher's `ready` step means "request the human's review": no implementation marks a PR ready or merges.

## Consequences

- The first milestone doesn't change: polling plus a local runner (#11, #12, #13, #14). The interfaces land with those issues, so later implementations don't need a rewrite of the core.
- The run ledger and the polling cursor are files in the local state dir. A source or runner off that machine needs them behind a store interface. That work belongs to the first non-local implementation, not to the MVP.
- Natural pairings: `ActionsSource` and `ActionsRunner` fit together, because a workflow triggered by the event can decide and run inside the same job. A `WebhookSource` can also feed a local runner through a relay (the Worker idea from 0001), for lower latency without a public endpoint on the workstation.
- Every new implementation is an issue. If it adds a secret, a public endpoint or a new posting identity, it's also an ADR.
