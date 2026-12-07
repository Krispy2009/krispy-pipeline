/**
 * A minimal reading of Claude Code's `Bash(prefix:*)` and `Bash(a *b* c)` rules: enough to pin what we mean in tests.
 * It isn't Claude Code's matcher, so a test built on it checks our intent, not the CLI's behaviour.
 */

/** True when any `Bash(...)` rule in `rules` matches `command`. Rules of other tools never match a command. */
export function bashRuleMatches(rules: readonly string[], command: string): boolean {
  return rules.some((rule) => {
    const inner = /^Bash\((.*)\)$/.exec(rule)?.[1];
    if (inner === undefined) return false;
    if (inner.endsWith(":*")) return command === inner.slice(0, -2) || command.startsWith(`${inner.slice(0, -2)} `);
    const pattern = inner
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    return new RegExp(`^${pattern}$`).test(command);
  });
}
