import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { projectSchema } from "./config.js";
import {
  DEFAULT_MODELS,
  failureCodeOf,
  FailureCodeSchema,
  isSafeBranchName,
  KEEPS_EDITS,
  modelFor,
  promptFor,
  REVIEW_RELAY_MODEL,
  RunOutcomeSchema,
  RUNNER_COMMANDS,
  startModelFor,
  RUNS_SETUP,
  RunResult,
  sessionToResume,
  type RunRequest,
  type Runner,
} from "./runner.js";
import { FAILURE_CODES, type History, type RunRecord } from "./state.js";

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

  it("may say edits were kept (#124), and only with true", () => {
    expect(RunResult.parse({ ...valid, outcome: "timeout", editsKept: true }).editsKept).toBe(true);
    expect(RunResult.safeParse({ ...valid, outcome: "timeout", editsKept: false }).success).toBe(false);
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

describe("why a run failed (#74)", () => {
  const CODES = ["branch-in-the-way", "workspace", "no-token", "setup", "setup-command", "could-not-start", "usage-limit", "crashed", "no-result", "tool-refused"];

  it("the closed list is the one in the ledger's types, in the same order", () => {
    expect(FailureCodeSchema.options).toEqual(CODES);
    expect([...FAILURE_CODES]).toEqual(CODES);
  });

  it.each(CODES)("a failed result may carry the code %s", (failureCode) => {
    expect(RunResult.parse({ ...valid, outcome: "failed", failureCode }).failureCode).toBe(failureCode);
  });

  it("a result needs no code", () => {
    expect(RunResult.parse(valid)).not.toHaveProperty("failureCode");
  });

  it.each([
    ["an unknown code", { failureCode: "boom" }],
    ["free text", { failureCode: "the clone has a branch /home/someone/x" }],
    ["an empty code", { failureCode: "" }],
    ["a number", { failureCode: 3 }],
    ["the old usage-limit flag, which the code replaces", { usageLimit: true }],
  ])("rejects %s", (_name, over) => {
    expect(RunResult.safeParse({ ...valid, outcome: "failed", ...over }).success).toBe(false);
  });

  describe("failureCodeOf", () => {
    it.each(CODES)("reads %s off an error", (code) => {
      expect(failureCodeOf(Object.assign(new Error("x"), { failureCode: code }))).toBe(code);
    });

    it.each([
      ["an error with no code", new Error("could not get a GitHub token")],
      ["an error with an unknown code", Object.assign(new Error("x"), { failureCode: "boom" })],
      ["an error whose code is text it made up", Object.assign(new Error("x"), { failureCode: "PLANTED /home/x" })],
      ["a code that isn't a string", { failureCode: 5 }],
      ["a string", "setup"],
      ["null", null],
      ["undefined", undefined],
      ["a number", 3],
    ])("finds none on %s", (_name, thrown) => {
      expect(failureCodeOf(thrown)).toBeUndefined();
    });

    it("never reads an error's message", () => {
      expect(failureCodeOf(new Error("setup"))).toBeUndefined();
      expect(failureCodeOf(new Error("no-token"))).toBeUndefined();
    });
  });

  describe("isSafeBranchName", () => {
    it.each(["krispy/12-widgets", "main", "release/1.2_x", "a.b/c-d"])("accepts %j", (name) => {
      expect(isSafeBranchName(name)).toBe(true);
    });

    it.each(["", "-x", "--upload-pack=x", "a b", "a;b", "$(id)", "a`b`", "a\nb", "a'b", 'a"b', "a\\b", "ünï", "a@{1}"])(
      "rejects %j",
      (name) => {
        expect(isSafeBranchName(name)).toBe(false);
      },
    );
  });
});

describe("RUNS_SETUP (#76)", () => {
  it("runs setup before the steps that write code, and not before planning or review", () => {
    expect(RUNS_SETUP).toEqual({ pickup: false, build: true, review: false, fix: true, sync: true });
  });
});

describe("KEEPS_EDITS (#77)", () => {
  it("keeps the edits of the steps that write code, and of no other", () => {
    // A `sync` (#66) keeps none: a patch taken in the middle of a merge isn't the merge.
    expect(KEEPS_EDITS).toEqual({ pickup: false, build: true, review: false, fix: true, sync: false });
  });
});

describe("the conflict fix's prompt (#66)", () => {
  it("is /sync-pr with the PR number, and the answers as the last word", () => {
    expect(promptFor({ command: "sync", ticket: 12, pr: 32 })).toBe("/sync-pr 32");
    expect(promptFor({ command: "sync", ticket: 12, pr: 32, answerCommentIds: [501, 502] })).toBe("/sync-pr 32 answers=501,502");
  });

  it("needs a PR number, and is never given saved edits", () => {
    expect(() => promptFor({ command: "sync", ticket: 12 })).toThrow(/needs a PR number/);
    expect(() => promptFor({ command: "sync", ticket: 12, pr: 32 }, "restored")).toThrow(/has no saved work/);
  });

  it("is one of the steps a runner carries out, and resumes no session", () => {
    expect(RUNNER_COMMANDS).toContain("sync");
    expect(sessionToResume([], "acme/widgets", 12, "sync")).toBeUndefined();
  });
});

describe("promptFor", () => {
  describe("saved edits (#77)", () => {
    it.each([
      [{ command: "build", ticket: 12 }, "restored", "/build 12 saved=restored"],
      [{ command: "build", ticket: 12 }, "conflict", "/build 12 saved=conflict"],
      [{ command: "fix", ticket: 12, pr: 32 }, "restored", "/fix-review 32 saved=restored"],
      [{ command: "fix", ticket: 12, pr: 32 }, "conflict", "/fix-review 32 saved=conflict"],
    ] as const)("%j with %s → %s", (request, saved, prompt) => {
      expect(promptFor(request, saved)).toBe(prompt);
    });

    it.each([
      [{ command: "build", ticket: 12, answerCommentIds: [501, 502] }, "/build 12 saved=restored answers=501,502"],
      [{ command: "fix", ticket: 12, pr: 32, answerCommentIds: [501] }, "/fix-review 32 saved=restored answers=501"],
    ] as const)("%j → %s: the answers stay the last word", (request, prompt) => {
      expect(promptFor(request, "restored")).toBe(prompt);
    });

    it("is what it always was without it, with or without answers", () => {
      expect(promptFor({ command: "build", ticket: 12 }, undefined)).toBe("/build 12");
      expect(promptFor({ command: "build", ticket: 12, answerCommentIds: [501] }, undefined)).toBe("/build 12 answers=501");
    });

    it("is never given to a step that keeps no edits, and never to a review's prompt", () => {
      expect(() => promptFor({ command: "pickup", ticket: 12 }, "restored")).toThrow(/no saved work/);
      expect(promptFor({ command: "review", ticket: 12, pr: 32 }, "restored")).toBe("/review-pr 32");
    });

    it.each(["restored; rm -rf", "", "RESTORED", "none"])("refuses the word %j, so no other text reaches a prompt", (word) => {
      expect(() => promptFor({ command: "build", ticket: 12 }, word as unknown as "restored")).toThrow(/unknown saved-work word/);
    });
  });

  describe("older saved edits that never applied (#83)", () => {
    it.each([
      [{ command: "build", ticket: 12 }, "restored", "/build 12 saved=restored older=kept"],
      [{ command: "build", ticket: 12 }, "conflict", "/build 12 saved=conflict older=kept"],
      [{ command: "build", ticket: 12 }, undefined, "/build 12 older=kept"],
      [{ command: "fix", ticket: 12, pr: 32 }, "restored", "/fix-review 32 saved=restored older=kept"],
      [{ command: "fix", ticket: 12, pr: 32 }, undefined, "/fix-review 32 older=kept"],
    ] as const)("%j with %s → %s", (request, saved, prompt) => {
      expect(promptFor(request, saved, true)).toBe(prompt);
    });

    it("comes after saved= and before answers=, and after reviews=", () => {
      expect(promptFor({ command: "build", ticket: 12, answerCommentIds: [501, 502] }, "restored", true)).toBe(
        "/build 12 saved=restored older=kept answers=501,502",
      );
      expect(promptFor({ command: "fix", ticket: 12, pr: 32, reviewIds: [6001], answerCommentIds: [501] }, "conflict", true)).toBe(
        "/fix-review 32 reviews=6001 saved=conflict older=kept answers=501",
      );
      expect(promptFor({ command: "build", ticket: 12, answerCommentIds: [501] }, undefined, true)).toBe("/build 12 older=kept answers=501");
    });

    it("is what it always was without it", () => {
      expect(promptFor({ command: "build", ticket: 12 }, "restored", false)).toBe("/build 12 saved=restored");
      expect(promptFor({ command: "build", ticket: 12 }, undefined, false)).toBe("/build 12");
    });

    it("is never given to a step that keeps no edits, and never to a review's prompt", () => {
      expect(() => promptFor({ command: "pickup", ticket: 12 }, undefined, true)).toThrow(/no saved work/);
      expect(() => promptFor({ command: "sync", ticket: 12, pr: 32 }, undefined, true)).toThrow(/no saved work/);
      expect(promptFor({ command: "review", ticket: 12, pr: 32 }, undefined, true)).toBe("/review-pr 32");
    });
  });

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

  describe("reviews to work (#85)", () => {
    it("a fix gets reviews=<ids> right after the PR number, before saved work and answers", () => {
      expect(promptFor({ command: "fix", ticket: 12, pr: 32, reviewIds: [6001, 6002] })).toBe("/fix-review 32 reviews=6001,6002");
      expect(promptFor({ command: "fix", ticket: 12, pr: 32, reviewIds: [6001], answerCommentIds: [501] }, "restored")).toBe(
        "/fix-review 32 reviews=6001 saved=restored answers=501",
      );
    });

    it("no reviews leaves the prompt as it was", () => {
      expect(promptFor({ command: "fix", ticket: 12, pr: 32, reviewIds: [] })).toBe("/fix-review 32");
    });

    it.each(["pickup", "build", "review", "sync"] as const)("refuses to give %s a review to work", (command) => {
      expect(() => promptFor({ command, ticket: 12, pr: 32, reviewIds: [6001] })).toThrow(/reviews to work/);
    });

    it.each([[[0]], [[-3]], [[1.5]], [["6001; rm -rf"]]])("refuses %j, so no text reaches a prompt", (ids) => {
      expect(() => promptFor({ command: "fix", ticket: 12, pr: 32, reviewIds: ids as unknown as number[] })).toThrow(/isn't an ID/);
    });
  });

  describe("failing checks (#112)", () => {
    it("a fix gets checks=failing right after the PR number, before saved work and answers", () => {
      expect(promptFor({ command: "fix", ticket: 12, pr: 32, checks: "failing" })).toBe("/fix-review 32 checks=failing");
      expect(promptFor({ command: "fix", ticket: 12, pr: 32, checks: "failing", answerCommentIds: [501] }, "restored", true)).toBe(
        "/fix-review 32 checks=failing saved=restored older=kept answers=501",
      );
    });

    it("no checks word leaves the prompt as it was", () => {
      expect(promptFor({ command: "fix", ticket: 12, pr: 32 })).toBe("/fix-review 32");
    });

    it.each(["pickup", "build", "review", "sync"] as const)("refuses to give %s failing checks to fix", (command) => {
      expect(() => promptFor({ command, ticket: 12, pr: 32, checks: "failing" })).toThrow(/failing checks/);
    });

    it("refuses reviews to work and failing checks together", () => {
      expect(() => promptFor({ command: "fix", ticket: 12, pr: 32, checks: "failing", reviewIds: [6001] })).toThrow(/both reviews and failing checks/);
    });

    it("refuses any other word, so no text reaches a prompt", () => {
      expect(() => promptFor({ command: "fix", ticket: 12, pr: 32, checks: "failing; rm -rf" as unknown as "failing" })).toThrow(/unknown checks word/);
    });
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

  describe("a label-approved build (#177)", () => {
    it("gets the fixed word right after the issue number", () => {
      expect(promptFor({ command: "build", ticket: 12, approvedBy: "label" })).toBe("/build 12 approved=label");
      expect(promptFor({ command: "build", ticket: 12, approvedBy: "label", answerCommentIds: [501] }, "restored", true)).toBe(
        "/build 12 approved=label saved=restored older=kept answers=501",
      );
    });

    it.each(["pickup", "review", "fix", "sync"] as const)("refuses to give %s the word", (command) => {
      expect(() => promptFor({ command, ticket: 12, pr: 32, approvedBy: "label" })).toThrow(/label approval/);
    });
  });

  describe("a review of a fix's replies (#113)", () => {
    it("gets replies=only right after the PR number, before the model", () => {
      expect(promptFor({ command: "review", ticket: 12, pr: 32, repliesOnly: true })).toBe("/review-pr 32 replies=only");
      expect(promptFor({ command: "review", ticket: 12, pr: 32, repliesOnly: true, reviewModel: "opus" })).toBe("/review-pr 32 replies=only model=opus");
      expect(promptFor({ command: "review", ticket: 12, pr: 32, repliesOnly: false })).toBe("/review-pr 32");
    });

    it.each(["pickup", "build", "fix", "sync"] as const)("refuses to give %s the word", (command) => {
      expect(() => promptFor({ command, ticket: 12, pr: 32, repliesOnly: true })).toThrow(/replies-only/);
    });
  });

  describe("the reviewer's model (#119)", () => {
    it("a review gets model=<value> right after the PR number, and nothing without one", () => {
      expect(promptFor({ command: "review", ticket: 12, pr: 32, reviewModel: "opus" })).toBe("/review-pr 32 model=opus");
      expect(promptFor({ command: "review", ticket: 12, pr: 32, reviewModel: "opus[1m]" })).toBe("/review-pr 32 model=opus[1m]");
      expect(promptFor({ command: "review", ticket: 12, pr: 32, reviewModel: undefined })).toBe("/review-pr 32");
      expect(promptFor({ command: "review", ticket: 12, pr: 32 })).toBe("/review-pr 32");
    });

    it.each(["pickup", "build", "fix", "sync"] as const)("refuses to give %s a review model", (command) => {
      expect(() => promptFor({ command, ticket: 12, pr: 32, reviewModel: "opus" })).toThrow(/review model/);
    });

    it.each(["-p", "opus sonnet", "opus; rm -rf", "", "a/b", "opus\nsonnet"])("refuses %j, so no text reaches a prompt", (model) => {
      expect(() => promptFor({ command: "review", ticket: 12, pr: 32, reviewModel: model })).toThrow(/isn't a model name/);
    });
  });

  describe("the review cap (#121)", () => {
    it("goes on a review after replies=only and before the model", () => {
      expect(promptFor({ command: "review", ticket: 12, pr: 32, reviewCap: 3 })).toBe("/review-pr 32 cap=3");
      expect(promptFor({ command: "review", ticket: 12, pr: 32, reviewCap: 3, repliesOnly: true, reviewModel: "opus" })).toBe(
        "/review-pr 32 replies=only cap=3 model=opus",
      );
    });

    it("goes on a fix after the reviews or checks word and before the saved-work and answer words", () => {
      expect(promptFor({ command: "fix", ticket: 12, pr: 32, reviewCap: 3 })).toBe("/fix-review 32 cap=3");
      expect(promptFor({ command: "fix", ticket: 12, pr: 32, reviewCap: 7, reviewIds: [6001], answerCommentIds: [501] }, "conflict", true)).toBe(
        "/fix-review 32 reviews=6001 cap=7 saved=conflict older=kept answers=501",
      );
      expect(promptFor({ command: "fix", ticket: 12, pr: 32, reviewCap: 5, checks: "failing" }, "restored")).toBe(
        "/fix-review 32 checks=failing cap=5 saved=restored",
      );
    });

    it("is left out without a cap, so the command takes its hand-run default", () => {
      expect(promptFor({ command: "review", ticket: 12, pr: 32, reviewCap: undefined })).toBe("/review-pr 32");
      expect(promptFor({ command: "fix", ticket: 12, pr: 32 })).toBe("/fix-review 32");
    });

    it.each(["pickup", "build", "sync"] as const)("refuses to give %s a cap", (command) => {
      expect(() => promptFor({ command, ticket: 12, pr: 32, reviewCap: 5 })).toThrow(/review cap/);
    });

    it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "3; rm -rf" as unknown as number])("refuses the cap %j", (reviewCap) => {
      for (const command of ["review", "fix"] as const) {
        expect(() => promptFor({ command, ticket: 12, pr: 32, reviewCap })).toThrow(/positive whole number/);
      }
    });
  });
});

describe("which model a step runs on (#119)", () => {
  const project = (models?: object) => projectSchema.parse({ id: "w", repo: "acme/widgets", workdir: "/srv/w", commandUserIds: [1], reviewerBotUserId: 2, ...(models === undefined ? {} : { models }) });

  it("has today's defaults for every step", () => {
    expect(DEFAULT_MODELS).toEqual({ pickup: "opus", build: "sonnet", review: "opus", fix: "sonnet", sync: "sonnet" });
    expect(Object.keys(DEFAULT_MODELS).sort()).toEqual([...RUNNER_COMMANDS].sort());
  });

  it.each(RUNNER_COMMANDS)("%s takes the default when the project names nothing", (command) => {
    expect(modelFor(project(), command)).toBe(DEFAULT_MODELS[command]);
    expect(modelFor(project({}), command)).toBe(DEFAULT_MODELS[command]);
    expect(startModelFor(project(), command)).toBe(command === "review" ? REVIEW_RELAY_MODEL : DEFAULT_MODELS[command]);
  });

  it("takes the project's value for the step it names, and the default for the others", () => {
    const p = project({ build: "opus", sync: "haiku" });
    expect(modelFor(p, "build")).toBe("opus");
    expect(startModelFor(p, "build")).toBe("opus");
    expect(modelFor(p, "sync")).toBe("haiku");
    expect(modelFor(p, "fix")).toBe("sonnet");
  });

  it("starts a review's outer run on the relay model whatever the project says, and keeps the reviewer's value apart", () => {
    expect(modelFor(project({ review: "haiku" }), "review")).toBe("haiku");
    expect(startModelFor(project({ review: "haiku" }), "review")).toBe(REVIEW_RELAY_MODEL);
  });

  it("RunResult takes a model, and refuses text that isn't one", () => {
    expect(RunResult.parse({ ...valid, model: "opus" }).model).toBe("opus");
    expect(RunResult.parse(valid)).not.toHaveProperty("model");
    expect(RunResult.safeParse({ ...valid, model: "opus; x" }).success).toBe(false);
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
