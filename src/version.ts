import { readFileSync } from "node:fs";
import { z } from "zod";

/**
 * The commit this build was made from (#129), read from the `version.json` that `pnpm build` writes beside the compiled
 * files. Nothing calls git at run time, so a later checkout can't change what a running launcher says about itself.
 */

export interface Version {
  /** The full commit SHA, or `unknown` when the build didn't record one. */
  commit: string;
  /** The build had uncommitted changes. */
  dirty: boolean;
}

const fileSchema = z.object({ commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/), dirty: z.boolean() });

/** A missing or bad file is `unknown`, never an error: not knowing the version is no reason not to start. */
export function readVersion(file: string | URL = new URL("version.json", import.meta.url)): Version {
  try {
    return fileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return { commit: "unknown", dirty: false };
  }
}
