import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import type { RunnerCommand } from "./runner.js";
import { deniedToolsFor } from "./runners/local.js";
import { bashRuleMatches } from "./testing/tool-rules.js";

/**
 * The agent commands in `claude/` are what a headless run executes with only the project's `allowedTools` to go on, and
 * a command that list doesn't allow is refused (#43). So every `gh` and `git` command the instructions name must be
 * allowed by the example config, must not be denied for the run that uses it, and must be one command on one line:
 * `&&`, `;`, `|` and `$(…)` chain commands, and one refusal then stops the whole chain.
 */

const root = fileURLToPath(new URL("..", import.meta.url));

/** Which run each file belongs to. `/review-pr` starts the `pr-reviewer` agent inside the same `review` run. */
const RUN_OF: Record<string, RunnerCommand> = {
  "agents/pr-reviewer.md": "review",
  "commands/review-pr.md": "review",
  "commands/fix-review.md": "fix",
  "commands/build.md": "build",
  "commands/pickup.md": "pickup",
};

/** Values for the placeholders the instructions use, so a command reads like one a run would type. */
function fill(command: string): string {
  return command
    .replace(/<[^<>\n]+>/g, "x")
    .replace(/\$ARGUMENTS/g, "42")
    .replace(/\b(OWNER|REPO)\b/g, "acme");
}

/** Every command that starts with `gh ` or `git `: a line of a fenced block, or a whole inline code span. */
export function commandsIn(markdown: string): string[] {
  const found: string[] = [];
  let fenced = false;
  for (const line of markdown.split("\n")) {
    if (line.startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    if (fenced) {
      if (/^(gh|git)( |$)/.test(line)) found.push(line.trim());
      continue;
    }
    for (const span of line.matchAll(/`([^`\n]+)`/g)) {
      const text = span[1] ?? "";
      if (/^(gh|git) \S/.test(text)) found.push(text);
    }
  }
  return found.map(fill);
}

const exampleTools = ((): string[] => {
  const text = readFileSync(join(root, "config/project.example.yaml"), "utf8");
  const tools = (parse(text) as { allowedTools?: string[] }).allowedTools;
  if (tools === undefined) throw new Error("the example config has no allowedTools");
  return tools;
})();

const files = Object.entries(RUN_OF).map(([file, run]) => ({ file, run, commands: commandsIn(readFileSync(join(root, "claude", file), "utf8")) }));

describe("the commands in claude/", () => {
  it("lists a run for every agent and command file, so a new file can't skip the check", () => {
    for (const dir of ["agents", "commands"]) {
      for (const name of readdirSync(join(root, "claude", dir))) expect(Object.keys(RUN_OF), `${dir}/${name}`).toContain(`${dir}/${name}`);
    }
  });

  it("finds enough commands that a broken collector can't pass by finding none", () => {
    expect(files.flatMap((f) => f.commands).length).toBeGreaterThan(20);
    for (const f of files.filter((x) => x.file !== "commands/review-pr.md")) expect(f.commands.length, f.file).toBeGreaterThan(0);
  });

  it.each(files)("every command in $file is allowed by the example config and not denied for a $run run", ({ commands, run }) => {
    for (const command of commands) {
      expect(bashRuleMatches(exampleTools, command), `not allowed: ${command}`).toBe(true);
      expect(bashRuleMatches(deniedToolsFor(run), command), `denied: ${command}`).toBe(false);
    }
  });

  it.each(files)("no command in $file chains commands or spans lines", ({ commands }) => {
    for (const command of commands) {
      expect(command, command).not.toMatch(/&&|;|\||\$\(|`/);
      // An odd number of quotes means the command carries on to the next line.
      expect((command.match(/'/g) ?? []).length % 2, `spans lines: ${command}`).toBe(0);
    }
  });

  it("says to run one command per call in every file", () => {
    for (const { file } of files) {
      expect(readFileSync(join(root, "claude", file), "utf8"), file).toMatch(/one command per Bash call/);
    }
  });

  it("fails a command the example config doesn't allow", () => {
    expect(bashRuleMatches(exampleTools, fill("gh pr lock <n>"))).toBe(false);
    expect(bashRuleMatches(exampleTools, fill("gh pr checks <n>"))).toBe(true);
  });

  it("reads placeholders, fenced lines and inline spans", () => {
    const text = "Run `gh pr view $ARGUMENTS --json url` first.\n\n```\ngh api repos/<owner>/<repo>/pulls/<n>/reviews --paginate\nnot a command\n```\n";
    expect(commandsIn(text)).toEqual(["gh pr view 42 --json url", "gh api repos/x/x/pulls/x/reviews --paginate"]);
  });
});
