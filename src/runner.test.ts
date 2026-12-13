import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { projectSchema } from "./config.js";
import { promptFor, RunOutcomeSchema, RunResult, sessionToResume, type RunRequest, type Runner } from "./runner.js";
import type { History, RunRecord } from "./state.js";

const SHA = "a".repeat(40);
const valid = { outcome: "done", marker: null, sessionId: "abc-123", commentIds: [5, 6], durationMs: 1200 };

describe("RunResult", () => {
  it("accepts a finished run", () => {
    expect(RunResult.parse(valid)).toEqual(valid);
  });

  it.each(["done", "question", "failed", "timeout", "cancelled"])("accepts the outcome %s", (outcome) => {
    expect(RunResult.safeParse({ ...valid, outcome }).success).toBe(true);
  });

  it.each(["ok", "DONE", "capped", "", 1])("rejects the outcome %j", (outcome) => {
    expect(RunResult.safeParse({ ...valid, outcome }).success).toBe(false);
  });

  it("has exactly the outcomes the ledger has", () => {
    expect(RunOutcomeSchema.options).toEqual(["done", "question", "failed", "timeout", "cancelled"]);
  });

  it("takes a marker, parsed once and valid again", () => {
    const marker = { kind: "result", value: "pr", pr: 31 };
    expect(RunResult.parse({ ...valid, marker }).marker).toEqual(marker);
    expect(RunResult.parse({ ...valid, marker: { kind: "verdict", value: "approve", sha: SHA } }).marker).toMatchObject({ value: "approve" });
  });

  it.each([
    ["an unknown marker", { marker: { kind: "merge" } }],
    ["a string pr number", { marker: { kind: "result", value: "pr", pr: "31" } }],
    ["a missing sessionId", { sessionId: undefined }],
    ["an empty sessionId", { sessionId: "" }],
    ["a login in commentIds", { commentIds: ["octocat"] }],
    ["a zero comment ID", { commentIds: [0] }],
    ["a negative duration", { durationMs: -1 }],
    ["a fractional duration", { durationMs: 1.5 }],
    ["an extra field", { token: "ghp_x" }],
  ])("rejects %s", (_name, over) => {
    expect(RunResult.safeParse({ ...valid, ...over }).success).toBe(false);
  });
});

describe("promptFor", () => {
  it.each([
    [{ command: "pickup", ticket: 12 }, "/pickup 12"],
    [{ command: "build", ticket: 12 }, "/build 12"],
    [{ command: "review", ticket: 12, pr: 32 }, "/review-pr 32"],
    [{ command: "fix", ticket: 12, pr: 32 }, "/fix-review 32"],
  ] as const)("%j → %s", (request, prompt) => {
    expect(promptFor(request)).toBe(prompt);
  });

  it.each(["review", "fix"] as const)("%s without a PR number throws", (command) => {
    expect(() => promptFor({ command, ticket: 12 })).toThrow(/PR number/);
  });

  describe("answers (#63)", () => {
    it.each([
      [{ command: "pickup", ticket: 12, answerCommentIds: [501] }, "/pickup 12 answers=501"],
      [{ command: "build", ticket: 12, answerCommentIds: [501, 502] }, "/build 12 answers=501,502"],
      [{ command: "fix", ticket: 12, pr: 32, answerCommentIds: [501] }, "/fix-review 32 answers=501"],
    ] as const)("%j → %s: only comment IDs, after the number the command works on", (request, prompt) => {
      expect(promptFor(request)).toBe(prompt);
    });

    it.each([
      [{ command: "pickup", ticket: 12, answerCommentIds: [] }, "/pickup 12"],
      [{ command: "build", ticket: 12 }, "/build 12"],
      [{ command: "fix", ticket: 12, pr: 32, answerCommentIds: [] }, "/fix-review 32"],
    ] as const)("%j → %s: without answers the prompt is what it always was", (request, prompt) => {
      expect(promptFor(request)).toBe(prompt);
    });

    it("never gives a review an answer", () => {
      expect(promptFor({ command: "review", ticket: 12, pr: 32, answerCommentIds: [501] })).toBe("/review-pr 32");
    });

    it.each([[[0]], [[-3]], [[1.5]], [[Number.NaN]], [["501; rm -rf"]], [[Number.MAX_SAFE_INTEGER + 1]]])(
      "refuses %j, so no text reaches a prompt",
      (ids) => {
        expect(() => promptFor({ command: "build", ticket: 12, answerCommentIds: ids as unknown as number[] })).toThrow(/isn't a comment ID/);
      },
    );
  });
});

describe("sessionToResume", () => {
  const run = (over: Partial<RunRecord>): RunRecord => ({
    repo: "acme/widgets",
    issue: 12,
    command: "pickup",
    outcome: "done",
    commentIds: [],
    ...over,
  });

  it("gives build the latest pickup session of the ticket", () => {
    const history: History = [run({ sessionId: "old" }), run({ sessionId: "new" }), run({ command: "build", sessionId: "other" })];
    expect(sessionToResume(history, "acme/widgets", 12, "build")).toBe("new");
  });

  it("skips pickups with no session, and other tickets and repos", () => {
    const history: History = [
      run({ sessionId: "mine" }),
      run({}),
      run({ issue: 99, sessionId: "other-issue" }),
      run({ repo: "acme/gadgets", sessionId: "other-repo" }),
    ];
    expect(sessionToResume(history, "acme/widgets", 12, "build")).toBe("mine");
  });

  it("is undefined when there is none", () => {
    expect(sessionToResume([], "acme/widgets", 12, "build")).toBeUndefined();
  });

  it.each(["pickup", "review", "fix"] as const)("never resumes for %s", (command) => {
    expect(sessionToResume([run({ sessionId: "s1" })], "acme/widgets", 12, command)).toBeUndefined();
  });
});

describe("src/runner.ts", () => {
  const source = readFileSync(new URL("./runner.ts", import.meta.url), "utf8");
  const specifiers = [...source.matchAll(/^(?:import|export)\s[^;]*?from\s+"([^"]+)"/gms)].map((m) => m[1] ?? "");

  it("imports nothing from an implementation, a source or the GitHub client", () => {
    expect(specifiers.length).toBeGreaterThan(0);
    for (const from of specifiers) expect(from).not.toMatch(/runners|local|github|sources|testing|^node:/);
  });

  it("is a plug point any implementation can fill", async () => {
    const project = projectSchema.parse({
      id: "widgets",
      repo: "acme/widgets",
      workdir: "/srv/widgets",
      commandUserIds: [1001],
      reviewerBotUserId: 2002,
    });
    const fake: Runner = { run: async () => RunResult.parse(valid) };
    const request: RunRequest = { project, ticket: 12, command: "pickup", branch: { kind: "new" } };
    expect((await fake.run(request, new AbortController().signal)).outcome).toBe("done");
  });
});
