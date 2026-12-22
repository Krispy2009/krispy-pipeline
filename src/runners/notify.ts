import { scrubbedEnv } from "../github/token.js";
import { redactSecrets, type Logger } from "../log.js";
import type { Notification, Notifier } from "../notify.js";
import { runChild } from "./child.js";

/**
 * The `notify` command of `launcher.yaml` (#115), run with `/bin/sh -c` and stdin closed. It gets the launcher's
 * environment without any variable that carries or points at a GitHub token (`scrubbedEnv`), as `setup` does, plus four
 * `KRISPY_*` variables. That keeps the token out of the environment, no more: the command runs as the launcher's user.
 *
 * It is tried once. Its text and its output are never logged, because either may hold the secret it sends with.
 */

/** How long a command may run before its whole process group is stopped. */
export const NOTIFY_LIMIT_MS = 10_000;
/** Between SIGTERM and SIGKILL for a command that ran past the limit. */
export const NOTIFY_GRACE_MS = 1_000;

export interface CommandNotifierOptions {
  command: string;
  /** The environment the launcher runs with, before token variables are removed. */
  env: NodeJS.ProcessEnv;
  log: Logger;
  limitMs?: number;
  graceMs?: number;
}

export class CommandNotifier implements Notifier {
  readonly #options: CommandNotifierOptions;

  constructor(options: CommandNotifierOptions) {
    this.#options = options;
  }

  async notify({ kind, repo, number, url }: Notification): Promise<void> {
    const { command, env, log, limitMs = NOTIFY_LIMIT_MS, graceMs = NOTIFY_GRACE_MS } = this.#options;
    const where = { kind, repo, number };
    try {
      const exit = await runChild({
        bin: "/bin/sh",
        args: ["-c", command],
        cwd: process.cwd(),
        env: { ...scrubbedEnv(env), KRISPY_KIND: kind, KRISPY_REPO: repo, KRISPY_NUMBER: String(number), KRISPY_URL: url },
        timeoutMs: limitMs,
        graceMs,
        signal: new AbortController().signal,
        redactText: (text) => redactSecrets(text),
        log: (message) => log.warn(`notify: ${message}`, where),
      });
      if (exit.stopped === "timeout") log.warn("the notify command timed out and was stopped", where);
      else if (exit.spawnError !== undefined) log.warn("the notify command couldn't be started", where);
      else if (exit.code !== 0) log.warn("the notify command failed", { ...where, exit: exit.code, signal: exit.signal ?? undefined });
    } catch {
      // The error isn't logged: it can quote the command.
      log.warn("the notify command couldn't be run", where);
    }
  }
}
