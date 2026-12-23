import { scrubbedEnv } from "../github/token.js";
import type { ProcessRef } from "../state.js";
import { runChild, type ChildExit, type StopReason } from "./child.js";

/**
 * A project's `setup` commands (#76): install packages, start the database, migrate. The launcher runs them, in order,
 * in the run's worktree, before Claude starts. They don't go through `allowedTools`, because the project's own config
 * wrote them and no GitHub text is ever part of one.
 *
 * Environment: the launcher's own, without any variable that carries or points at a GitHub token (`scrubbedEnv`), plus
 * `SLOT`. That keeps the token out of the environment, no more: a command still runs as the launcher's user and could ask
 * `gh` for it.
 */

/** The value of `SLOT`. The queue runs one write job per project at a time (#174), so every run of a project that uses `setup` can share one set of containers. */
export const SETUP_SLOT = "1";
/** How much of a command's output is kept for the log, for stdout and for stderr each. */
export const OUTPUT_TAIL = 4096;

export type SetupResult =
  | { kind: "ok" }
  /** A command exited nonzero, was ended by a signal, or its shell couldn't start. Later commands didn't run. */
  | { kind: "failed"; command: string; position: number; total: number; code: number | null; stdout: string; stderr: string; reason?: string; unrecorded?: true }
  /** The run's time ran out, or it was aborted, while setup was going. */
  | { kind: "stopped"; reason: StopReason; command: string; position: number; total: number; stdout: string; stderr: string };

export interface SetupOptions {
  commands: readonly string[];
  cwd: string;
  /** The environment the launcher runs with, before token variables are removed. */
  baseEnv: NodeJS.ProcessEnv;
  /** Milliseconds since the epoch at which the run's time is up. Every command, and Claude after them, shares it. */
  deadline: number;
  now: () => number;
  graceMs: number;
  signal: AbortSignal;
  /** Removes the token and control characters from anything that came from a command. */
  redactText: (text: string) => string;
  onProcess?: (process: ProcessRef) => Promise<void>;
  log: (message: string) => void;
}

/** Appends `chunk` to a kept tail. Redacted before it is cut, so a token split by a chunk or by the cut leaves no part. */
function keep(tail: string, chunk: string, redactText: (text: string) => string): string {
  return redactText(tail + chunk).slice(-OUTPUT_TAIL);
}

export interface ShellOptions {
  command: string;
  cwd: string;
  /** The whole environment the command gets. The caller removes the token from it. */
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  graceMs: number;
  signal: AbortSignal;
  redactText: (text: string) => string;
  onProcess?: (process: ProcessRef) => Promise<void>;
  log: (message: string) => void;
}

/** Runs one command with `/bin/sh -c` and keeps the redacted tail of what it printed. */
export async function runShellCommand(options: ShellOptions): Promise<{ exit: ChildExit; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const exit = await runChild({
    bin: "/bin/sh",
    args: ["-c", options.command],
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs,
    graceMs: options.graceMs,
    signal: options.signal,
    redactText: options.redactText,
    onStdout: (chunk) => {
      stdout = keep(stdout, chunk, options.redactText);
    },
    onStderr: (chunk) => {
      stderr = keep(stderr, chunk, options.redactText);
    },
    ...(options.onProcess === undefined ? {} : { onProcess: options.onProcess }),
    log: options.log,
  });
  return { exit, stdout, stderr };
}

/** Runs the commands one after another and stops at the first that doesn't succeed. */
export async function runSetup(options: SetupOptions): Promise<SetupResult> {
  const env = { ...scrubbedEnv(options.baseEnv), SLOT: SETUP_SLOT };
  const total = options.commands.length;
  for (const [index, command] of options.commands.entries()) {
    const position = index + 1;
    const left = options.deadline - options.now();
    if (options.signal.aborted) return { kind: "stopped", reason: "cancelled", command, position, total, stdout: "", stderr: "" };
    if (left <= 0) return { kind: "stopped", reason: "timeout", command, position, total, stdout: "", stderr: "" };

    const { exit, stdout, stderr } = await runShellCommand({
      command,
      cwd: options.cwd,
      env,
      timeoutMs: left,
      graceMs: options.graceMs,
      signal: options.signal,
      redactText: options.redactText,
      ...(options.onProcess === undefined ? {} : { onProcess: options.onProcess }),
      log: options.log,
    });
    if (exit.stopped === "timeout" || exit.stopped === "cancelled") {
      return { kind: "stopped", reason: exit.stopped, command, position, total, stdout, stderr };
    }
    if (exit.stopped !== undefined || exit.code !== 0 || exit.spawnError !== undefined) {
      return {
        kind: "failed",
        command,
        position,
        total,
        code: exit.code,
        stdout,
        stderr,
        ...(exit.spawnError === undefined ? {} : { reason: exit.spawnError }),
        // `stopped: failed` means the process couldn't be recorded (#64), not that the command went wrong.
        ...(exit.stopped === "failed" ? { unrecorded: true } : {}),
      };
    }
  }
  return { kind: "ok" };
}
