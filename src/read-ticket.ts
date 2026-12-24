import type { Project } from "./config.js";
import type { AutoApproveFacts, TicketState } from "./state.js";
import { rateLimitResetOf, type Tracker } from "./tracker.js";

/**
 * A ticket as `decide()` reads it: `tracker.read`, plus what a label approval is judged on (#177). The extra reads happen
 * only for a project with `autoApprove` whose label is on the issue, so every other ticket costs what it did. A read that
 * fails is kept apart from an answer of "unknown", because one passes by itself. A rate limit is thrown, as from
 * `tracker.read`, so the launcher can pause for it.
 */
export async function readTicket(tracker: Tracker, repo: string, issue: number, project: Pick<Project, "autoApprove">): Promise<TicketState> {
  const state = await tracker.read(repo, issue);
  const label = project.autoApprove?.label.toLowerCase();
  if (label === undefined || !state.labels.some((name) => name.toLowerCase() === label)) return state;
  return { ...state, autoApprove: await facts(tracker, repo, issue, state, label) };
}

async function facts(tracker: Tracker, repo: string, issue: number, state: TicketState, label: string): Promise<AutoApproveFacts> {
  try {
    const labelled = await tracker.labelledBy(repo, issue, label);
    const out: AutoApproveFacts = { bodyEditedAt: await tracker.bodyEditedAt(repo, issue) };
    if (labelled !== undefined) out.labelledBy = { actorId: labelled.actorId, at: labelled.at };
    if (state.pr?.open === true) {
      const { number, headSha } = state.pr;
      const files = await tracker.changedFiles(repo, number, headSha);
      out.changes = { sha: headSha, ...(files === undefined ? {} : { files }) };
    }
    return out;
  } catch (error) {
    if (rateLimitResetOf(error) !== undefined) throw error;
    return { unreadable: true };
  }
}
