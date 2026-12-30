import { redact, stripControl } from "../github/errors.js";
import { scrubbedEnv, type TokenProvider } from "../github/token.js";
import { parseMarkers, type Marker } from "../markers.js";
import { writePreviewHint } from "../preview/hint.js";
import {
  areCommentIds,
  KEEPS_EDITS,
  modelFor,
  promptFor,
  RUNS_SETUP,
  RunResult,
  type LeftoverResult,
  type RunHooks,
  type RunnerCommand,
  type RunRequest,
  type Runner,
  type SavedWork,
  startModelFor,
} from "../runner.js";
import type { FailureCode, ProcessRef } from "../state.js";
import { writeAllowedToolsHint } from "./allowed-tools-hint.js";
import { runChild } from "./child.js";
import { stopLeftover } from "./process.js";
import { copyOlder, discardWork, pruneSavedWork, restoreWork, saveWork, snapshotSetup, type SavedKey, type SetupSnapshot } from "./saved.js";
import { runSetup, type SetupResult } from "./setup.js";
import { isSingleCommand, StreamReader, usageLimitHit, type StreamSummary } from "./stream.js";
import { matchingBashRule } from "./tool-rules.js";
import {
  BranchInTheWayError,
  createWorktree,
  localBranches,
  originMatches,
  originUrl,
  recordRunBranch,
  removeWorktree,
  rememberBranches,
  StoppedWhileWaitingError,
  WorktreeError,
} from "./worktree.js";

/**
 * `LocalRunner` (ADR 0008): runs Claude Code headless on this machine, in a git worktree under the project's workdir.
 *
 * Secrets and identity (rule 3): the token comes from the `TokenProvider`, which reads the `gh` keyring entry, and goes
 * only into the child's environment. It is never put in argv, written to a file or logged. The run posts as the
 * token's owner (BYO-token mode, ADR 0003).
 *
 * Limits (rule 4): the run may use only the tools in the project's `allowedTools`, never a skip-permissions mode, and a
 * fixed deny list rules out the steps no run may take. The token carries the human's rights and no scoped token is
 * planned (ADR 0010, #28 closed), so these limits rest on the tool list and the deny list, not on the token. Only the
 * launcher's own merge step merges; a run never does.
 */

export class RunnerConfigError extends Error {
  override name = "RunnerConfigError";
  /** Read by the launcher through `failureCodeOf`, so it can say why a step couldn't start without this class (#74). */
  readonly failureCode: FailureCode = "setup";
}

/**
 * `gh api` writes other than a POST (a PUT can merge, a PATCH can close, a DELETE can delete), in every spelling `gh`
 * takes. The posts a run needs (`reviews`, `comments`, `replies`) are all POSTs.
 */
const API_WRITES = ["PUT", "PATCH", "DELETE"]
  .flatMap((method) => [method, method.toLowerCase()])
  .flatMap((method) => [`--method ${method}`, `--method=${method}`, `-X ${method}`, `-X${method}`])
  .map((flag) => `Bash(gh api *${flag}*)`);

/**
 * Steps no run may take, whatever the project allows. A deny rule beats an allow rule in Claude Code.
 *
 * This is best effort, not a wall: a rule matches the text of a command, and the same step can be spelled many ways
 * (a different argument order, the API instead of `gh pr`, a push to the default branch by name, a delete by `:ref`:
 * a rule ending in `:*` means "prefix" in Claude Code, so that one can't be written). The real limit is the
 * project's `allowedTools`, which `validateAllowedTools` keeps narrow. ADR 0008 rule 4 rests on that list and on these
 * rules together (ADR 0010: no token without merge rights is planned).
 */
