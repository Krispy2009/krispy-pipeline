import { runChild } from "../runners/child.js";

/**
 * Runs one program for the preview (#96) and collects what it printed. One seam, so tests give a fake and nothing in the
 * preview needs Expo, a browser or the network. The real one is `runChild`: its own process group, a time limit, and the
 * group stopped when it ends.
 */

export interface ExecOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface ExecResult {
  /** `null` when it never started or was ended by a signal. */
  code: number | null;
  /** Kept to a cap, with the secrets given to `createExec` removed. */
  stdout: string;
  stderr: string;
  stopped?: "timeout" | "cancelled" | "failed";
}

export type Exec = (bin: string, args: readonly string[], options: ExecOptions) => Promise<ExecResult>;

const KEEP = 1 << 20;

/** An `Exec` on real processes. `redactText` is applied to everything that comes back, so a token printed by a tool never leaves. */
export function createExec(redactText: (text: string) => string, log: (message: string) => void = () => undefined): Exec {
  return async (bin, args, options) => {
    let stdout = "";
    let stderr = "";
    const exit = await runChild({
      bin,
      args,
      cwd: options.cwd,
      env: options.env,
      timeoutMs: options.timeoutMs,
      graceMs: 5000,
      signal: options.signal,
      redactText,
      onStdout: (chunk) => {
        stdout = (stdout + chunk).slice(-KEEP);
      },
      onStderr: (chunk) => {
        stderr = (stderr + chunk).slice(-KEEP);
      },
      log,
    });
    return {
      code: exit.code,
      // Redacted after the cut is made on the whole text, so a secret split across two chunks is still found.
      stdout: redactText(stdout),
      stderr: redactText(stderr),
      ...(exit.stopped === undefined ? {} : { stopped: exit.stopped }),
    };
  };
}
