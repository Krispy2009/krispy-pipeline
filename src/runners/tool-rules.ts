/**
 * A minimal reading of Claude Code's `Bash(prefix:*)` and `Bash(a *b* c)` rules. It isn't Claude Code's matcher (it
 * doesn't split joined commands, for one), so it decides nothing about what a run may do: the launcher uses it to say in
 * its log which deny rule a refused command matches (#145), `pnpm check-project` to report a command no rule covers
 * (#117), and tests to pin what we mean by a rule.
 */

/** The first `Bash(...)` rule in `rules` that matches `command`, if any. Rules of other tools never match a command. */
export function matchingBashRule(rules: readonly string[], command: string): string | undefined {
  return rules.find((rule) => {
    const inner = /^Bash\((.*)\)$/.exec(rule)?.[1];
    if (inner === undefined) return false;
    if (inner.endsWith(":*")) return command === inner.slice(0, -2) || command.startsWith(`${inner.slice(0, -2)} `);
    const pattern = inner
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join("[\\s\\S]*");
    return new RegExp(`^${pattern}$`).test(command);
  });
}

/** True when any `Bash(...)` rule in `rules` matches `command`. */
export function bashRuleMatches(rules: readonly string[], command: string): boolean {
  return matchingBashRule(rules, command) !== undefined;
}
