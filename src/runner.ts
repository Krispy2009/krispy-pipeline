import { z } from "zod";
import type { Project } from "./config.js";
import { markerSchema } from "./markers.js";
import { MODEL_PATTERN } from "./models.js";
import { FAILURE_CODES, type FailureCode, type History, type ProcessRef, type RunOutcome } from "./state.js";

/**
 * The runner plug point (ADR 0008): where Claude Code runs. `decide()` picks a step, a `Runner` carries it out and
 * says how it ended. Nothing here is specific to running locally: an Actions or container runner implements the same
 * interface. Pure types and helpers, no I/O.
 *
 * A runner names where its secrets come from and which identity it posts as (ADR 0008 rule 3), and keeps the same
 * limits wherever it runs: it can't merge, mark a PR ready, close an issue or push to the default branch (rule 4).
 */

/** The steps a runner can carry out. `decide()` calls them pickup, build, review, fix and sync (#66). */
export const RUNNER_COMMANDS = ["pickup", "build", "review", "fix", "sync"] as const;
export type RunnerCommand = (typeof RUNNER_COMMANDS)[number];

/**
 * The model each step runs on when the project names none (#119): today's behaviour, from before the command files stopped
 * naming one. `review` is the reviewer helper's model; a `Record`, so a step added later doesn't compile until someone decides.
 */
export const DEFAULT_MODELS: Readonly<Record<RunnerCommand, string>> = {
  pickup: "opus",
  build: "sonnet",
  review: "opus",
  fix: "sonnet",
  sync: "sonnet",
};

/** What the outer `/review-pr` run starts on: it only relays the reviewer helper's answer, so the smaller model does. */
export const REVIEW_RELAY_MODEL = "sonnet";

/** The model a step's work runs on: the project's, or the default. For `review` that is the reviewer helper's. */
export function modelFor(project: Pick<Project, "models">, command: RunnerCommand): string {
  return project.models?.[command] ?? DEFAULT_MODELS[command];
}

/** The model the `claude` process is started with (`--model`). A review's helper gets its own through the prompt. */
export function startModelFor(project: Pick<Project, "models">, command: RunnerCommand): string {
  return command === "review" ? REVIEW_RELAY_MODEL : modelFor(project, command);
}

/**
 * Which steps run the project's `setup` commands before Claude starts (#76). Only the steps that write code and run its
 * checks need packages and a database; `pickup` and `review` don't, so they stay fast and still work when setup is broken.
 * A `Record`, so a step added later doesn't compile until someone decides.
 */
export const RUNS_SETUP: Readonly<Record<RunnerCommand, boolean>> = {
  pickup: false,
  build: true,
  review: false,
  fix: true,
  sync: true,
};

/**
 * The queue lane of each step (#174). A `read` step changes no code and runs no `setup`, so several run at once; a `write`
 * step takes its project's one write slot. A `Record`, so a step added later doesn't compile until someone decides.
 */
export const LANES: Readonly<Record<RunnerCommand, "read" | "write">> = {
  pickup: "read",
  build: "write",
  review: "read",
  fix: "write",
  sync: "write",
};

/**
 * Which steps keep their uncommitted edits when they stop to ask a question (#77), run out of time or crash (#124), hit the
 * usage limit or are refused a command (#153). The steps that write code do: a restarted `build` or `fix` finds them again. `pickup` writes only its plan, and a `review`
 * must start fresh. A `sync` keeps none (#66): a patch taken in the middle of a merge holds all of the default branch's changes but not the merge, so restoring it
 * would push that work as the PR's own. A restarted `sync` merges again from the start. A `Record`, so a step added later
 * doesn't compile until someone decides.
 */
export const KEEPS_EDITS: Readonly<Record<RunnerCommand, boolean>> = {
  pickup: false,
  build: true,
  review: false,
  fix: true,
  sync: false,
};

/**
 * What a restarted step is told about the edits an earlier run left (#77): `restored`, they are in the working tree,
 * uncommitted; `conflict`, they didn't apply to the fresh copy, the tree is clean and the run can read them as a patch.
 * A step with nothing saved is told nothing.
 */
export type SavedWork = "restored" | "conflict";

/** Where the run works. A fresh branch from the default branch, or an existing branch such as a PR's head. */
export type RunBranch = { kind: "new" } | { kind: "existing"; name: string };

