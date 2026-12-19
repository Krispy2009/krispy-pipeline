import type { PreviewConfig } from "./schema.js";

/**
 * Which native areas (the ones that need a real phone) a PR touches (#96). A glob has `**` (any folders), `*` (inside one
 * folder) and `?` (one character); the schema allows nothing else. Matching is on the repo-relative paths git reports.
 */

function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob.charAt(i);
    if (char === "*" && glob.charAt(i + 1) === "*") {
      // `**/` matches zero or more folders; a bare `**` matches anything.
      if (glob.charAt(i + 2) === "/") {
        out += "(?:.*/)?";
        i += 2;
      } else {
        out += ".*";
        i += 1;
      }
    } else if (char === "*") {
      out += "[^/]*";
    } else if (char === "?") {
      out += "[^/]";
    } else {
      out += char.replace(/[.+^${}()|[\]\\@~-]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`);
}

/** True when `path` matches any of the globs. */
export function matchesGlob(globs: readonly string[], path: string): boolean {
  return globs.some((glob) => globToRegExp(glob).test(path));
}

/** The names of the configured native areas that at least one changed file falls in, in config order. */
export function touchedAreas(areas: PreviewConfig["nativeAreas"], changedFiles: readonly string[]): string[] {
  return areas.filter((area) => changedFiles.some((file) => matchesGlob(area.paths, file))).map((area) => area.name);
}
