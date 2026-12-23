import { z } from "zod";
import type { Exec } from "./exec.js";

/**
 * The EAS side of a preview (#96). `EasClient` has ONE method, `publishUpdate`: there is no way to start a build through it,
 * and a test pins that. The real client runs the project's own `eas` binary (an absolute path from the private config) with
 * the Expo token in that one process's environment, nowhere else, and never in an argument.
 *
 * The flags and the `group` field of the JSON `eas update` prints were first written from memory, then compared (#99) with
 * the source of `expo/eas-cli` on its default branch, not with a run of an installed `eas`: the manual trial is still what
 * checks them. They are confined to this file. A project with two platforms calls this once per platform (#99), because
 * `eas` sends all platforms of one call in a single publish, so one bad platform would lose both.
 */

export interface PublishInput {
  /** The EAS Update branch, `pr-<number>`. */
  branch: string;
  platform: "ios" | "android";
  /** The staging folder `eas update` runs in: the exported bundle and static config only, no project code (see `local.ts`). */
  cwd: string;
  /** A fixed message, with the head's short SHA. */
  message: string;
  token: string;
  signal: AbortSignal;
  timeoutMs: number;
}

export interface PublishedUpdate {
  /** The update group ID, a UUID read from `eas update`'s JSON and checked. */
  groupId: string;
}

export interface EasClient {
  publishUpdate(input: PublishInput): Promise<PublishedUpdate>;
}

/** Thrown when publishing failed. The message is fixed text; nothing `eas` printed is in it. */
export class PublishError extends Error {
  override name = "PublishError";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const groupId = z.string().regex(UUID);
/** `eas update --json` prints an array of updates, one per platform, each with the shared `group`. */
const outputSchema = z.union([
  z.array(z.looseObject({ group: groupId })).min(1),
  z.looseObject({ group: groupId }),
]);

/** The update group in what `eas update --json` printed, or `undefined` when it isn't there as a UUID. */
export function parsePublished(stdout: string): PublishedUpdate | undefined {
  // The CLI may print progress lines before the JSON: take the JSON from the first `[` or `{`.
  const start = stdout.search(/[[{]/);
  if (start < 0) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(stdout.slice(start));
  } catch {
    return undefined;
  }
  const parsed = outputSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const first = Array.isArray(parsed.data) ? parsed.data[0] : parsed.data;
  return first === undefined ? undefined : { groupId: first.group };
}

/** The link to an update on expo.dev, built from the project's own account and slug and a checked group ID, never from output. */
export function updateLink(account: string, project: string, group: string): string {
  return `https://expo.dev/accounts/${encodeURIComponent(account)}/projects/${encodeURIComponent(project)}/updates/${encodeURIComponent(group)}`;
}

/** An `EasClient` that runs `eas update` with the binary at `bin`. */
export function createEasClient(bin: string, exec: Exec, baseEnv: NodeJS.ProcessEnv): EasClient {
  return {
    async publishUpdate(input) {
      const args = [
        "update",
        "--branch",
        input.branch,
        "--message",
        input.message,
        "--platform",
        input.platform,
        // Publish the bundle `local.ts` already exported: without these `eas` bundles again in the staging folder, which has no app.
        "--skip-bundler",
        "--input-dir",
        "dist",
        "--non-interactive",
        "--json",
      ];
      const result = await exec(bin, args, {
        cwd: input.cwd,
        // The staging folder is not a git repo, and `eas` would stop to ask to make one (EAS_NO_VCS).
        env: { ...baseEnv, EXPO_TOKEN: input.token, CI: "1", EAS_NO_VCS: "1" },
        timeoutMs: input.timeoutMs,
        signal: input.signal,
      });
      if (result.stopped !== undefined) throw new PublishError(`publishing the update was ${result.stopped === "timeout" ? "stopped by the time limit" : "stopped"}`);
      if (result.code !== 0) throw new PublishError(`eas update failed (exit ${result.code ?? "none"})`);
      const published = parsePublished(result.stdout);
      if (published === undefined) throw new PublishError("eas update finished but its output didn't name an update group");
      return published;
    },
  };
}