export interface RunRequest {
  project: Project;
  /** The issue number. */
  ticket: number;
  command: RunnerCommand;
  /** The PR number. Required for `review`, `fix` and `sync`, which take a PR, not an issue. */
  pr?: number;
  /** `new` for `pickup` and `build`; the PR's head branch (`existing`) for `fix` and `sync`. */
  branch: RunBranch;
  /** A Claude session to continue, found with `sessionToResume`. */
  resumeSessionId?: string;
  /**
   * The `/answer` comments the run is to read, oldest first (#63). Only IDs: the prompt names the comments and the agent
   * reads them from GitHub, so no text a person wrote is ever copied into a prompt. `decide()` has already checked who
   * wrote each one. Never set for `review`.
   */
  answerCommentIds?: readonly number[];
  /**
   * The verdict reviews a `fix` of an approved head is to work (#85), by ID: the ones a launcher `review` run posted, from
   * the ledger. Only IDs, like `answerCommentIds`. Absent for a `fix` after a `changes` verdict and for every other step.
   */
  reviewIds?: readonly number[];
  /**
   * A `review` of a head that already has a finished review (#113): the reviewer reads the fix's replies and nothing else.
   * The prompt carries the fixed word `replies=only`. Never set for another step.
   */
  repliesOnly?: boolean;
  /**
   * A `fix` for an approved head whose checks are failing (#112): the prompt gets the fixed word `checks=failing`. Never
   * together with `reviewIds`, and for a `fix` alone.
   */
  checks?: "failing";
  /**
   * A `build` the auto-approval label approved (#177): the prompt gets the fixed word `approved=label`, so the run's
   * comment doesn't say a person approved the plan. For a `build` alone.
   */
  approvedBy?: "label";
}

/** True when `ids` is a list of positive integers, the only thing a prompt may carry about an answer. */
export function areCommentIds(ids: readonly unknown[]): ids is number[] {
  return ids.every((id) => typeof id === "number" && Number.isSafeInteger(id) && id > 0);
}

export const RunOutcomeSchema = z.enum(["done", "question", "failed", "timeout", "cancelled"]);

/** Why a run failed (#74), from the closed list in `state.ts`. Anything outside it is refused. */
export const FailureCodeSchema = z.enum(FAILURE_CODES);

/**
 * The failure code an error carries (#74), or `undefined`. A runner that throws because a step can't be run at all (a
 * locked token store, a bad setting) puts a `failureCode` on the error, so the launcher can say why without importing
 * the runner's error classes (ADR 0008). Only a value from the closed list counts; an error's message is never read.
 */
export function failureCodeOf(error: unknown): FailureCode | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const parsed = FailureCodeSchema.safeParse((error as { failureCode?: unknown }).failureCode);
  return parsed.success ? parsed.data : undefined;
}

/**
 * True for a branch name a run may work on: letters, digits, `.`, `_`, `/` and `-`, and not starting with `-`. This is
 * what `createWorktree` accepts, and the only kind of branch name that may be written into a comment (#74).
 */
