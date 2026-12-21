/**
 * How long the launcher waits after Claude Code hits its usage limit (#109). The reset time is in the run's own message,
 * which is untrusted and never read, so the wait is a fixed guess that doubles each time the limit is hit again, up to a
 * cap, and starts over once a run doesn't hit it. These are constants, not settings.
 */

export const FIRST_WAIT_MS = 30 * 60_000;
export const MAX_WAIT_MS = 4 * 60 * 60_000;

/** The wait for the pause after `hits` earlier ones in a row: 30 min, 1 h, 2 h, then 4 h. */
export function waitFor(hits: number): number {
  const level = Math.max(0, Math.floor(hits));
  return Math.min(FIRST_WAIT_MS * 2 ** Math.min(level, 20), MAX_WAIT_MS);
}
