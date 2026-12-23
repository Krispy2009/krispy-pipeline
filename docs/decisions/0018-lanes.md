# 0018 — Plans and reviews run beside builds, with one write step per project

**Status:** Accepted, 2026-12-23 (#174). Amends [0008](0008-pluggable-sources-and-runners.md) (the queue has lanes, and a usage-limit pause covers them all) and [0012](0012-phone-app-previews.md) (a preview no longer shares one slot with every run).

## Context

The launcher ran one job at a time across all projects, so every plan, review and fix waited for whatever build was going. Replaying 364 real runs with their original arrival times gave these total queue waits, which show the size of the gain and are not a forecast:

| Design | Wait |
|---|---|
| One slot | 1,408 min |
| One read lane, one write lane | 427 min |
| Two read slots, one write slot per project | 173 min |

## Decision

- **Two kinds of lane.** `pickup` and `review` are *read* steps: they share `readSlots` slots across all projects (launcher setting, 1 to 8, default 2) and run no `setup`. `build`, `fix`, `sync` and `preview` are *write* steps: one at a time per project. So `SLOT` stays `1`, and the containers `setup` starts are safe within a project. Two projects must not share a port, a database or containers, and nothing checks that they don't.
- **One step per ticket**, whatever the lane. A preview counts as a step.
- **One line of waiting jobs.** A job starts as soon as its lane has room, in the order it was added. A job held by anything but the usage-limit pause keeps the later jobs of its ticket behind it.
- **A preview that can publish to a phone runs alone.** A project with a `phone` block in its preview gets no preview while any project runs a write step, and no write step of any project starts while it runs. That keeps the rule of [0012](0012-phone-app-previews.md) that PR code doesn't run beside the publish that uses the Expo token. Whether a preview will publish is only known partway through, so the block is enough. Once busy write lanes are all that hold it back, no later write step starts, so it can't be starved. Read steps carry on: they run no `setup`, and their instructions run no project code. That rests on the instructions, since `allowedTools` is per project and not per step. A preview with screenshots only uses its project's write lane.
- **A lock per clone** around the launcher's own git operations that change it (fetch, adding, removing and pruning worktrees, branches, config). It is never held while `setup` or Claude runs. A step stopped while it waits for the lock ends `cancelled` with nothing made. It reaches only the launcher's process: an agent's own git in the same clone can still hold a ref or config lock, so the launcher tries a command that found one locked again a few times.
- **One usage-limit pause for every lane.** A run that hits the limit while a pause is on joins it: the same end time and no further doubling. A run that was already going and finishes well during a pause doesn't start the wait over. A run that hits it after a wait ended and before the queue resumed starts a new pause.

## Consequences

- Restart and stop already worked claim by claim, so each of several running claims is recovered, or kept, as one was.
- A phone preview holds up every project's write steps for up to `preview.minutes`, plus the wait for the running ones to end. That is no worse than one slot.
- A hung `git fetch` holds its clone's lock, so that project's other steps wait.
- Stopping can take longer: runs in one clone clean up one after another, within the same limit on shutdown.
- `pnpm check-project` is a separate process, so the lock doesn't reach it. Run it while the launcher is idle.
- More runs at once reach Claude's usage limit sooner.
- Two PRs of one project can be merged closer together. The "Base branch was modified" refusal is already retried ([0010](0010-launcher-merges.md)).
- A launcher from before this change refuses a `launcher.yaml` with `readSlots`. The ledger and `active.json` are unchanged.
- The `Tracker`, `EventSource`, `Runner` and `Previewer` interfaces are unchanged.
