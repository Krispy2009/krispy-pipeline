import type { Activity } from "./activity.js";
import type { RunRecord } from "./state.js";

/**
 * The numbers behind `pnpm velocity` (#184). Pure: no I/O, and the time and time zone are arguments.
 *
 * A time becomes a calendar date in the given zone, held as a day number (days since 1970-01-01). All later arithmetic
 * is on those numbers, so a clock change can't move a week. Weeks start on Monday.
 */

export const PACE_DAYS = 28;
const DAY_MS = 86_400_000;

export interface Counts {
  prs: number;
  launcher: number;
  byHand: number;
  tickets: number;
}

export interface WeekRow extends Counts {
  /** The day number of its Monday. */
  start: number;
  current: boolean;
  launcherStarts: boolean;
}

export interface DayRow extends Counts {
  day: number;
}

export interface PaceWindow {
  /** How many finished days it covers. 0 when it is empty. */
  days: number;
  prs: number;
  tickets: number;
}

export interface Series {
  weeks: WeekRow[];
  /** Every finished day of the shown weeks, zeros included. */
  days: DayRow[];
  /** False when nothing was ever merged or closed. */
  active: boolean;
  firstLauncherDay?: number;
  pace: { before: PaceWindow; since: PaceWindow; last: PaceWindow; previous: PaceWindow };
}

export interface ProjectSeries extends Series {
  repo: string;
}

export interface DigestFacts {
  yesterday: number;
  /** The Monday of the week yesterday is in. */
  weekStart: number;
  projects: ({ repo: string } & Counts)[];
  /** Combined PRs from `weekStart` to yesterday. */
  weekPrs: number;
  /** Combined PRs on the same weekdays one week earlier. */
  previousWeekPrs: number;
}

export interface Velocity {
  overall: Series;
  projects: ProjectSeries[];
  digest: DigestFacts;
}

export interface VelocityInput {
  repos: readonly { repo: string; activity: Activity }[];
  runs: readonly RunRecord[];
  now: Date;
  timeZone: string;
  weeks: number;
}

/** Turns an instant into its day number in `timeZone`. */
export function dayInZone(timeZone: string): (instant: Date) => number {
  const format = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric" });
  return (instant) => {
    const parts = format.formatToParts(instant);
    const part = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
    return Date.UTC(part("year"), part("month") - 1, part("day")) / DAY_MS;
  };
}

/** The Monday of the week `day` is in. Day 0 was a Thursday. */
export function monday(day: number): number {
  return day - ((((day + 3) % 7) + 7) % 7);
}

const zero = (): Counts => ({ prs: 0, launcher: 0, byHand: 0, tickets: 0 });

function add(into: Counts, more: Counts): Counts {
  into.prs += more.prs;
  into.launcher += more.launcher;
  into.byHand += more.byHand;
  into.tickets += more.tickets;
  return into;
}

/** The counts of `from` to `to`, both included. */
function sum(byDay: ReadonlyMap<number, Counts>, from: number, to: number): Counts {
  const total = zero();
  for (const [day, counts] of byDay) if (day >= from && day <= to) add(total, counts);
  return total;
}

function series(byDay: ReadonlyMap<number, Counts>, today: number, weeks: number): Series {
  const yesterday = today - 1;
  const days = [...byDay.keys()];
  const firstDay = days.length === 0 ? undefined : days.reduce((a, b) => Math.min(a, b));
  const launcherDays = days.filter((day) => (byDay.get(day)?.launcher ?? 0) > 0);
  const firstLauncherDay = launcherDays.length === 0 ? undefined : launcherDays.reduce((a, b) => Math.min(a, b));

  const thisWeek = monday(today);
  const firstWeek = thisWeek - 7 * (weeks - 1);
  const weekRows: WeekRow[] = [];
  for (let start = firstWeek; start <= thisWeek; start += 7) {
    weekRows.push({
      start,
      current: start === thisWeek,
      launcherStarts: firstLauncherDay !== undefined && monday(firstLauncherDay) === start,
      ...sum(byDay, start, start + 6),
    });
  }
  const dayRows: DayRow[] = [];
  for (let day = firstWeek; day <= yesterday; day++) dayRows.push({ day, ...(byDay.get(day) ?? zero()) });

  /** A pace window ends by yesterday and starts no earlier than the first activity. */
  const pace = (from: number, to: number): PaceWindow => {
    const start = firstDay === undefined ? undefined : Math.max(from, firstDay);
    const end = Math.min(to, yesterday);
    if (start === undefined || end < start) return { days: 0, prs: 0, tickets: 0 };
    const { prs, tickets } = sum(byDay, start, end);
    return { days: end - start + 1, prs, tickets };
  };

  return {
    weeks: weekRows,
    days: dayRows,
    active: firstDay !== undefined,
    ...(firstLauncherDay === undefined ? {} : { firstLauncherDay }),
    pace: {
      before: pace(-Infinity, firstLauncherDay === undefined ? yesterday : firstLauncherDay - 1),
      since: firstLauncherDay === undefined ? { days: 0, prs: 0, tickets: 0 } : pace(firstLauncherDay, yesterday),
      last: pace(today - PACE_DAYS, yesterday),
      previous: pace(today - 2 * PACE_DAYS, today - PACE_DAYS - 1),
    },
  };
}

export function computeVelocity(input: VelocityInput): Velocity {
  const { repos, runs, now, timeZone, weeks } = input;
  const dayOf = dayInZone(timeZone);
  const today = dayOf(now);

  // The merge commits the launcher made, per repo.
  const launcherMerges = new Set<string>();
  for (const run of runs) {
    if (run.command !== "merge" || run.outcome !== "done" || run.mergeCommitSha === undefined) continue;
    launcherMerges.add(`${run.repo.toLowerCase()}@${run.mergeCommitSha}`);
  }

  const overall = new Map<number, Counts>();
  const perRepo = repos.map(({ repo, activity }) => {
    const byDay = new Map<number, Counts>();
    const count = (at: string, counts: Counts): void => {
      const instant = new Date(at);
      if (instant.getTime() > now.getTime()) return;
      const day = dayOf(instant);
      for (const map of [byDay, overall]) map.set(day, add(map.get(day) ?? zero(), counts));
    };
    for (const merge of activity.merges) {
      const byLauncher = merge.commitSha !== undefined && launcherMerges.has(`${repo.toLowerCase()}@${merge.commitSha}`);
      count(merge.at, { prs: 1, launcher: byLauncher ? 1 : 0, byHand: byLauncher ? 0 : 1, tickets: 0 });
    }
    for (const at of activity.ticketsClosed) count(at, { prs: 0, launcher: 0, byHand: 0, tickets: 1 });
    return { repo, byDay };
  });

  const yesterday = today - 1;
  const weekStart = monday(yesterday);
  return {
    overall: series(overall, today, weeks),
    projects: perRepo.map(({ repo, byDay }) => ({ repo, ...series(byDay, today, weeks) })),
    digest: {
      yesterday,
      weekStart,
      projects: perRepo.map(({ repo, byDay }) => ({ repo, ...(byDay.get(yesterday) ?? zero()) })),
      weekPrs: sum(overall, weekStart, yesterday).prs,
      previousWeekPrs: sum(overall, weekStart - 7, yesterday - 7).prs,
    },
  };
}
