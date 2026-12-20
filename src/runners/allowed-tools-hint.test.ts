import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunnerCommand } from "../runner.js";
import { ALLOWED_TOOLS_FILE, allowedToolsHint, GETS_ALLOWED_TOOLS, writeAllowedToolsHint } from "./allowed-tools-hint.js";
import { deniedToolsFor } from "./local.js";

const COMMANDS: RunnerCommand[] = ["pickup", "build", "review", "fix", "sync"];

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "allowed-tools-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("allowedToolsHint", () => {
  it("is the allow lines in order, then the deny lines, and nothing else", () => {
    const text = allowedToolsHint(["Read", "  Bash(pnpm test)  ", "Bash(git status:*)"], ["Bash(gh pr merge:*)", "Bash(env:*)"]);
    expect(text).toBe("allow Read\nallow Bash(pnpm test)\nallow Bash(git status:*)\ndeny Bash(gh pr merge:*)\ndeny Bash(env:*)\n");
  });

  it("holds one line per rule, each starting allow or deny, for the build's real deny list", () => {
    const allowed = ["Read", "Bash(pnpm typecheck)"];
    const denied = deniedToolsFor("build");
    const lines = allowedToolsHint(allowed, denied).split("\n");
    expect(lines.pop()).toBe("");
    expect(lines).toEqual([...allowed.map((r) => `allow ${r}`), ...denied.map((r) => `deny ${r}`)]);
  });
});

describe("writeAllowedToolsHint", () => {
  it("writes the file for a pickup only, owner-only, and leaves nothing for any other command", async () => {
    for (const command of COMMANDS) {
      const wrote = await writeAllowedToolsHint(dir, command, ["Read"], ["Bash(env:*)"]);
      expect(wrote, command).toBe(GETS_ALLOWED_TOOLS[command]);
      expect(existsSync(join(dir, ALLOWED_TOOLS_FILE)), command).toBe(command === "pickup");
      rmSync(join(dir, ".krispy"), { recursive: true, force: true });
    }
    expect(GETS_ALLOWED_TOOLS).toEqual({ pickup: true, build: false, review: false, fix: false, sync: false });
  });

  it("makes the file readable only by its owner", async () => {
    await writeAllowedToolsHint(dir, "pickup", ["Read"], []);
    expect(statSync(join(dir, ALLOWED_TOOLS_FILE)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, ALLOWED_TOOLS_FILE), "utf8")).toBe("allow Read\n");
  });
});
