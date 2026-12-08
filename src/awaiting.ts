import type { AwaitingPlan } from "./sources/polling.js";
import type { History } from "./state.js";

/**
 * The plan comments in `repo` that are waiting for approval: for each ticket, the latest plan a launcher `pickup` run
 * posted, unless a build of that plan already finished (#50). The poller reads the 👍 on exactly these comments.
 *
 * It only says where to look. `decide()` still checks that the comment is the latest launcher plan in the ticket's
 * state, so a wrong answer here costs a missed doorbell (a `/approve` still works), never a wrong build.
 */
export function awaitingApproval(history: History, repo: string): AwaitingPlan[] {
  const latest = new Map<number, { planId: string; commentId: number }>();
  for (const run of history) {
    if (run.repo !== repo || run.command !== "pickup" || run.outcome !== "done" || run.planId === undefined) continue;
    const commentId = run.commentIds.at(-1);
    if (commentId === undefined) {
      // A newer plan that left no comment replaces the older one, which is no longer the latest.
      latest.delete(run.issue);
      continue;
    }
    latest.set(run.issue, { planId: run.planId, commentId });
  }
  const waiting: AwaitingPlan[] = [];
  for (const [issue, plan] of latest) {
    const built = history.some(
      (run) => run.repo === repo && run.issue === issue && run.command === "build" && run.outcome === "done" && run.planId === plan.planId,
    );
    if (!built) waiting.push({ issue, commentId: plan.commentId });
  }
  return waiting;
}
