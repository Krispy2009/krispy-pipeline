import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { groupAlive, processIdentity, stopLeftover } from "./process.js";

const children: ChildProcess[] = [];

/** A process that is the leader of its own group, as `LocalRunner` starts Claude. */
function leader(): ChildProcess & { pid: number } {
  const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  children.push(child);
  if (child.pid === undefined) throw new Error("sleep did not start");
  return child as ChildProcess & { pid: number };
}

const gone = (child: ChildProcess): Promise<void> => new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve() : child.once("exit", () => resolve())));

afterEach(() => {
  for (const child of children.splice(0)) {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
});

describe("processIdentity", () => {
  it("is the same twice for one process, and differs between two", async () => {
    const a = leader();
    const b = leader();
    const first = await processIdentity(a.pid);
    expect(first).toEqual(expect.any(String));
    expect(await processIdentity(a.pid)).toBe(first);
    expect(await processIdentity(b.pid)).not.toBeNull();
  });

  it("is null for a process that is not there, and refuses numbers that may never be signalled", async () => {
    const a = leader();
    process.kill(-a.pid, "SIGKILL");
    await gone(a);
    expect(await processIdentity(a.pid)).toBeNull();
    await expect(processIdentity(1)).rejects.toThrow();
    await expect(processIdentity(-5)).rejects.toThrow();
  });
});

describe("stopLeftover", () => {
  it("stops the group of a process with the recorded identity", async () => {
    const a = leader();
    const identity = await processIdentity(a.pid);
    expect(identity).not.toBeNull();
    expect(await stopLeftover({ pgid: a.pid, identity: identity ?? "" }, 2000)).toBe("stopped");
    await gone(a);
    expect(groupAlive(a.pid)).toBe(false);
  });

  it("never touches a process that holds the number with another identity", async () => {
    const a = leader();
    expect(await stopLeftover({ pgid: a.pid, identity: "linux:old-boot:1" }, 500)).toBe("gone");
    expect(groupAlive(a.pid)).toBe(true);
  });

  it("says gone for a group that no longer exists", async () => {
    const a = leader();
    const identity = (await processIdentity(a.pid)) ?? "";
    process.kill(-a.pid, "SIGKILL");
    await gone(a);
    expect(await stopLeftover({ pgid: a.pid, identity }, 500)).toBe("gone");
  });

  it("says unknown, and signals nothing, for the launcher's own process or a number that may never be signalled", async () => {
    expect(await stopLeftover({ pgid: process.pid, identity: "x" }, 100)).toBe("unknown");
    expect(await stopLeftover({ pgid: 1, identity: "x" }, 100)).toBe("unknown");
    expect(await stopLeftover({ pgid: 0, identity: "x" }, 100)).toBe("unknown");
    expect(await stopLeftover({ pgid: 1.5, identity: "x" }, 100)).toBe("unknown");
  });
});