export const DENIED_TOOLS: readonly string[] = [
  "Bash(gh pr merge:*)",
  "Bash(gh pr ready:*)",
  "Bash(gh pr close:*)",
  "Bash(gh pr review:*)",
  "Bash(gh issue close:*)",
  "Bash(gh issue delete:*)",
  "Bash(gh repo edit:*)",
  "Bash(gh repo delete:*)",
  "Bash(gh auth:*)",
  "Bash(gh secret:*)",
  "Bash(gh workflow:*)",
  // No run re-runs, cancels or deletes a check (#112): a fix for failing checks only reads them. Best effort, as the rest.
  "Bash(gh run rerun:*)",
  "Bash(gh run cancel:*)",
  "Bash(gh run delete:*)",
  "Bash(gh api *actions/runs/*/rerun*)",
  "Bash(gh api *actions/jobs/*/rerun*)",
  "Bash(gh api *merge*)",
  "Bash(gh api *markPullRequestReadyForReview*)",
  "Bash(gh api *state=closed*)",
  // No run adds a reaction (#50): a 👍 on the plan approves it (ADR 0003, amended 2026-12-08), and in BYO-token mode a
  // run acts as the human. The REST path and the GraphQL mutation. Best effort, like the rest of this list.
  "Bash(gh api *reactions*)",
  "Bash(gh api *addReaction*)",
  // No run adds a label (#177): the auto-approval label approves a plan, and in BYO-token mode a run acts as the human.
  // `gh issue edit` and `gh pr edit`, the REST paths and fields, and the GraphQL mutations (`addLabelsToLabelable`, or
  // `labelIds` on an update). Reading labels through `gh api` is refused too; `gh issue view` still does it. Best effort.
  "Bash(gh issue edit:*)",
  "Bash(gh pr edit:*)",
  "Bash(gh api *labels*)",
  "Bash(gh api *addLabelsToLabelable*)",
  "Bash(gh api *labelIds*)",
  ...API_WRITES,
  "Bash(git push --force:*)",
  "Bash(git push -f:*)",
  "Bash(git push --force-with-lease:*)",
  "Bash(git push --delete:*)",
  "Bash(git push *--force*)",
  "Bash(git push * -f*)",
  "Bash(git push *+*)",
  "Bash(git push *--delete*)",
  "Bash(git push * -d*)",
  "Bash(env:*)",
  "Bash(printenv:*)",
  // `git grep -O<pager>` / `--open-files-in-pager=<pager>` runs <pager> (#173). Refused: `-O` alone or bundled (`-nO`), the
  // long option and its abbreviations from `--op`, and, as a known cost, any search with a dash and a capital `O` somewhere
  // after it (`-n TODO`, `-e TODO`). Not refused: a capital `O` with no dash before it (`git grep TODO HEAD`), and options
  // with no capital `O` after them. It stays a text rule because `*` can't say "inside one option word", and a hook that
  // read the words would be the only guard; the instructions send runs to `Grep` instead (#189). Best effort.
  "Bash(git grep *-*O*)",
  "Bash(git grep *--op*)",
];

/**
 * Steps only a `review` run may take (#41): the reviewer resolves the review threads it has confirmed are done, and
 * ADR 0010 merges only when none is left unresolved. Every other command, including one added later, is denied them.
 *
 * Best effort in the same way as `DENIED_TOOLS`: the rule matches the command text, so a query read from a file
 * (`--input`, `-F query=@file`) isn't caught. Resolving a thread alone still can't make a PR mergeable: the merge also
 * needs an approval that a launcher `review` run posted (ADR 0003, ledger trust).
 */
export const REVIEW_ONLY_TOOLS: readonly string[] = ["Bash(gh api *resolveReviewThread*)"];

/** The deny list for one command's run. Any runner (ADR 0008 rule 4) must deny this list, not `DENIED_TOOLS` alone. */
export function deniedToolsFor(command: RunnerCommand): readonly string[] {
  return command === "review" ? DENIED_TOOLS : [...DENIED_TOOLS, ...REVIEW_ONLY_TOOLS];
}

/** Commands that run another command or any code, or send data anywhere, so allowing one allows everything. */
const RUNS_ANYTHING = new Set([
  "sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "env", "sudo", "su", "doas", "xargs", "eval", "exec", "nohup",
  "node", "nodejs", "npx", "bun", "bunx", "deno", "python", "python2", "python3", "perl", "ruby", "php", "lua", "make",
  "docker", "podman", "curl", "wget", "nc", "ncat", "ssh", "scp",
]);
/** Tools whose rule must name a subcommand: bare, they run anything (`pnpm exec …`, `git -c alias.x='!…' x`). */
const NEEDS_SUBCOMMAND = new Set(["git", "pnpm", "npm", "yarn"]);
/** `git` subcommands that talk to a remote. Given any other remote or option, `fetch --upload-pack=<cmd>` runs <cmd>. */
const GIT_TRANSPORT = new Set(["fetch", "pull", "push", "clone", "ls-remote"]);
/** The only options that may sit between a transport subcommand and `origin`. */
const GIT_SAFE_FLAGS = new Set(["-u", "--set-upstream", "-q", "--quiet"]);
/** Package manager subcommands that fetch and run any program. */
const RUNS_CODE = new Set(["exec", "dlx", "x", "create", "init"]);
const TOOL_RULE = /^([A-Za-z_][\w.:-]*)(?:\(([\s\S]*)\))?$/;

/**
 * Throws `RunnerConfigError` unless `tools` is a usable allowlist: not empty, every rule well formed and not starting
 * with `-` (it would be read as a flag), no bare `Bash`, no wildcard `Bash` rule, no command that runs any code or
 * sends data anywhere, no bare `git` or package manager, no `git fetch`, `pull` or `push` that doesn't name `origin`
 * (an option or another remote can run a command), and nothing the deny list or the review-only list rules out.
 */
