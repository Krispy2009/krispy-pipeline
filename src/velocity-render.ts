import { PACE_DAYS, type PaceWindow, type Series, type Velocity } from "./velocity-metrics.js";

/** The report and the CSV of `pnpm velocity` (#184). Pure: plain text from the numbers. */

/** The widest a bar gets before every chart is shrunk. */
const MAX_CELLS = 40;
/** A pace over fewer finished days would make two good days look like a record week. */
const MIN_PACE_DAYS = 7;
const DAY_MS = 86_400_000;
export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export const isoDate = (day: number): string => new Date(day * DAY_MS).toISOString().slice(0, 10);

/** `07 Dec`. */
function shortDate(day: number): string {
  const date = new Date(day * DAY_MS);
  return `${String(date.getUTCDate()).padStart(2, "0")} ${MONTHS[date.getUTCMonth()] ?? ""}`;
}

interface Section extends Series {
  title: string;
}

const sections = (velocity: Velocity): Section[] => [
  { title: "All projects", ...velocity.overall },
  ...velocity.projects.map((project) => ({ title: project.repo, ...project })),
];

/** Cells for a count: one per PR, or shrunk when the biggest week is past the limit. Any count at all gets a cell. */
function cells(count: number, biggest: number): number {
  if (count === 0) return 0;
  return biggest <= MAX_CELLS ? count : Math.max(1, Math.round((count * MAX_CELLS) / biggest));
}

function charts(all: readonly Section[]): string[] {
  // One scale for every chart, so projects can be compared by eye.
  const biggest = Math.max(0, ...all.flatMap((section) => section.weeks.map((week) => week.prs)));
  return all.flatMap((section) => [
    `${section.title.padEnd(24)}█ launcher  ░ by hand`,
    ...section.weeks.map((week) => {
      const bar = "█".repeat(cells(week.launcher, biggest)) + "░".repeat(cells(week.byHand, biggest));
      const marks = `${week.launcherStarts ? "  < launcher starts" : ""}${week.current ? "  so far" : ""}`;
      return `${shortDate(week.start)} |${bar} ${week.prs}${marks}`;
    }),
    "",
  ]);
}

function tables(all: readonly Section[]): string[] {
  const row = (first: string, values: readonly (string | number)[]): string =>
    `${first.padEnd(12)}${values.map((value) => String(value).padStart(10)).join("")}`;
  return all.flatMap((section) => [
    section.title,
    row("Week of", ["PRs", "launcher", "by hand", "tickets"]),
    ...section.weeks.map((week) => {
      const marks = [week.launcherStarts ? "launcher starts" : "", week.current ? "so far" : ""].filter((mark) => mark !== "").join(", ");
      return `${row(isoDate(week.start), [week.prs, week.launcher, week.byHand, week.tickets])}${marks === "" ? "" : `  ${marks}`}`;
    }),
    "",
  ]);
}

function paceText(window: PaceWindow, whyEmpty: string): string {
  if (window.days === 0) return `n/a (${whyEmpty})`;
  if (window.days < MIN_PACE_DAYS) return `n/a (${window.days} finished day${window.days === 1 ? "" : "s"}, needs ${MIN_PACE_DAYS})`;
  const perWeek = (count: number): string => ((count * 7) / window.days).toFixed(1);
  return `PRs ${perWeek(window.prs)}, tickets ${perWeek(window.tickets)} (${window.days} days)`;
}

function pace(all: readonly Section[]): string[] {
  const lines = ["Pace per 7 days, today left out"];
  for (const section of all) {
    const nothing = "nothing merged or closed yet";
    const why = (reason: string): string => (section.active ? reason : nothing);
    const launched = section.firstLauncherDay !== undefined;
    const line = (label: string, window: PaceWindow, reason: string): string =>
      `  ${label.padEnd(24)}${paceText(window, why(reason))}`;
    lines.push(
      "",
      section.title,
      line("before the launcher", section.pace.before, launched ? "no days before its first merge" : "no finished days"),
      line("since the launcher", section.pace.since, launched ? "no finished days" : "no launcher merge yet"),
      line(`last ${PACE_DAYS} days`, section.pace.last, "no finished days"),
      line(`the ${PACE_DAYS} days before`, section.pace.previous, "no days that far back"),
    );
  }
  return lines;
}

/** Charts, weekly tables, then pace. */
export function renderReport(velocity: Velocity, options: { chart: boolean }): string {
  const all = sections(velocity);
  const lines = [...(options.chart ? charts(all) : []), ...tables(all), ...pace(all)];
  return `${lines.join("\n")}\n`;
}

/** One row per project per finished day of the shown weeks. Repo names are limited by the config to CSV-safe text. */
export function renderCsv(velocity: Velocity): string {
  const rows = velocity.projects
    .flatMap((project) => project.days.map((day) => ({ repo: project.repo, ...day })))
    // Stable, so projects stay in their order within a day.
    .sort((a, b) => a.day - b.day)
    .map((row) => `${isoDate(row.day)},${row.repo},${row.launcher},${row.byHand},${row.tickets}`);
  return `${["date,repo,launcher,by_hand,tickets", ...rows].join("\n")}\n`;
}
