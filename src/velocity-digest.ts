import type { DigestFacts } from "./velocity-metrics.js";
import { MONTHS } from "./velocity-render.js";

/**
 * The short text of `pnpm velocity --digest` (#184), for a phone notification. The first line is a title, so a sender can
 * split it off. Pure. Not the digest issue of `digest.ts` (ADR 0019).
 */

const DAY_MS = 86_400_000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The repo's name without its owner, unless two listed repos share that name. */
function shortNames(repos: readonly string[]): (repo: string) => string {
  const short = (repo: string): string => repo.slice(repo.indexOf("/") + 1);
  return (repo) => {
    const shared = repos.filter((other) => short(other).toLowerCase() === short(repo).toLowerCase()).length > 1;
    return shared ? repo : short(repo);
  };
}

export function renderDigest(facts: DigestFacts): string {
  const date = new Date(facts.yesterday * DAY_MS);
  const weekday = WEEKDAYS[date.getUTCDay()] ?? "";
  const name = shortNames(facts.projects.map((project) => project.repo));
  const total = facts.projects.reduce((sum, project) => sum + project.prs, 0);
  const oneDay = facts.yesterday === facts.weekStart;
  const lines = [
    `📈 ${weekday} ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()] ?? ""}: ${plural(total, "PR")} merged`,
    ...facts.projects.map(
      (project) =>
        `${name(project.repo)}: ${plural(project.prs, "PR")}, ${project.launcher} by the launcher, ${plural(project.tickets, "ticket")} done`,
    ),
    "",
    `This week, ${oneDay ? "Mon" : `Mon to ${weekday}`}: ${plural(facts.weekPrs, "PR")}`,
    `Same ${oneDay ? "day" : "days"} the week before: ${facts.previousWeekPrs}`,
  ];
  return `${lines.join("\n")}\n`;
}
