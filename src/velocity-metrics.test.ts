import { describe, expect, it } from "vitest";
import type { Activity } from "./activity.js";
import type { RunRecord } from "./state.js";
import { computeVelocity, dayInZone, monday, type VelocityInput } from "./velocity-metrics.js";

const sha = (n: number): string => n.toString(16).padStart(40, "0");
const day = (date: string): number => Date.parse(`${date}T00:00:00Z`) / 86_400_000;
/** A Thursday. */
const NOW = new Date("2026-12-24T12:00:00Z");

const mergeRun = (commit: number, over: Partial<RunRecord> = {}): RunRecord => ({
  repo: "acme/widgets",
  issue: 1,
  command: "merge",
  outcome: "done",
  commentIds: [],
  mergeCommitSha: sha(commit),
  ...over,
});

const activity = (merges: [string, number?][] = [], tickets: string[] = []): Activity => ({
  merges: merges.map(([at, commit]) => ({ at: `${at.length === 10 ? `${at}T09:00:00` : at}Z`, ...(commit === undefined ? {} : { commitSha: sha(commit) }) })),
  ticketsClosed: tickets.map((at) => `${at}T09:00:00Z`),
});

const compute = (over: Partial<VelocityInput>) =>
  computeVelocity({ repos: [], runs: [], now: NOW, timeZone: "UTC", weeks: 4, ...over });

const one = (a: Activity, over: Partial<VelocityInput> = {}) => {
  const project = compute({ repos: [{ repo: "acme/widgets", activity: a }], ...over }).projects[0];
  if (project === undefined) throw new Error("no project");
  return project;
};

const week = (series: ReturnType<typeof one>, date: string) => series.weeks.find((row) => row.start === day(date));

