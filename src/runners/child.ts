import { spawn } from "node:child_process";
import type { ProcessRef } from "../state.js";
import { processIdentity } from "./process.js";

/**
 * Running one child process for a run: its own process group, a time limit, an abort, and a record of the process for a
 * restart (#64). `LocalRunner` uses it for Claude and for each `setup` command (#76), so both are stopped the same way.
 */

export type StopReason = "timeout" | "cancelled" | "failed";

export interface ChildExit {
  /** Why the child was stopped, if it was. `failed`: its process couldn't be recorded (#64). */
  stopped?: StopReason;
  /** The exit code, or `null` when it was ended by a signal or never started. */
  code: number | null;
  /** The signal that ended it, when one did. */
  signal: NodeJS.Signals | null;
  /** The reason it couldn't be started, already passed through `redactText`. */
  spawnError?: string;
}

export interface ChildOptions {
  bin: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  graceMs: number;
  signal: AbortSignal;
  /** Applied to anything that came from the child or the system before it is returned. */
  redactText: (text: string) => string;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  onProcess?: (process: ProcessRef) => Promise<void>;
  log: (message: string) => void;
}

export function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
}

/** Starts the child as its own process group leader and waits for it. Stops the whole group on timeout or abort. */
export function runChild(options: ChildOptions): Promise<ChildExit> {
  return new Promise((resolve) => {
    let spawnError: string | undefined;
    let stopped: ChildExit["stopped"];
    let code: number | null = null;
    let endedBy: NodeJS.Signals | null = null;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let closeTimer: NodeJS.Timeout | undefined;

    const child = spawn(options.bin, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pid = child.pid;

    const stop = (reason: StopReason): void => {
      if (stopped !== undefined || settled) return;
      stopped = reason;
      killGroup(pid, "SIGTERM");
      killTimer = setTimeout(() => killGroup(pid, "SIGKILL"), options.graceMs);
    };
    const timer = setTimeout(() => stop("timeout"), Math.max(0, options.timeoutMs));
    const onAbort = (): void => stop("cancelled");
    options.signal.addEventListener("abort", onAbort, { once: true });
    if (options.signal.aborted) onAbort();

    // Tells the caller which process this is, so a restart can find it (#64). A process that is already gone has nothing
    // to find. One that can't be recorded is stopped: a restart couldn't tell that it is still running.
    const reporting: Promise<void> =
      options.onProcess === undefined || pid === undefined
        ? Promise.resolve()
        : (async (): Promise<void> => {
            try {
              const identity = await processIdentity(pid);
              if (identity !== null) await options.onProcess?.({ pgid: pid, identity });
            } catch (err) {
              options.log(`could not record the run's process: ${err instanceof Error ? err.message : "unexpected error"}`);
              stop("failed");
            }
          })();

    const settle = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearTimeout(closeTimer);
      options.signal.removeEventListener("abort", onAbort);
      // Anything the child left behind in its group is stopped with it.
      killGroup(pid, "SIGKILL");
      const finished: ChildExit = {
        ...(stopped === undefined ? {} : { stopped }),
        code,
        signal: endedBy,
        ...(spawnError === undefined ? {} : { spawnError }),
      };
      // Not before the process is recorded, so the caller never sees the child end with a record still being written.
      void reporting.then(() => resolve(finished));
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => options.onStdout?.(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => options.onStderr?.(chunk));
    child.once("error", (err) => {
      spawnError = options.redactText(err.message);
      if (pid === undefined) settle();
    });
    child.once("exit", (exitCode, exitSignal) => {
      code = exitCode;
      endedBy = exitSignal;
      // The leader is gone, so whatever is left in its group is stray. Without this, a stray holding the output pipe
      // open would keep `close` from firing.
      killGroup(pid, "SIGKILL");
      // A stray that left the group (`setsid`) isn't reached by that, and while it holds a pipe `close` never fires, so the
      // run would never settle, whatever its time limit. Give `close` a moment to deliver the last output, then close
      // the pipes ourselves and settle with the recorded exit. Such a stray is not stopped.
      closeTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        settle();
      }, options.graceMs);
    });
    child.once("close", settle);
  });
}