export function isSafeBranchName(name: string): boolean {
  return /^[A-Za-z0-9._/-]+$/.test(name) && !name.startsWith("-");
}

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
   * The model the step's work ran on (#119): the project's choice or the default, and for a review the reviewer helper's.
   * Optional, so a runner that doesn't report one stays valid.
   */
  model: z.string().regex(MODEL_PATTERN).optional(),
  /**
   * Set only on a `failed` run, and only when the runner knows why (#74; it replaces the `usageLimit` flag of #54). A
   * code from a closed list, never text: a final message or an error is untrusted, and the launcher only uses this to pick
   * fixed wording for the handback comment.
   */
  failureCode: FailureCodeSchema.optional(),
  /**
   * Set only on a `failed` or `timeout` run whose unpushed edits the runner saved for the step's next run (#124). The
   * launcher uses it to pick fixed wording for the handback comment. Optional, so a runner that keeps none stays valid.
   */
  editsKept: z.literal(true).optional(),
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
   * Called for each process the run starts, as soon as it exists, with what `stopLeftover` needs to find it again: a
   * `setup` command (#76) and then Claude each get a call, and the latest one counts. The run waits for it. If it
   * rejects, the run is stopped and ends `failed`: a process nobody has a record of is one that a restart could not find.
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
const failureCodesMatch: Same<FailureCode, z.output<typeof FailureCodeSchema>> = true;
void failureCodesMatch;

/**
 * The slash command (`claude/commands/`) and argument a request runs. A restarted step that has answers to read gets
 * them as a last word, `answers=501,502`: the first word stays the number the command works on (#63). A `build` or `fix`
 * that has saved edits to pick up (#77) gets `saved=restored` or `saved=conflict` just before the answers, a fixed word and
 * nothing else: no file name and no patch text. With `older` (#83) the word `older=kept` follows it: earlier edits that never
 * applied are in a second file for the run to read. It can come with either `saved=` word or alone. A `review` whose project
 * sets `models.review` gets `model=<value>` after the PR number (#119): the outer run can't choose its reviewer helper's model.
 * A `review` of a fix's replies gets `replies=only` before it (#113). A `review` or a `fix` given a `reviewCap` gets
 * `cap=<n>` (#121): before `model=` on a review, and after the reviews or checks word on a fix.
 */
export function promptFor(
  request: Pick<RunRequest, "command" | "ticket" | "pr" | "answerCommentIds" | "reviewIds" | "repliesOnly" | "checks" | "approvedBy"> & {
    reviewModel?: string | undefined;
    reviewCap?: number | undefined;
  },
  saved?: SavedWork,
  older = false,
): string {
  if (request.command !== "fix") reviewsOf(request);
  const checks = checksOf(request);
  const cap = capOf(request);
  if (request.approvedBy !== undefined && request.command !== "build") throw new Error(`${request.command} was given a label approval`);
  const reviewWords = `${repliesOf(request)}${cap}${reviewModelOf(request)}`;
  const tail = (): string => `${savedOf(request, saved)}${olderOf(request, older)}${answersOf(request)}`;
  switch (request.command) {
    case "pickup":
      return `/pickup ${request.ticket}${tail()}`;
    case "build":
      return `/build ${request.ticket}${request.approvedBy === "label" ? " approved=label" : ""}${tail()}`;
    case "review":
      return `/review-pr ${requirePr(request)}${reviewWords}`;
    case "fix":
      return `/fix-review ${requirePr(request)}${reviewsOf(request)}${checks}${cap}${tail()}`;
    case "sync":
      return `/sync-pr ${requirePr(request)}${tail()}`;
  }
}

/** ` replies=only` for a `review` of a push-back (#113), and for nothing else. */
function repliesOf(request: Pick<RunRequest, "command" | "repliesOnly">): string {
  if (request.repliesOnly !== true) return "";
  if (request.command !== "review") throw new Error(`${request.command} was given a replies-only review`);
  return " replies=only";
}

/** ` cap=<n>`, the project's `maxPrRounds` (#121), for a `review` or a `fix` alone; only a positive whole number is written. */
function capOf(request: Pick<RunRequest, "command"> & { reviewCap?: number | undefined }): string {
  const cap = request.reviewCap;
  if (cap === undefined) return "";
  if (request.command !== "review" && request.command !== "fix") throw new Error(`${request.command} was given a review cap`);
  if (!Number.isSafeInteger(cap) || cap <= 0) throw new Error(`${request.command} was given a review cap that isn't a positive whole number`);
  return ` cap=${cap}`;
}

/** ` model=<value>` for a `review` that was given one (#119), and only for a `review`; a value outside the pattern is refused. */
function reviewModelOf(request: Pick<RunRequest, "command"> & { reviewModel?: string | undefined }): string {
  const model = request.reviewModel;
  if (model === undefined) return "";
  if (request.command !== "review") throw new Error(`${request.command} was given a review model`);
  if (!MODEL_PATTERN.test(model)) throw new Error("review was given a model that isn't a model name");
  return ` model=${model}`;
}

function savedOf(request: Pick<RunRequest, "command">, saved: SavedWork | undefined): string {
  if (saved === undefined) return "";
  if (saved !== "restored" && saved !== "conflict") throw new Error(`${request.command} was given an unknown saved-work word`);
  if (!KEEPS_EDITS[request.command]) throw new Error(`${request.command} has no saved work`);
  return ` saved=${saved}`;
}

function olderOf(request: Pick<RunRequest, "command">, older: boolean): string {
  if (!older) return "";
  if (!KEEPS_EDITS[request.command]) throw new Error(`${request.command} has no saved work`);
  return " older=kept";
}

/** `reviews=<id>,<id>` right after a `fix`'s PR number (#85): IDs only, and for a `fix` alone. */
function reviewsOf(request: Pick<RunRequest, "command" | "reviewIds">): string {
  const ids = request.reviewIds ?? [];
  if (request.command !== "fix" && ids.length > 0) throw new Error(`${request.command} was given reviews to work`);
  if (!areCommentIds(ids)) throw new Error(`${request.command} was given a review that isn't an ID`);
  return ids.length === 0 ? "" : ` reviews=${ids.join(",")}`;
}

/** `checks=failing` right after a `fix`'s PR number (#112): one fixed word, for a `fix` alone, never with reviews to work. */
function checksOf(request: Pick<RunRequest, "command" | "reviewIds" | "checks">): string {
  if (request.checks === undefined) return "";
  if (request.checks !== "failing") throw new Error(`${request.command} was given an unknown checks word`);
  if (request.command !== "fix") throw new Error(`${request.command} was given failing checks to fix`);
  if ((request.reviewIds ?? []).length > 0) throw new Error("a fix was given both reviews and failing checks to work");
  return " checks=failing";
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