describe("computeVelocity", () => {
  it("counts a PR as the launcher's only for the merge commit of a done merge of that repo", () => {
    const a = activity([["2026-12-14", 1], ["2026-12-14", 2], ["2026-12-14", 3], ["2026-12-14", 4], ["2026-12-14", 5], ["2026-12-14"]]);
    const runs = [
      mergeRun(1),
      mergeRun(2, { outcome: "failed" }),
      mergeRun(3, { outcome: "cancelled" }),
      mergeRun(4, { repo: "acme/gadgets" }),
      mergeRun(5, { command: "build" }),
    ];
    const project = one(a, { runs });
    expect(week(project, "2026-12-14")).toMatchObject({ prs: 6, launcher: 1, byHand: 5 });
  });

  it("matches a repo written with capitals in the settings", () => {
    const result = compute({ repos: [{ repo: "Acme/Widgets", activity: activity([["2026-12-14", 1]]) }], runs: [mergeRun(1)] });
    expect(result.overall.weeks.reduce((total, row) => total + row.launcher, 0)).toBe(1);
  });

  it("puts a merge near midnight on Sunday in the week of the given time zone", () => {
    const a = activity([["2026-12-13T23:30:00"]]);
    expect(week(one(a, { timeZone: "UTC" }), "2026-12-07")?.prs).toBe(1);
    expect(week(one(a, { timeZone: "Europe/Athens" }), "2026-12-14")?.prs).toBe(1);
    expect(week(one(activity([["2026-12-14T02:00:00"]]), { timeZone: "America/New_York" }), "2026-12-07")?.prs).toBe(1);
  });

  it("keeps weeks right across a clock change", () => {
    // London moved its clocks on 29 March 2026: 23:30 UTC that day is already Monday there.
    const a = activity([["2026-03-29T00:30:00"], ["2026-03-29T23:30:00"]]);
    const project = one(a, { timeZone: "Europe/London", now: new Date("2026-04-02T12:00:00Z") });
    expect(project.weeks.map((row) => [row.start, row.prs])).toEqual([
      [day("2026-03-09"), 0],
      [day("2026-03-16"), 0],
      [day("2026-03-23"), 1],
      [day("2026-03-30"), 1],
    ]);
  });

  it("finds the Monday of any day", () => {
    expect(monday(day("2026-12-21"))).toBe(day("2026-12-21"));
    expect(monday(day("2026-12-27"))).toBe(day("2026-12-21"));
    expect(dayInZone("Pacific/Auckland")(new Date("2026-12-31T12:00:00Z"))).toBe(day("2027-01-01"));
  });

  it("leaves today out of every pace and of the finished days, but keeps it in the current week", () => {
    const a = activity([["2026-12-01"], ["2026-12-23"], ["2026-12-24"]], ["2026-12-24"]);
    const project = one(a);
    expect(project.pace.before).toEqual({ days: 23, prs: 2, tickets: 0 });
    expect(project.pace.last).toEqual({ days: 23, prs: 2, tickets: 0 });
    expect(project.days.at(-1)?.day).toBe(day("2026-12-23"));
    expect(week(project, "2026-12-21")).toMatchObject({ prs: 2, tickets: 1, current: true });
  });

  it("drops anything after now", () => {
    expect(one(activity([["2026-12-24T23:00:00"]])).active).toBe(false);
  });

  it("splits the pace at the first launcher merge, with its day in 'since'", () => {
    const a = activity([["2026-10-01"], ["2026-11-20"], ["2026-12-01", 1], ["2026-12-20"]]);
    const project = one(a, { runs: [mergeRun(1)] });
    expect(project.firstLauncherDay).toBe(day("2026-12-01"));
    expect(project.pace.before).toEqual({ days: 61, prs: 2, tickets: 0 });
    expect(project.pace.since).toEqual({ days: 23, prs: 2, tickets: 0 });
    expect(project.pace.last).toEqual({ days: 28, prs: 2, tickets: 0 });
    expect(project.pace.previous).toEqual({ days: 28, prs: 1, tickets: 0 });
    expect(project.weeks.filter((row) => row.launcherStarts).map((row) => row.start)).toEqual([day("2026-11-30")]);
  });

  it("gives a project with no launcher merge yet no 'since', and all of its history as 'before'", () => {
    const project = one(activity([["2026-12-01"]]));
    expect(project.firstLauncherDay).toBeUndefined();
    expect(project.pace.since).toEqual({ days: 0, prs: 0, tickets: 0 });
    expect(project.pace.before).toEqual({ days: 23, prs: 1, tickets: 0 });
    expect(project.weeks.some((row) => row.launcherStarts)).toBe(false);
  });

  it("gives a project with nothing merged or closed empty weeks and empty windows", () => {
    const project = one(activity());
    expect(project.active).toBe(false);
    expect(project.weeks).toHaveLength(4);
    for (const window of Object.values(project.pace)) expect(window).toEqual({ days: 0, prs: 0, tickets: 0 });
  });

  it("gives no 'since' pace when the first launcher merge was today", () => {
    const project = one(activity([["2026-12-01"], ["2026-12-24", 1]]), { runs: [mergeRun(1)] });
    expect(project.pace.since.days).toBe(0);
    expect(project.pace.before.days).toBe(23);
  });

  it("sums the projects and takes the earliest first launcher merge for them all", () => {
    const result = compute({
      repos: [
        { repo: "acme/widgets", activity: activity([["2026-12-15", 1]], ["2026-12-15"]) },
        { repo: "acme/gadgets", activity: activity([["2026-12-08", 2], ["2026-12-15"]]) },
      ],
      runs: [mergeRun(1), mergeRun(2, { repo: "acme/gadgets" })],
    });
    expect(result.overall.firstLauncherDay).toBe(day("2026-12-08"));
    expect(result.overall.weeks.find((row) => row.start === day("2026-12-14"))).toMatchObject({ prs: 2, launcher: 1, byHand: 1, tickets: 1 });
  });

  it("shows the number of weeks asked for without changing the pace", () => {
    const a = activity([["2026-06-01"], ["2026-12-15"]]);
    expect(one(a, { weeks: 2 }).weeks).toHaveLength(2);
    expect(one(a, { weeks: 2 }).pace).toEqual(one(a, { weeks: 40 }).pace);
  });
});
