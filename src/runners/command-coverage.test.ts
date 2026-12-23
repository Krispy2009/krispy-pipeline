import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { commandCoverage } from "./command-coverage.js";

describe("commandCoverage (#117)", () => {
  it.each([
    ["Bash(pnpm test)", "pnpm test"],
    ["Bash(pnpm test:*)", "pnpm test --filter widgets"],
    ["Bash(git rm *)", "git rm README.md"],
    ["  Bash(pnpm lint)  ", "  pnpm lint "],
  ])("covers with %s: %s", (rule, command) => {
    expect(commandCoverage(command, [rule])).toEqual({ kind: "covered", rule: rule.trim() });
  });

  it("names the rule to add when none matches", () => {
    expect(commandCoverage("pnpm test", ["Bash(pnpm lint)"])).toEqual({ kind: "uncovered", add: "Bash(pnpm test)" });
  });

  it("lets a deny rule beat an allow rule", () => {
    expect(commandCoverage("git push --force", ["Bash(git push:*)"])).toEqual({ kind: "denied", rule: "Bash(git push --force:*)" });
  });

  it.each(["pnpm lint && pnpm test", "pnpm test | tee out", "pnpm test > out", "pnpm test\npnpm lint", 'pnpm test "$(id)"', "pnpm test `id`"])(
    "doesn't cover more than one command: %j",
    (command) => {
      expect(commandCoverage(command, ["Bash(pnpm:*)"])).toEqual({ kind: "compound" });
    },
  );

  it("keeps quoted operators inside one command", () => {
    expect(commandCoverage("pnpm test -t 'a && $(b)'", ["Bash(pnpm test:*)"]).kind).toBe("covered");
  });

  it.each(["node check.js", "make test", "docker compose up -d", "pnpm exec vitest"])("says no rule may allow %s", (command) => {
    expect(commandCoverage(command, [])).toEqual({ kind: "unallowable" });
  });

  it("finds the example config covering its own checks and git rm", () => {
    const example = parse(readFileSync(new URL("../../config/project.example.yaml", import.meta.url), "utf8")) as {
      allowedTools: string[];
      checks: string[];
    };
    for (const command of [...example.checks, "git rm README.md"]) {
      expect(commandCoverage(command, example.allowedTools).kind, command).toBe("covered");
    }
  });
});
