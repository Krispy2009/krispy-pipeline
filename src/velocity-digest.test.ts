import { describe, expect, it } from "vitest";
import type { Activity, Merge } from "./activity.js";
import type { RunRecord } from "./state.js";
import { renderDigest } from "./velocity-digest.js";
import { computeVelocity } from "./velocity-metrics.js";

const sha = (n: number): string => n.toString(16).padStart(40, "0");
const at = (date: string): string => (date.length === 10 ? `${date}T09:00:00Z` : `${date}Z`);
const merges = (date: string, count: number, commit?: number): Merge[] =>
  Array.from({ length: count }, () => ({ at: at(date), ...(commit === undefined ? {} : { commitSha: sha(commit) }) }));
const tickets = (date: string, count: number): string[] => Array.from({ length: count }, () => at(date));
const run = (repo: string, commit: number): RunRecord => ({
  repo,
  issue: 1,
  command: "merge",
  outcome: "done",
  commentIds: [],
  mergeCommitSha: sha(commit),
});

function digest(repos: Record<string, Activity>, now: string, runs: RunRecord[] = [], timeZone = "UTC"): string {
  const velocity = computeVelocity({
    repos: Object.entries(repos).map(([repo, activity]) => ({ repo, activity })),
    runs,
    now: new Date(now),
    timeZone,
    weeks: 1,
  });
  return renderDigest(velocity.digest);
}

const of = (list: Merge[], closed: string[] = []): Activity => ({ merges: list, ticketsClosed: closed });

describe("renderDigest", () => {
  it("prints the ticket's example exactly", () => {
    const text = digest(
      {
        "acme/widgets": of(
          [
            ...merges("2026-12-23", 11, 1),
            ...merges("2026-12-23", 2),
            ...merges("2026-12-21", 19),
            ...merges("2026-12-15", 28),
            // After the same weekdays of last week, and today: neither is counted.
            ...merges("2026-12-17", 5),
            ...merges("2026-12-24", 7),
          ],
          tickets("2026-12-23", 9),
        ),
        "acme/gadgets": of(merges("2026-12-23", 8, 2), tickets("2026-12-23", 2)),
      },
      "2026-12-24T07:00:00Z",
      [run("acme/widgets", 1), run("acme/gadgets", 2)],
    );
    expect(text).toBe(
      [
        "📈 Wed 23 Dec: 21 PRs merged",
        "widgets: 13 PRs, 11 by the launcher, 9 tickets done",
        "gadgets: 8 PRs, 8 by the launcher, 2 tickets done",
        "",
        "This week, Mon to Wed: 40 PRs",
        "Same days the week before: 28",
        "",
      ].join("\n"),
    );
  });

  it("on a Monday covers Sunday and the full week before", () => {
    const text = digest(
      { "acme/widgets": of([...merges("2026-12-20", 2), ...merges("2026-12-14", 3), ...merges("2026-12-13", 4), ...merges("2026-12-21", 9)]) },
      "2026-12-21T07:00:00Z",
    );
    expect(text).toContain("📈 Sun 20 Dec: 2 PRs merged");
    expect(text).toContain("This week, Mon to Sun: 5 PRs\nSame days the week before: 4\n");
  });

  it("on a Tuesday speaks of one day", () => {
    const text = digest({ "acme/widgets": of([...merges("2026-12-21", 2), ...merges("2026-12-14", 1)]) }, "2026-12-22T07:00:00Z");
    expect(text).toContain("This week, Mon: 2 PRs\nSame day the week before: 1\n");
  });

  it("lists every project on a day with no merges", () => {
    expect(digest({ "acme/widgets": of([]), "acme/gadgets": of([]) }, "2026-12-24T07:00:00Z")).toBe(
      [
        "📈 Wed 23 Dec: 0 PRs merged",
        "widgets: 0 PRs, 0 by the launcher, 0 tickets done",
        "gadgets: 0 PRs, 0 by the launcher, 0 tickets done",
        "",
        "This week, Mon to Wed: 0 PRs",
        "Same days the week before: 0",
        "",
      ].join("\n"),
    );
  });

  it("uses the singular for one PR, one ticket and one day", () => {
    const text = digest({ "acme/widgets": of(merges("2026-12-21", 1), tickets("2026-12-21", 1)) }, "2026-12-22T07:00:00Z");
    expect(text).toContain("📈 Mon 21 Dec: 1 PR merged");
    expect(text).toContain("widgets: 1 PR, 0 by the launcher, 1 ticket done");
    expect(text).toContain("This week, Mon: 1 PR\n");
  });

  it("is right when the week crosses a new year", () => {
    const text = digest(
      { "acme/widgets": of([...merges("2026-12-28", 3), ...merges("2027-01-01", 2), ...merges("2026-12-25", 4)]) },
      "2027-01-02T07:00:00Z",
    );
    expect(text).toContain("📈 Fri 1 Jan: 2 PRs merged");
    expect(text).toContain("This week, Mon to Fri: 5 PRs\nSame days the week before: 4\n");
  });

  it("picks yesterday by the given time zone, just after midnight", () => {
    const repos = { "acme/widgets": of(merges("2026-12-23T21:30:00", 1)) };
    // 22:05 UTC is 00:05 on the 24th in Athens, so yesterday is the 23rd there and still the 22nd in UTC.
    expect(digest(repos, "2026-12-23T22:05:00Z", [], "Europe/Athens")).toContain("📈 Wed 23 Dec: 1 PR merged");
    expect(digest(repos, "2026-12-23T22:05:00Z", [], "UTC")).toContain("📈 Tue 22 Dec: 0 PRs merged");
  });

  it("picks yesterday across a clock change", () => {
    const repos = { "acme/widgets": of(merges("2026-03-28T23:30:00", 1)) };
    // London moved its clocks on 29 March 2026. 23:30 UTC on the 28th is still the 28th there.
    expect(digest(repos, "2026-03-29T23:30:00Z", [], "Europe/London")).toContain("📈 Sun 29 Mar: 0 PRs merged");
    expect(digest(repos, "2026-03-29T12:00:00Z", [], "Europe/London")).toContain("📈 Sat 28 Mar: 1 PR merged");
  });

  it("shows the owner only for projects that share a name", () => {
    const text = digest({ "acme/widgets": of([]), "beta/Widgets": of([]), "acme/gadgets": of([]) }, "2026-12-24T07:00:00Z");
    expect(text).toContain("\nacme/widgets: 0 PRs");
    expect(text).toContain("\nbeta/Widgets: 0 PRs");
    expect(text).toContain("\ngadgets: 0 PRs");
  });
});
