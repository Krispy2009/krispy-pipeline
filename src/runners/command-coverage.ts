import { deniedToolsFor, validateAllowedTools } from "./local.js";
import { isSingleCommand } from "./stream.js";
import { matchingBashRule } from "./tool-rules.js";

/**
 * Says whether a `build` run could run one command line, given a project's allow rules (#117, `pnpm check-project`). It is
 * our reading of Claude Code's rules (`tool-rules.ts`), not Claude Code's own matcher, so it errs towards "not covered".
 * It decides nothing about what a run may do.
 */
export type Coverage =
  | { kind: "covered"; rule: string }
  /** The launcher always denies it, so no allow rule can help. */
  | { kind: "denied"; rule: string }
  /** More than one command: Claude Code judges each part on its own, which this doesn't try to copy. */
  | { kind: "compound" }
  /** No rule matches. `add` is the rule that would. */
  | { kind: "uncovered"; add: string }
  /** No rule matches, and the launcher would refuse the rule that would (a bare interpreter, say). */
  | { kind: "unallowable" };

/** True when a substitution sits outside single quotes. The shell runs one inside double quotes too. */
function substitutes(command: string): boolean {
  const unquoted = command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (quoted) => (quoted.startsWith("'") ? "''" : quoted));
  return /`|\$\(/.test(unquoted);
}

export function commandCoverage(command: string, allow: readonly string[]): Coverage {
  const line = command.trim();
  const denied = matchingBashRule(deniedToolsFor("build"), line);
  if (denied !== undefined) return { kind: "denied", rule: denied };
  if (!isSingleCommand(line) || substitutes(line)) return { kind: "compound" };
  const rule = matchingBashRule(
    allow.map((entry) => entry.trim()),
    line,
  );
  if (rule !== undefined) return { kind: "covered", rule };
  const add = `Bash(${line})`;
  try {
    validateAllowedTools([add]);
  } catch {
    return { kind: "unallowable" };
  }
  return { kind: "uncovered", add };
}
