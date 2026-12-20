import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunnerCommand } from "../runner.js";

/**
 * What a `pickup` run is told about the tools a build may use (#103): `.krispy/allowed-tools.txt` in its worktree, the
 * project's `allowedTools` rules and the always-denied rules, one per line. The plan can then name a command the build
 * would be refused before anyone approves it. Rules only: no token, no path, no other config. The list is private config
 * (ADR 0002), so the file is owner-only, `.krispy/` is kept out of git in every clone, and nothing here is logged.
 */

/** The steps that plan the work. A `build`, `review`, `fix` or `sync` already runs under the list. */
export const GETS_ALLOWED_TOOLS: Readonly<Record<RunnerCommand, boolean>> = {
  pickup: true,
  build: false,
  review: false,
  fix: false,
  sync: false,
};

export const ALLOWED_TOOLS_FILE = ".krispy/allowed-tools.txt";

/**
 * `allow <rule>` for each of the project's rules, then `deny <rule>` for each rule the build run is denied. The build is
 * the run that will need the commands, so its deny list is the one that counts. Both come in as arguments so this file
 * imports no runner code.
 */
export function allowedToolsHint(allowed: readonly string[], denied: readonly string[]): string {
  const lines = [...allowed.map((rule) => `allow ${rule.trim()}`), ...denied.map((rule) => `deny ${rule.trim()}`)];
  return `${lines.join("\n")}\n`;
}

/** Writes the file into `worktree`, for a command that gets one. Returns whether it wrote. */
export async function writeAllowedToolsHint(
  worktree: string,
  command: RunnerCommand,
  allowed: readonly string[],
  denied: readonly string[],
): Promise<boolean> {
  if (!GETS_ALLOWED_TOOLS[command]) return false;
  await mkdir(join(worktree, ".krispy"), { recursive: true });
  await writeFile(join(worktree, ALLOWED_TOOLS_FILE), allowedToolsHint(allowed, denied), { mode: 0o600 });
  return true;
}
