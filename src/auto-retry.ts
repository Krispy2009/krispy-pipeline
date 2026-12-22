/**
 * The one try the launcher makes by itself after a failure that may pass on a second go (#110, ADR 0014). Constants, not
 * settings, like the usage-limit wait.
 */

import type { FailureCode } from "./state.js";

/** How long the launcher waits before the second try. A launcher that restarts meanwhile doesn't wait again. */
export const AUTO_RETRY_WAIT_MS = 2 * 60_000;

/** A dropped connection, a crash, or a run that ended without saying what it made. Every other code needs a person. */
const RETRIED: ReadonlySet<FailureCode> = new Set(["workspace", "crashed", "no-result"]);

export function mayPassOnRetry(code: FailureCode | undefined): boolean {
  return code !== undefined && RETRIED.has(code);
}
