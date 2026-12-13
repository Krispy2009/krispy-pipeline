# 0004 — The issue body is the contract

**Status:** Accepted, 2026-11-18. Amended 2026-12-13 (#67): tickets, plans, PRs and reviews open with a section for people; see the amendment below.

## Decision

Every ticket has `## Current thinking`, `## Acceptance` (checkable items) and `## Blockers`. If a decision only exists in chat, it doesn't exist. The builder refuses to plan when the acceptance list is missing or a blocker is open, and the reviewer grades every acceptance item with evidence.

## Consequences

Writing tickets takes more effort up front. In exchange, every reviewer grades against the same thing, and missing context shows up before it turns into code.

## Amendment, 2026-12-13: a section for people comes first

The contract is written for agents, and it was hard for a person to see from it what is being built. Since the launcher merges approved PRs itself ([0010](0010-launcher-merges.md)), these pages are the main way a person knows what went in.

- Every ticket, plan, PR description and review opens with `👀 Read this first`: plain words, a layout that reads well on a phone, and a diagram when it helps.
- **It isn't part of the contract.** `## Acceptance` still is. If the two disagree, the detail below wins. Nothing may be required only in the section for people.
- It is added to the detail and replaces none of it.
- A ticket without it can still be planned: the ticket check doesn't look for it.
- The reviewer writes its own from the code and says where the PR's version is wrong, so a person gets a second account instead of a copy.
