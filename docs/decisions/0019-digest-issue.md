# 0019 — One digest issue per project, which the launcher edits

**Status:** Accepted, 2026-12-23 (#175). Amends [0003](0003-trust-by-identity.md) (one launcher page copies text others wrote) and [0008](0008-pluggable-sources-and-runners.md) (four more `Tracker` methods).

## Context

`pnpm status` and `pnpm stats` work only at the machine, and a notification holds a kind, a repo, a number and a link. Since the launcher merges by itself ([0010](0010-launcher-merges.md)), nothing gives a person an overview of what went in.

## Decision

- **Opt-in per project** with `digest: true`. Without it the launcher makes no digest call.
- **One issue per project**, which the launcher creates with no labels and then edits. **Editing an issue body is a new write for the launcher.** It writes the body only, never the state, labels or title, and only of that issue. Runs still can't: `PATCH` stays on their deny list.
- **Found again by identity and marker.** The issue's author is the token's own numeric user ID and the last line of its body is `<!-- krispy:digest -->`. An issue anyone else wrote is never edited. Nothing is created when the search couldn't look at every issue.
- **Never a ticket.** `decide()` starts nothing on an issue whose body ends with the marker, whoever wrote it and whether or not the setting is on. This can only refuse work.
- **What it shows** comes from the run ledger and the claims, plus issue titles and the "What this does" paragraph of merged PRs.
- **That copied text is untrusted.** Everywhere else the launcher writes in fixed words. Here it copies words others wrote, on this page only, made harmless: no HTML, comments, images or links, no mention, reference or closing word that works, a fixed length. **It is never read back for a decision.** The one thing read from the page is its marker.
- **It never holds up a step.** Updates run apart from events and runs, one per project at a time, at most once every 5 minutes, and only when the page changed. A failure is logged and tried again the next time something happens.

## Consequences

- The page can be behind by a few minutes, and by more while GitHub fails. With the sweep off it changes only when a step ends or the launcher posts or merges.
- It knows what the launcher wrote down, as `pnpm status` does: a PR merged by hand isn't listed, and a ticket stopped with `/stop` or unlabelled can stay until its last run is 30 days old.
- In `byo-token` mode the launcher and the person share a user ID, so an issue the person writes that ends with the marker can be taken for the digest and overwritten.
- If someone removes the marker, the launcher restores it at its next edit while it is running. After a restart it can't find the issue and creates a new one.
- `GET /user` identifies a person's token. In `app` mode ([0017](0017-three-github-apps.md), proposed) the launcher bot's configured user ID has to be used instead. That work is part of item 4 in section 7 of ADR 0017 (#181).
- A launcher from before this change refuses a project config with `digest`, so remove the line before rolling back.
