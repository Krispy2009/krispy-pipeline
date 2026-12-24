import { matchesGlob } from "../path-glob.js";
import type { PreviewConfig } from "./schema.js";

/**
 * Which native areas (the ones that need a real phone) a PR touches (#96). The glob rules are in `path-glob.ts`. Matching
 * is on the repo-relative paths git reports.
 */

/** The names of the configured native areas that at least one changed file falls in, in config order. */
export function touchedAreas(areas: PreviewConfig["nativeAreas"], changedFiles: readonly string[]): string[] {
  return areas.filter((area) => changedFiles.some((file) => matchesGlob(area.paths, file))).map((area) => area.name);
}
