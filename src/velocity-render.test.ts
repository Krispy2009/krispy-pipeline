import { describe, expect, it } from "vitest";
import type { Activity, Merge } from "./activity.js";
import type { RunRecord } from "./state.js";
import { computeVelocity } from "./velocity-metrics.js";
import { renderCsv, renderReport } from "./velocity-render.js";

const NOW = new Date("2026-12-24T12:00:00Z");
const sha = (n: number): string => n.toString(16).padStart(40, "0");

const merges = (date: string, count: number, commit?: number): Merge[] =>
  Array.from({ length: count }, () => ({ at: `${date}T09:00:00Z`, ...(commit === undefined ? {} : { commitSha: sha(commit) }) }));

const mergeRun: RunRecord = { repo: "acme/widgets", issue: 1, command: "merge", outcome: "done", commentIds: [], mergeCommitSha: sha(1) };

const compute = (repos: Record<string, Activity>, runs: RunRecord[] = [], weeks = 3) =>
  computeVelocity({ repos: Object.entries(repos).map(([repo, activity]) => ({ repo, activity })), runs, now: NOW, timeZone: "UTC", weeks });

const only = (list: Merge[]): Activity => ({ merges: list, ticketsClosed: [] });

/** The text of one project's part, from its title to the next blank line. */
function part(report: string, title: string, from = 0): string {
  const start = report.indexOf(`\n${title}`, from);
  return report.slice(start + 1, report.indexOf("\n\n", start + 1));
}

describe("renderReport", () => {
  it("draws the launcher and by-hand PRs with their own shading, and marks the launcher's first week and this week", () => {
    const report = renderReport(
      compute({ "acme/widgets": only([...merges("2026-12-08", 2), ...merges("2026-12-15", 3, 1), ...merges("2026-12-22", 1)]) }, [mergeRun]),
      { chart: true },
    );
    expect(report).toContain("All projects            █ launcher  ░ by hand\n07 Dec |░░ 2\n14 Dec |███ 3  < launcher starts\n21 Dec |░ 1  so far\n");
    expect(report).toMatch(/2026-12-14\s+3\s+3\s+0\s+0\s+launcher starts\n/);
    expect(report).toMatch(/2026-12-21\s+1\s+0\s+1\s+0\s+so far\n/);
  });

  it("draws every chart on one scale", () => {
    const report = renderReport(
      compute({ "acme/widgets": only(merges("2026-12-15", 300)), "acme/gadgets": only(merges("2026-12-15", 100)) }),
      { chart: true },
    );
    const bar = (title: string): number => (/14 Dec \|(░*)/.exec(part(`\n${report}`, `${title} `))?.[1] ?? "").length;
    // 400 together is 40 cells, so each cell is 10 PRs.
    expect([bar("All projects"), bar("acme/widgets"), bar("acme/gadgets")]).toEqual([40, 30, 10]);
  });

  it("gives a week with one PR a bar when another week has hundreds", () => {
    const report = renderReport(
      compute({ "acme/widgets": only([...merges("2026-12-08", 500), ...merges("2026-12-15", 1, 1), ...merges("2026-12-15", 0)]) }, [mergeRun]),
      { chart: true },
    );
    expect(report).toContain("14 Dec |█ 1");
  });

  it("leaves the charts out when asked", () => {
    const report = renderReport(compute({ "acme/widgets": only(merges("2026-12-15", 1)) }), { chart: false });
    expect(report).not.toContain("|");
    expect(report).toContain("Week of");
    expect(report).toContain("Pace per 7 days");
  });

  it("shows a pace with its days, and none under 7 days", () => {
    const report = renderReport(
      compute({ "acme/widgets": only(merges("2026-12-10", 4)), "acme/gadgets": only(merges("2026-12-20", 4)) }),
      { chart: false },
    );
    const pace = report.slice(report.indexOf("Pace per 7 days"));
    expect(part(pace, "acme/widgets")).toContain("PRs 2.0, tickets 0.0 (14 days)");
    expect(part(pace, "acme/gadgets")).toContain("n/a (4 finished days, needs 7)");
  });

  it("shows a project with no launcher merge yet without a made-up 'since' pace", () => {
    const report = renderReport(compute({ "acme/widgets": only(merges("2026-12-01", 2)) }), { chart: true });
    expect(report).toMatch(/since the launcher\s+n\/a \(no launcher merge yet\)/);
    expect(report).not.toContain("NaN");
  });

  it("shows a project with nothing merged, with zero rows and no pace at all", () => {
    const report = renderReport(compute({ "acme/widgets": only(merges("2026-12-01", 2)), "acme/empty": only([]) }), { chart: true });
    expect(report).toContain("14 Dec | 0");
    const pace = report.slice(report.indexOf("Pace per 7 days"));
    const empty = pace.slice(pace.indexOf("\nacme/empty"));
    expect(empty.match(/n\/a \(nothing merged or closed yet\)/g)).toHaveLength(4);
    expect(empty).not.toContain("PRs");
  });
});

describe("renderCsv", () => {
  it("has a row per project per finished day, zeros included, and leaves today out", () => {
    const csv = renderCsv(
      compute(
        { "acme/widgets": { merges: [...merges("2026-12-22", 2, 1), ...merges("2026-12-24", 9)], ticketsClosed: ["2026-12-23T10:00:00Z"] }, "acme/gadgets": only([]) },
        [mergeRun],
        1,
      ),
    );
    expect(csv).toBe(
      [
        "date,repo,launcher,by_hand,tickets",
        "2026-12-21,acme/widgets,0,0,0",
        "2026-12-21,acme/gadgets,0,0,0",
        "2026-12-22,acme/widgets,2,0,0",
        "2026-12-22,acme/gadgets,0,0,0",
        "2026-12-23,acme/widgets,0,0,1",
        "2026-12-23,acme/gadgets,0,0,0",
        "",
      ].join("\n"),
    );
  });
});
