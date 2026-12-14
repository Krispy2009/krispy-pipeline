import { z } from "zod";
import type { Project } from "./config.js";
import { markerSchema } from "./markers.js";
import type { History, ProcessRef, RunOutcome } from "./state.js";

/**
 * The runner plug point (ADR 0008): where Claude Code runs. `decide()` picks a step, a `Runner` carries it out and
 * says how it ended. Nothing here is specific to running locally: an Actions or container runner implements the same
 * interface. Pure types and helpers, no I/O.
 *
 * A runner names where its secrets come from and which identity it posts as (ADR 0008 rule 3), and keeps the same
 * limits wherever it runs: it can't merge, mark a PR ready, close an issue or push to the default branch (rule 4).
 */

/** The steps a runner can carry out. `decide()` calls them pickup, build, review and fix. */
export const RUNNER_COMMANDS = ["pickup", "build", "review", "fix"] as const;
export type RunnerCommand = (typeof RUNNER_COMMANDS)[number];

/** Where the run works. A fresh branch from the default branch, or an existing branch such as a PR's head. */
export type RunBranch = { kind: "new" } | { kind: "existing"; name: string };

export interface RunRequest {
  project: Project;
  /** The issue number. */
  ticket: number;
  command: RunnerCommand;
  /** The PR number. Required for `review` and `fix`, which take a PR, not an issue. */
  pr?: number;
  /** `new` for `pickup` and `build`; the PR's head branch (`existing`) for `fix`. */
  branch: RunBranch;
  /** A Claude session to continue, found with `sessionToResume`. */
  resumeSessionId?: string;
  /**
   * The `/answer` comments the run is to read, oldest first (#63). Only IDs: the prompt names the comments and the agent
   * reads them from GitHub, so no text a person wrote is ever copied into a prompt. `decide()` has already checked who
   * wrote each one. Never set for `review`.
   */
  answerCommentIds?: readonly number[];
}

/** True when `ids` is a list of positive integers, the only thing a prompt may carry about an answer. */
export function areCommentIds(ids: readonly unknown[]): ids is number[] {
  return ids.every((id) => typeof id === "number" && Number.isSafeInteger(id) && id > 0);
}

export const RunOutcomeSchema = z.enum(["done", "question", "failed", "timeout", "cancelled"]);

/** How a run ended. Validated before a runner returns it, so a malformed result is an error, never a decision. */
export const RunResult = z.strictObject({
  outcome: RunOutcomeSchema,
  /** The last `krispy:` marker in the run's final message, if any. */
  marker: markerSchema.nullable(),
  sessionId: z.string().min(1).nullable(),
  /** Comments and reviews the run created. The ledger trusts a verdict or a plan only if its ID is here (ADR 0003). */
  commentIds: z.array(z.number().int().positive()),
  durationMs: z.number().int().nonnegative(),
  /**
   * Set only on a `failed` run whose final message said Claude Code hit a usage limit (#54). A flag, never the message:
   * that text is untrusted, and the launcher only uses this to pick fixed wording for the handback comment.
   */
  usageLimit: z.literal(true).optional(),
  /**
   * What the run reported about its own cost (#39). Each is present only when the run reported a valid value; absent
   * means unknown, never zero. A run that was stopped or crashed before its final result has none.
   */
  costUsd: z.number().finite().nonnegative().optional(),
  numTurns: z.number().int().nonnegative().optional(),
  tokens: z
    .strictObject({
      input: z.number().int().nonnegative().optional(),
      output: z.number().int().nonnegative().optional(),
      cacheRead: z.number().int().nonnegative().optional(),
      cacheWrite: z.number().int().nonnegative().optional(),
    })
    .optional(),
});
export type RunResult = z.output<typeof RunResult>;

/**
 * What `stopLeftover` found (#64):
 * - `gone`: nothing of that run is left, or the number now belongs to a different process, which was left alone;
 * - `stopped`: the run was still going, and it and everything in its group is now stopped;
 * - `unknown`: it couldn't be settled (the process can't be told from another, or something is left that couldn't be
 *   stopped). The launcher hands the step back instead of starting a second run beside a possible first.
 */
export type LeftoverResult = "gone" | "stopped" | "unknown";

/** Hooks a caller may give `run()`. */
export interface RunHooks {
  /**
   * Called once, as soon as the run's process exists, with what `stopLeftover` needs to find it again. The run waits for
   * it. If it rejects, the run is stopped and ends `failed`: a process nobody has a record of is one that a restart
   * could not find.
   */
  onProcess?(process: ProcessRef): Promise<void>;
}

export interface Runner {
  /**
   * Carries out one command and resolves when the run ends. Aborting `signal` stops the run with `cancelled`; running
   * past the project's `runMinutes` stops it with `timeout`. It rejects only when the request can't be run at all
   * (a bad config, say), never to report a run that went wrong: that is `outcome: "failed"`.
   */
  run(request: RunRequest, signal: AbortSignal, hooks?: RunHooks): Promise<RunResult>;
  /**
   * Stops what an earlier launcher left running (#64), given the `ProcessRef` that run reported to `onProcess`. It must
   * check that the process is still the run it was, and never signal one that merely has the same number. A runner that
   * never reports a process doesn't need it: its claims never hold one.
   */
  stopLeftover?(process: ProcessRef): Promise<LeftoverResult>;
}

// Keeps `RunOutcome` in the ledger and the runner's enum in step: neither can gain a value without the other.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const outcomesMatch: Same<RunOutcome, z.output<typeof RunOutcomeSchema>> = true;
void outcomesMatch;

/**
 * The slash command (`claude/commands/`) and argument a request runs. A restarted step that has answers to read gets
 * them as a last word, `answers=501,502`: the first word stays the number the command works on (#63).
 */
export function promptFor(request: Pick<RunRequest, "command" | "ticket" | "pr" | "answerCommentIds">): string {
  switch (request.command) {
    case "pickup":
      return `/pickup ${request.ticket}${answersOf(request)}`;
    case "build":
      return `/build ${request.ticket}${answersOf(request)}`;
    case "review":
      return `/review-pr ${requirePr(request)}`;
    case "fix":
      return `/fix-review ${requirePr(request)}${answersOf(request)}`;
  }
}

function answersOf(request: Pick<RunRequest, "command" | "answerCommentIds">): string {
  const ids = request.answerCommentIds ?? [];
  if (!areCommentIds(ids)) throw new Error(`${request.command} was given an answer that isn't a comment ID`);
  return ids.length === 0 ? "" : ` answers=${ids.join(",")}`;
}

function requirePr(request: Pick<RunRequest, "command" | "pr">): number {
  if (request.pr === undefined) throw new Error(`${request.command} needs a PR number`);
  return request.pr;
}

/**
 * The Claude session a run may continue, from the ledger. Only `build` resumes, and only the ticket's latest `pickup`
 * session, so it keeps the plan's context. A review never resumes anything: it must start with fresh eyes, and a fix
 * starts from the PR as it is.
 */
export function sessionToResume(
  history: History,
  repo: string,
  issue: number,
  command: RunnerCommand,
): string | undefined {
  if (command !== "build") return undefined;
  const sessions = history
    .filter((run) => run.repo === repo && run.issue === issue && run.command === "pickup")
    .map((run) => run.sessionId)
    .filter((id): id is string => id !== undefined);
  return sessions.at(-1);
}
