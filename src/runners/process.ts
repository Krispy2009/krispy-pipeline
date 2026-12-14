import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import type { LeftoverResult } from "../runner.js";
import type { ProcessRef } from "../state.js";

const execFileAsync = promisify(execFile);

/**
 * Finding and stopping a Claude process an earlier launcher left behind (#64).
 *
 * `LocalRunner` starts Claude as the leader of its own process group, so the group ID is the leader's process ID. A
 * process ID is reused once its process is gone, so a number alone can never be trusted: after a restart the same number
 * may belong to anything. What is kept with it is an identity, a value that differs between two processes that held the
 * number at different times:
 * - Linux: the boot ID and the process's start time (`/proc/<pid>/stat`, field 22, in clock ticks since boot). A different
 *   boot, or a different start time, is a different process.
 * - Elsewhere: the start time `ps` prints, to the second.
 * Only a process with the recorded identity is ever signalled.
 */

export class IdentityError extends Error {
  override name = "IdentityError";
}

const POLL_MS = 50;
const KILL_WAIT_MS = 2000;

/** The identity of the process `pid`, `null` when there is no such process, or throws `IdentityError` when it can't be read. */
export async function processIdentity(pid: number): Promise<string | null> {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new IdentityError("not a process ID that may be signalled");
  return process.platform === "linux" ? linuxIdentity(pid) : psIdentity(pid);
}

async function linuxIdentity(pid: number): Promise<string | null> {
  let stat: string;
  try {
    stat = await readFile(`/proc/${pid}/stat`, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return null;
    throw new IdentityError("could not read the process's start time");
  }
  // The command name sits in brackets and may hold spaces or brackets, so fields are counted from the last one.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const state = fields[0];
  const started = fields[19];
  if (state === undefined || started === undefined || !/^\d+$/.test(started)) throw new IdentityError("could not read the process's start time");
  // A zombie has exited and only waits to be collected.
  if (state === "Z" || state === "X") return null;
  let boot: string;
  try {
    boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  } catch {
    throw new IdentityError("could not read the boot ID");
  }
  if (boot === "") throw new IdentityError("could not read the boot ID");
  return `linux:${boot}:${started}`;
}

async function psIdentity(pid: number): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", LC_ALL: "C" },
    });
    const started = stdout.trim();
    return started === "" ? null : `ps:${started}`;
  } catch (err) {
    // `ps -p` exits 1 when there is no such process.
    if ((err as { code?: unknown }).code === 1) return null;
    throw new IdentityError("could not read the process's start time");
  }
}

/** True while any process is left in group `pgid`. A group that exists but can't be signalled counts as alive. */
export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // The group is already gone.
  }
}

async function until(done: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() >= end) return false;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return true;
}

/**
 * Stops the run `ref` names, if it is still there. Never signals a process that doesn't have the recorded identity,
 * and never the launcher's own. `graceMs` is how long the group gets to exit after SIGTERM before SIGKILL.
 */
export async function stopLeftover(ref: ProcessRef, graceMs: number): Promise<LeftoverResult> {
  if (!Number.isSafeInteger(ref.pgid) || ref.pgid <= 1 || ref.pgid === process.pid) return "unknown";
  let current: string | null;
  try {
    current = await processIdentity(ref.pgid);
  } catch {
    return "unknown";
  }
  if (current === null) {
    // The leader is gone. Its group can outlive it, and then there is no way to say that what is left is ours.
    return groupAlive(ref.pgid) ? "unknown" : "gone";
  }
  // Another process holds the number. While a group named by it exists, no other process can be given it, so the group
  // we were asked about is already gone, and this one isn't ours to touch.
  if (current !== ref.identity) return "gone";

  signalGroup(ref.pgid, "SIGTERM");
  if (await until(() => !groupAlive(ref.pgid), graceMs)) return "stopped";
  signalGroup(ref.pgid, "SIGKILL");
  return (await until(() => !groupAlive(ref.pgid), KILL_WAIT_MS)) ? "stopped" : "unknown";
}
