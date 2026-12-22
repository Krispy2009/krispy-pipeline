# 0016 — The launcher runs from its own copy of the repo

**Status:** Accepted, 2026-12-22 (#129).

## Context

The service ran the compiled code in the clone its owner develops in, and `~/.claude` linked to that clone's `claude/`. A `git switch`, an uncommitted edit to a command or a build on a branch changed what unattended runs did. It happened: the service ran from a feature branch nine commits behind `main`.

## Decision

- **The service and the commands run from a separate clone**, `${XDG_DATA_HOME:-~/.local/share}/krispy-pipeline/app`, detached at a ref. Nobody edits it: an update refuses a copy with local changes.
- **It moves only when a person says so**, with `scripts/install.sh` or `scripts/update.sh`. Nothing updates it by itself when `main` moves.
- **An update waits for an idle launcher** (no claim in `active.json`) before it changes the copy, and again before it restarts. `--now` skips both.
- **A claims file it can't read stops the update.** So does a systemd it can't ask.
- **The build records its commit** in `dist/version.json`, and the launcher logs it. It never calls git for this at run time.
- `scripts/install-commands.sh --dev` links the commands to a working clone on purpose, for editing them. The launcher's runs use them until the links are moved back.

## Consequences

A merged change does nothing until it is installed. Upgrading is one command instead of a pull, a build, a relink and a restart. `install.sh` owns the unit file, so a person's own settings belong in a systemd drop-in. A step that starts in the moment between the last look at the claims and the restart is stopped cleanly and runs again. `Tracker`, `EventSource` and `Runner` are unchanged, and config, state and secrets stay where they were (0002). macOS has no unit, so it keeps running from a clone.
