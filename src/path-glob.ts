import { z } from "zod";

/**
 * Globs over repo paths, from a project's private config: `preview.nativeAreas` (#96) and `autoApprove.holdPaths` (#177).
 * `**` is any folders, `*` stays inside one folder, `?` is one character, and nothing else is special.
 */

/** A path or glob inside the repo. No absolute path, no `..`, no backslash. */
export const repoPath = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9._@~/*?-]+$/, "unsupported character in glob")
  .refine((glob) => !glob.startsWith("/") && !glob.split("/").includes(".."), "must be relative and stay inside the repo");

/**
 * A glob matched against git's file paths. `*`, `**` and `?` are the only wildcards. Git paths have no `.` or empty
 * segment, so a glob with one (`./src/**`, `src/auth/`) could never match: it is refused rather than holding nothing.
 */
export const pathGlob = repoPath.refine(
  (glob) => glob.split("/").every((part) => part !== "" && part !== "."),
  "must name files: no trailing /, no . and no empty segment (use folder/** for a folder)",
);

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
  // `s`: a file name may hold a newline, and `.` must match it, or such a name would slip past `**`.
  return new RegExp(`^${out}$`, "s");
}

/** True when `path` matches any of the globs. */
export function matchesGlob(globs: readonly string[], path: string): boolean {
  return globs.some((glob) => globToRegExp(glob).test(path));
}