export function validateAllowedTools(tools: readonly string[]): void {
  if (tools.length === 0) throw new RunnerConfigError("allowedTools is empty: a run needs an explicit tool list");
  for (const raw of tools) {
    const rule = raw.trim();
    const match = TOOL_RULE.exec(rule);
    if (match?.[1] === undefined) throw new RunnerConfigError(`allowedTools has a malformed rule: ${JSON.stringify(rule)}`);
    if (DENIED_TOOLS.includes(rule)) throw new RunnerConfigError(`allowedTools allows a step that is always denied: ${rule}`);
    // The allowlist is per project, not per command, so it can't grant a review-only step.
    if (REVIEW_ONLY_TOOLS.includes(rule)) throw new RunnerConfigError(`allowedTools allows a step only review runs may take: ${rule}`);
    if (match[1].toLowerCase() !== "bash") continue;
    const specifier = match[2]?.trim();
    if (specifier === undefined || specifier === "") throw new RunnerConfigError(`allowedTools has a wildcard Bash rule: ${rule}`);
    const words = specifier.replace(/:\*$/, "").trim().split(/\s+/);
    const first = (words[0] ?? "").toLowerCase();
    const second = words[1]?.toLowerCase();
    if (first === "" || /^[*?:[]/.test(first)) throw new RunnerConfigError(`allowedTools has a wildcard Bash rule: ${rule}`);
    if (RUNS_ANYTHING.has(first)) throw new RunnerConfigError(`allowedTools has a Bash rule that runs any command: ${rule}`);
    if (NEEDS_SUBCOMMAND.has(first)) {
      if (second === undefined || second.startsWith("-") || /^[*?:[]/.test(second)) {
        throw new RunnerConfigError(`allowedTools has a Bash rule that names no subcommand of ${first}: ${rule}`);
      }
      if (first !== "git" && RUNS_CODE.has(second)) {
        throw new RunnerConfigError(`allowedTools has a Bash rule that runs any program: ${rule}`);
      }
      if (first === "git" && GIT_TRANSPORT.has(second)) {
        const rest = words.slice(2);
        while (rest[0] !== undefined && GIT_SAFE_FLAGS.has(rest[0])) rest.shift();
        if (rest[0]?.toLowerCase() !== "origin") {
          throw new RunnerConfigError(`allowedTools has a git ${second} rule that doesn't name origin: ${rule}`);
        }
      }
    }
  }
}

/**
 * The one rule a conflict fix (`sync`, #66) needs that the other steps don't: merging the default branch into the PR's
 * branch. It names `--no-edit` and an `origin/` ref, so it allows no other merge. A project's `allowedTools` is private
 * config outside this repo, so an existing one has to get this line by hand: `allowsSyncMerge` says whether it has.
 */
export const SYNC_MERGE_RULE = "Bash(git merge --no-edit origin/*)";

/** True when `tools` lets a run merge `origin/<default>` into its branch: the rule above, or a broader `git merge` rule. */
export function allowsSyncMerge(tools: readonly string[]): boolean {
  return tools.some((rule) => {
    const trimmed = rule.trim();
    return trimmed === SYNC_MERGE_RULE || trimmed === "Bash(git merge:*)";
  });
}

/**
 * The one rule a fix for failing checks (`fix` with `checks=failing`, #112) needs that the other steps don't: reading the
 * log of a failed workflow run. It only reads. Re-running, cancelling and deleting a run are denied (`DENIED_TOOLS`). Like
 * the merge rule, an existing project config has to get this line by hand: `allowsChecksLog` says whether it has.
 */
export const CHECKS_LOG_RULE = "Bash(gh run view:*)";

/** True when `tools` lets a run read a workflow run's log: the rule above, or a broader `gh run` rule. */
export function allowsChecksLog(tools: readonly string[]): boolean {
  return tools.some((rule) => {
    const trimmed = rule.trim();
    return trimmed === CHECKS_LOG_RULE || trimmed === "Bash(gh run:*)";
  });
}

export interface LocalRunnerOptions {
  tokens: TokenProvider;
  /** The `claude` executable. Default `claude`. */
  claudeBin?: string;
  /** The environment the child starts from, before the token is added and token-bearing variables are removed. */
  env?: NodeJS.ProcessEnv;
  /** Overrides the project's `runMinutes`, in milliseconds. For tests. */
  timeoutMs?: number;
  /** Overrides `SAVE_LIMIT_MS`, the time a save after a run that was cut short gets. For tests. */
  saveLimitMs?: number;
  /** How long a stopped run gets to exit after SIGTERM before the whole group is killed. Default 5000. */
  killGraceMs?: number;
  /** Whether `origin` of the workdir is the project's repo. Defaults to a GitHub URL check. */
  checkOrigin?: (url: string, repo: string) => boolean;
  /** Receives a line about why a run failed, with the token removed. Defaults to nothing. */
  log?: (message: string) => void;
  /** Milliseconds since the epoch; injectable for tests. */
  now?: () => number;
}

/**
 * How long saving the edits of a run that was cut short may take (#124): a timeout, or a failure in `SAVES_EDITS`. It keeps
 * a huge tree from hanging the launcher. Below the service's `TimeoutStopSec`. A question's save has no limit.
 */
export const SAVE_LIMIT_MS = 30_000;

/**
 * The failures after which a run that started keeps its unpushed edits (#124, #153). `could-not-start` isn't here, nor is a
 * failure with no code: such a run has done nothing worth keeping, or nothing says what it did.
 */
const SAVES_EDITS: ReadonlySet<FailureCode> = new Set(["crashed", "no-result", "usage-limit", "tool-refused"]);

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;
const STDERR_TAIL = 4096;

export class LocalRunner implements Runner {
  readonly #options: LocalRunnerOptions;

  constructor(options: LocalRunnerOptions) {
    this.#options = options;
  }

  /** Stops what an earlier launcher left running, if it is still that run (#64). Never signals any other process. */
  stopLeftover(process: ProcessRef): Promise<LeftoverResult> {
    return stopLeftover(process, this.#options.killGraceMs ?? 5000);
  }

  async run(request: RunRequest, signal: AbortSignal, hooks: RunHooks = {}): Promise<RunResult> {
    const { project } = request;
    this.#checkRequest(request);
    validateAllowedTools(project.allowedTools);
    // The step can't work without the merge rule, and Claude Code would refuse the command partway through, so say so now.
    if (request.command === "sync" && !allowsSyncMerge(project.allowedTools)) {
      throw new RunnerConfigError(`allowedTools has no rule for merging the default branch: add ${SYNC_MERGE_RULE} to the project's config`);
    }
    // The same for a fix of failing checks: it reads the failed run's log, which the project has to allow (#112).
    if (request.command === "fix" && request.checks === "failing" && !allowsChecksLog(project.allowedTools)) {
      throw new RunnerConfigError(`allowedTools has no rule for reading a workflow run's log: add ${CHECKS_LOG_RULE} to the project's config`);
    }
    const now = this.#options.now ?? Date.now;
    const started = now();
    const baseEnv = this.#options.env ?? process.env;
    const finish = (
      outcome: RunResult["outcome"],
      summary?: StreamSummary,
      marker: Marker | null = null,
      failureCode?: FailureCode,
      editsKept = false,
    ): RunResult =>
      RunResult.parse({
        outcome,
        marker,
        sessionId: summary?.sessionId ?? null,
        commentIds: summary?.commentIds ?? [],
        durationMs: Math.max(0, Math.round(now() - started)),
        // The model the step's work ran on (#119), for the ledger; a review's is the reviewer helper's, not the relay's.
        model: modelFor(project, request.command),
        // Why a run failed (#74), a code from a closed list, set only for a failed run. No text goes with it.
        ...(outcome === "failed" && failureCode !== undefined ? { failureCode } : {}),
        // Set when the edits of a run that was cut short were saved (#124, #153): a fact about this machine, not run text.
        ...(editsKept && (outcome === "failed" || outcome === "timeout") ? { editsKept: true as const } : {}),
        // Only what the run reported. A stopped run printed no final result, so it has no cost: unknown, not zero.
        ...(summary?.costUsd === undefined ? {} : { costUsd: summary.costUsd }),
        ...(summary?.numTurns === undefined ? {} : { numTurns: summary.numTurns }),
        ...(summary?.tokens === undefined ? {} : { tokens: summary.tokens }),
      });

    if (signal.aborted) return finish("cancelled");

    let url: string;
    try {
      url = await originUrl(project.workdir, baseEnv);
    } catch {
      throw new RunnerConfigError("the project's workdir isn't a git clone with an origin remote");
    }
    if (!(this.#options.checkOrigin ?? originMatches)(url, project.repo)) {
      throw new RunnerConfigError("the workdir's origin isn't the project's repo");
    }

    const token = await this.#options.tokens.getToken();
    const log = (message: string): void => {
      try {
        this.#options.log?.(stripControl(redact(message, [token])));
      } catch {
        // A faulty logger must not change how a run ends.
      }
    };

    // Edits an earlier run of this step left when it stopped to ask something (#77). Patches older than the limit go first,
    // for every command: an idle project's old patches are only ever removed by a later run.
    const savedKey = savedKeyFor(request);
    await pruneSavedWork(project.workdir, now(), log).catch((err: unknown) => {
      log(`could not remove old saved work: ${describeUnexpected(err)}`);
    });

    let worktree;
    let branchesBefore;
    try {
      worktree = await createWorktree(project.workdir, request.ticket, request.branch, baseEnv, log, signal);
      branchesBefore = await localBranches(project.workdir, baseEnv);
      // Kept on disk, so a branch the run makes is found even if the launcher dies before the run ends (#64).
      await rememberBranches(project.workdir, request.ticket, branchesBefore, baseEnv);
    } catch (err) {
      // Nothing was made, and an earlier run's kept worktree is left as it was.
      if (err instanceof StoppedWhileWaitingError) return finish("cancelled");
      log(`could not prepare a worktree: ${err instanceof WorktreeError ? err.message : describeUnexpected(err)}`);
      await removeWorktree(project.workdir, request.ticket, baseEnv, log).catch(() => undefined);
      return finish("failed", undefined, null, err instanceof BranchInTheWayError ? "branch-in-the-way" : "workspace");
    }

    const env = { ...scrubbedEnv(baseEnv), GH_TOKEN: token };
    const timeoutMs = this.#options.timeoutMs ?? project.limits.runMinutes * 60_000;
    const graceMs = this.#options.killGraceMs ?? 5000;
    const redactText = (text: string): string => stripControl(redact(text, [token]));
    // What the worktree got from an earlier run's saved edits (#77). After `conflict`, a run with nothing to save doesn't
    // remove the patch that didn't apply: the edits are still only there. One that has edits to save moves that patch to the
    // older file instead of replacing it (#83).
    let restored: "none" | SavedWork = "none";
    // Whether the worktree got the older patches (#83), the ones that never applied, to read.
    let older = false;
    // The worktree as the project's `setup` commands left it (#93), so what they changed isn't saved as the run's own edits.
    let afterSetup: SetupSnapshot | undefined;
    // What is left once the run has ended before Claude started or after it did: the branch it made is recorded, and the
    // worktree goes unless a person should look at it. A run that asked a question or failed keeps its worktree so a
    // person can look at it. The next run of the same ticket replaces it. Edits are saved first when a run asked a question
    // (#77), or when Claude ran and then timed out (#124) or failed with a code in `SAVES_EDITS`, because that next run starts
    // from a fresh copy; a finished `build` or `fix` has no more use for an earlier patch, and any other ending keeps it, so
    // a `/retry` or a restarted launcher still finds it. `ran` is given only once Claude was started. Resolves `true` when
    // edits were saved.
    const cleanUp = async (outcome: RunResult["outcome"], ran?: { failureCode: FailureCode | undefined }): Promise<boolean> => {
      let kept = false;
      await recordRunBranch(project.workdir, request.ticket, branchesBefore, baseEnv).catch((err: unknown) => {
        log(`could not record the branch the run created: ${err instanceof Error ? err.message : "unexpected error"}`);
      });
      const cutShort =
        ran !== undefined &&
        !signal.aborted &&
        (outcome === "timeout" || (outcome === "failed" && ran.failureCode !== undefined && SAVES_EDITS.has(ran.failureCode)));
      if (savedKey !== undefined && (outcome === "question" || cutShort)) {
        // After a conflict the clean-up has already dropped what setup changed, so there is nothing to subtract (#93).
        const options = {
          unapplied: restored === "conflict",
          ...(afterSetup === undefined || restored === "conflict" ? {} : { afterSetup }),
          ...(cutShort ? { signal: AbortSignal.timeout(this.#options.saveLimitMs ?? SAVE_LIMIT_MS) } : {}),
          onSetupNoteFailed: (err: unknown) =>
            log(`could not leave setup's changes out of the saved edits of ${request.command} #${request.ticket}, so they are included: ${err instanceof WorktreeError ? err.message : describeUnexpected(err)}`),
        };
        await saveWork(project.workdir, worktree, savedKey, baseEnv, options).then(
          (saved) => {
            kept = saved === "saved";
            log(kept ? `saved the edits of ${request.command} #${request.ticket} for its next run` : `${request.command} #${request.ticket} left no edits to save`);
          },
          (err: unknown) => log(`could not save the edits of ${request.command} #${request.ticket}: ${err instanceof WorktreeError ? err.message : describeUnexpected(err)}`),
        );
      }
      if (savedKey !== undefined && outcome === "done") {
        await discardWork(project.workdir, savedKey).catch((err: unknown) => {
          log(`could not remove the saved edits of ${request.command} #${request.ticket}: ${describeUnexpected(err)}`);
        });
      }
      if (outcome !== "question" && outcome !== "failed") {
        await removeWorktree(project.workdir, request.ticket, baseEnv, log).catch((err: unknown) => {
          log(`could not remove the worktree: ${err instanceof Error ? err.message : "unexpected error"}`);
        });
      }
      return kept;
    };

    // The project's `setup` commands (#76), for the steps that write code. They and Claude share the run's time.
    let deadline: number | undefined;
    if (RUNS_SETUP[request.command] && project.setup.length > 0) {
      deadline = now() + timeoutMs;
      const setup = await runSetup({
        commands: project.setup,
        cwd: worktree.path,
        baseEnv,
        deadline,
        now,
        graceMs,
        signal,
        // Output is kept with its line breaks. `log` takes the control characters out.
        redactText: (text) => redact(text, [token]),
        ...(hooks.onProcess === undefined ? {} : { onProcess: hooks.onProcess }),
        log,
      });
      if (setup.kind !== "ok") {
        const ended = describeSetup(request.command, request.ticket, setup);
        log(ended.line);
        await cleanUp(ended.outcome);
        return finish(ended.outcome, undefined, null, ended.failureCode);
      }
    }

    // The edits an earlier run of this step left (#77) go on after setup, not before: a saved change to `package.json`
    // without its lockfile would fail `pnpm install --frozen-lockfile` on every restart, before Claude could mend it, and
    // setup shouldn't run code nobody has reviewed.
    if (savedKey !== undefined) {
      // Note what setup left before the edits go on, so a later save leaves it out (#93). Without a note the run still works:
      // the save then holds setup's changes too, as it did before.
      if (project.setup.length > 0) {
        afterSetup = await snapshotSetup(worktree, baseEnv).catch((err: unknown) => {
          log(`could not note what the setup commands of ${request.command} #${request.ticket} changed: ${err instanceof WorktreeError ? err.message : describeUnexpected(err)}`);
          return undefined;
        });
      }
      try {
        restored = await restoreWork(project.workdir, worktree, savedKey, baseEnv);
        older = await copyOlder(project.workdir, worktree, savedKey);
      } catch (err) {
        log(`could not restore the saved edits of ${request.command} #${request.ticket}: ${err instanceof WorktreeError ? err.message : describeUnexpected(err)}`);
        await cleanUp("failed");
        return finish("failed", undefined, null, "workspace");
      }
      if (restored === "restored") log(`restored the saved edits of ${request.command} #${request.ticket}`);
      if (restored === "conflict") {
        log(`the saved edits of ${request.command} #${request.ticket} didn't apply to the fresh copy; the run is told to redo them by hand from a patch`);
      }
      if (older) {
        log(`${request.command} #${request.ticket} has older saved edits that never applied; the run is told to read them from a patch`);
      }
    }

    let claudeTimeoutMs = timeoutMs;
    if (deadline !== undefined) {
      claudeTimeoutMs = deadline - now();
      if (claudeTimeoutMs <= 0) {
        log(`${request.command} #${request.ticket} ran out of time while its setup commands were running`);
        await cleanUp("timeout");
        return finish("timeout");
      }
    }

    // A project with a `preview` block tells its `pickup` and `build` runs so (#96), in a file the run reads as data. One without
    // writes nothing. A write that fails is logged and the run goes on: the hint is a help, not a requirement.
    await writePreviewHint(worktree.path, request.command, project.preview).catch((err: unknown) => {
      log(`could not write the preview hint for ${request.command} #${request.ticket}: ${describeUnexpected(err)}`);
    });

    // A `pickup` is shown the project's rules, so its plan can name a command the build would be refused (#103). A write that
    // fails is logged by code only, never the rules, and the run goes on: the plan then says the check was skipped.
    await writeAllowedToolsHint(worktree.path, request.command, project.allowedTools, deniedToolsFor("build")).catch((err: unknown) => {
      log(`could not write the allowed tools for ${request.command} #${request.ticket}: ${describeUnexpected(err)}`);
    });

    const args = [
      "-p",
      // A review's helper can't be reached by `--model`, so a project's `models.review` goes in the prompt (#119). Only a review's.
      // The review cap goes in the prompt of the two steps whose instructions use it, the default included (#121).
      promptFor(
        {
          ...request,
          reviewModel: request.command === "review" ? project.models?.review : undefined,
          reviewCap: request.command === "review" || request.command === "fix" ? project.limits.maxPrRounds : undefined,
        },
        restored === "none" ? undefined : restored,
        older,
      ),
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "dontAsk",
      "--permission-prompts",
      "none",
      // Always passed (#119): the command files no longer name a model, and `--model` loses to one that does.
      "--model",
      startModelFor(project, request.command),
      ...(request.resumeSessionId === undefined ? [] : ["--resume", request.resumeSessionId]),
      "--disallowedTools",
      ...deniedToolsFor(request.command),
      "--allowedTools",
      ...project.allowedTools.map((rule) => rule.trim()),
    ];

    const exit = await execute({
      bin: this.#options.claudeBin ?? "claude",
      args,
      cwd: worktree.path,
      env,
      repo: project.repo,
      timeoutMs: claudeTimeoutMs,
      graceMs,
      signal,
      redactText,
      ...(hooks.onProcess === undefined ? {} : { onProcess: hooks.onProcess }),
      log,
    });

    // Each call the run was refused (#104), once, for whoever has to add the rule. The command is the run's own text: it goes
    // through `log`, which removes the token, and nowhere else. A command this step is always denied says so (#145), since
    // an allow rule can't help it. The note goes before the command, so the run's text can't pass for it. A command of
    // more than one part is matched as one text, so its note doesn't say which part, or that any part, is always denied.
    for (const refusal of exit.summary.refusals) {
      const command = refusal.tool === "Bash" ? refusal.command?.trim() : undefined;
      const denied = command === undefined ? undefined : matchingBashRule(deniedToolsFor(request.command), command);
      let note = "";
      if (command !== undefined && denied !== undefined) {
        note = isSingleCommand(command)
          ? ` (always denied by ${denied}; an allow rule can't change that)`
          : ` (matches the deny rule ${denied} only as one text of several parts; check each part)`;
      }
      log(`${request.command} #${request.ticket} was refused ${refusal.tool}${note}${refusal.command === undefined ? "" : `: ${refusal.command}`}`);
    }

    let outcome: RunResult["outcome"];
    let marker: Marker | null = null;
    let failureCode: FailureCode | undefined;
    if (exit.stopped !== undefined) {
      outcome = exit.stopped;
      // Stopped as `failed` only when the run's process couldn't be recorded: it never got to finish.
      if (outcome === "failed") failureCode = whyFailed(exit, false);
    } else {
      ({ outcome, marker, failureCode } = classify(request.command, exit));
    }
    if (outcome === "failed") {
      const detail = exit.spawnError ?? (exit.stderrTail.trim() === "" ? undefined : exit.stderrTail.trim());
      log(`${request.command} #${request.ticket} failed${exit.code === null ? "" : ` (exit ${exit.code})`}${detail === undefined ? "" : `: ${detail}`}`);
    }

    const editsKept = await cleanUp(outcome, { failureCode });
    return finish(outcome, exit.summary, marker, failureCode, editsKept);
  }

  #checkRequest(request: RunRequest): void {
    if (process.platform === "win32") throw new RunnerConfigError("LocalRunner needs process groups, which Windows doesn't have");
    if (!Number.isSafeInteger(request.ticket) || request.ticket <= 0) throw new RunnerConfigError("ticket must be a positive integer");
    const needsPr = request.command === "review" || request.command === "fix" || request.command === "sync";
    if (needsPr && (request.pr === undefined || !Number.isSafeInteger(request.pr) || request.pr <= 0)) {
      throw new RunnerConfigError(`${request.command} needs a PR number`);
    }
    const onExisting = request.command === "fix" || request.command === "sync";
    if (onExisting ? request.branch.kind !== "existing" : request.branch.kind !== "new") {
      throw new RunnerConfigError(onExisting ? `${request.command} works on the PR's existing head branch` : `${request.command} starts on a new branch`);
    }
    if (request.resumeSessionId !== undefined && !SESSION_ID.test(request.resumeSessionId)) {
      throw new RunnerConfigError("resumeSessionId isn't a session ID");
    }
    const answers = request.answerCommentIds ?? [];
    if (!areCommentIds(answers)) throw new RunnerConfigError("answerCommentIds must be positive integers");
    if (answers.length > 0 && request.command === "review") throw new RunnerConfigError("a review is never given an answer to read");
  }
}

interface Execution {
  /** Why the run was stopped, if it was. `failed`: its process couldn't be recorded (#64). */
  stopped?: "timeout" | "cancelled" | "failed";
  code: number | null;
  spawnError?: string;
  stderrTail: string;
  summary: StreamSummary;
}

interface ExecuteOptions {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  repo: string;
  timeoutMs: number;
  graceMs: number;
  signal: AbortSignal;
  redactText: (text: string) => string;
  onProcess?: (process: ProcessRef) => Promise<void>;
  log: (message: string) => void;
}

/** Runs Claude as its own process group (see `runChild`) and reads its stream. */
async function execute(options: ExecuteOptions): Promise<Execution> {
  const reader = new StreamReader(options.repo);
  let stderrTail = "";
  const exit = await runChild({
    bin: options.bin,
    args: options.args,
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs,
    graceMs: options.graceMs,
    signal: options.signal,
    redactText: options.redactText,
    onStdout: (chunk) => reader.write(chunk),
    onStderr: (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL);
    },
    ...(options.onProcess === undefined ? {} : { onProcess: options.onProcess }),
    log: options.log,
  });
  return {
    ...(exit.stopped === undefined ? {} : { stopped: exit.stopped }),
    code: exit.code,
    ...(exit.spawnError === undefined ? {} : { spawnError: exit.spawnError }),
    stderrTail: options.redactText(stderrTail),
    summary: reader.end(),
  };
}

/**
 * How a run that ended during setup (#76) is reported: how it ended, the line for the log, and the failure code. The line
 * names the command and shows what it printed; `log` removes the token from it. A process that couldn't be recorded is a
 * failed run with no code, as for Claude (#64): the command did nothing wrong.
 */
function describeSetup(
  command: RunnerCommand,
  ticket: number,
  setup: Exclude<SetupResult, { kind: "ok" }>,
): { outcome: "failed" | "timeout" | "cancelled"; line: string; failureCode?: FailureCode } {
  const step = `${command} #${ticket}`;
  const which = `setup command ${setup.position} of ${setup.total}: ${setup.command}`;
  const shown = (name: string, text: string): string => (text.trim() === "" ? "" : `\n${name}: ${text.trim()}`);
  if (setup.kind === "stopped") {
    const outcome = setup.reason === "timeout" ? "timeout" : "cancelled";
    const what = outcome === "timeout" ? "ran out of time during" : "was stopped during";
    return { outcome, line: `${step} ${what} ${which}${shown("stdout", setup.stdout)}${shown("stderr", setup.stderr)}` };
  }
  const how =
    setup.reason !== undefined ? `couldn't start (${setup.reason})` : setup.code === null ? "was ended by a signal" : `failed (exit ${setup.code})`;
  const line = `${step}: ${which} ${how}; Claude Code was not started${shown("stdout", setup.stdout)}${shown("stderr", setup.stderr)}`;
  return setup.unrecorded === true
    ? { outcome: "failed", line: `${step}: could not record the process of ${which}` }
    : { outcome: "failed", line, failureCode: "setup-command" };
}

/** The key under which a step's saved edits are kept (#77), or `undefined` for a step that keeps none. */
function savedKeyFor(request: RunRequest): SavedKey | undefined {
  if (!KEEPS_EDITS[request.command]) return undefined;
  if (request.command === "fix") return request.pr === undefined ? undefined : { ticket: request.ticket, command: "fix", pr: request.pr };
  if (request.command === "build") return { ticket: request.ticket, command: "build" };
  return undefined;
}

/** A system error's code (`ENOSPC`), for the log line, when an error isn't one of the worktree's own. Never its message. */
function describeUnexpected(err: unknown): string {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,30}$/.test(code) ? `unexpected error (${code})` : "unexpected error";
}

/**
 * Why a run that started ended `failed` (#74), first match wins: Claude Code couldn't be started; it said it hit a usage
 * limit (a yes or no, the text goes no further); it ended cleanly but without the marker that says what it produced; or
 * it stopped with an error or without a final result.
 */
function whyFailed(exit: Execution, clean: boolean): FailureCode {
  if (exit.spawnError !== undefined) return "could-not-start";
  if (usageLimitHit(exit.summary.resultText)) return "usage-limit";
  return clean ? "no-result" : "crashed";
}

type Classified = { outcome: RunResult["outcome"]; marker: Marker | null; failureCode?: FailureCode };

/**
 * Decides how a run that wasn't stopped ended, from its exit and what it printed. A run that was refused a tool call and
 * didn't end `done` is `failed` with `tool-refused` (#104), whatever marker it printed: a question about a refusal can't be
 * answered by a comment, so it would only come back. The two reasons that are about the run as a whole come first: Claude
 * Code couldn't be started, and a usage limit, where waiting is the fix. A run that was refused something and still ended
 * `done` stays `done`.
 *
 * One question stays a question (#165): a `pickup` that exited cleanly with `result=question`. `pickup.md` forbids that
 * marker for a question about a refused command, so the marker says the question is about something else. `blocked` is
 * not part of this, and neither is any other command.
 */
function classify(command: RunRequest["command"], exit: Execution): Classified {
  const ended = classifyEnding(command, exit);
  if (ended.outcome === "done" || exit.summary.refusals.length === 0) return ended;
  // `outcome` is `question` only for a clean exit; the marker's value keeps `blocked` out.
  if (command === "pickup" && ended.outcome === "question" && ended.marker?.kind === "result" && ended.marker.value === "question") return ended;
  if (ended.failureCode === "could-not-start" || ended.failureCode === "usage-limit") return ended;
  return { outcome: "failed", marker: ended.marker, failureCode: "tool-refused" };
}

/** How a run that wasn't stopped ended, leaving refusals out of it. */
function classifyEnding(command: RunRequest["command"], exit: Execution): Classified {
  const marker = parseMarkers(exit.summary.resultText).at(-1) ?? null;
  const clean = exit.code === 0 && exit.spawnError === undefined && exit.summary.finished && !exit.summary.isError;
  if (!clean) return { outcome: "failed", marker, failureCode: whyFailed(exit, false) };
  if (marker?.kind === "result" && (marker.value === "question" || marker.value === "blocked")) {
    return { outcome: "question", marker };
  }
  const missing = { outcome: "failed", marker, failureCode: whyFailed(exit, true) } as const;
  switch (command) {
    case "pickup":
      return marker?.kind === "plan" ? { outcome: "done", marker } : missing;
    case "build":
      return marker?.kind === "result" && marker.value === "pr" ? { outcome: "done", marker } : missing;
    case "review":
    case "fix":
    case "sync":
      return { outcome: "done", marker };
  }
}
