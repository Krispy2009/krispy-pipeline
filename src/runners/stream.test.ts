import { describe, expect, it } from "vitest";
import { isSingleCommand, MAX_LINE_LENGTH, MAX_REFUSALS, MAX_REFUSED_COMMAND, postedCommentId, StreamReader, usageLimitHit } from "./stream.js";

const REPO = "acme/widgets";
const url = (id: number, kind = "issues", n = 12, repo = REPO): string => `https://github.com/${repo}/${kind}/${n}#issuecomment-${id}`;
const json = (id: number, repo = REPO, kind = "issues/12"): string =>
  JSON.stringify({ id, html_url: `https://github.com/${repo}/${kind}#issuecomment-${id}` });

describe("isSingleCommand", () => {
  it.each([
    "gh issue comment 12 --body-file plan.md",
    "gh api repos/acme/widgets/pulls/32/reviews --input review.json",
    `gh api repos/acme/widgets/pulls/32/comments/9/replies -f body='Fixed; see a | b && c'`,
    `gh issue comment 12 --body "a; b"`,
  ])("accepts %s", (command) => {
    expect(isSingleCommand(command)).toBe(true);
  });

  it.each([
    "gh issue view 12; gh issue comment 12 -b x",
    "echo hi && gh issue comment 12 -b x",
    "gh issue view 12 | cat",
    "gh issue comment 12 -b $(cat secret)",
    "gh issue comment 12 -b `id`",
    "gh issue comment 12 -b x > out",
    "gh issue comment 12 -b x\nrm -rf .",
  ])("rejects %j", (command) => {
    expect(isSingleCommand(command)).toBe(false);
  });
});

describe("postedCommentId", () => {
  it.each([
    ["gh issue comment 12 --body-file p.md", url(555), 555],
    ["gh pr comment 32 --body-file p.md", url(556, "pull", 32), 556],
    ["  gh issue comment 12 -b 'a; b'  ", `${url(557)}\n`, 557],
    ["gh issue comment 12 -b x", url(558, "issues", 12, "ACME/Widgets"), 558],
    ["gh api repos/acme/widgets/pulls/32/reviews --input review.json", json(700, REPO, "pull/32"), 700],
    ["gh api repos/acme/widgets/issues/32/comments -f body=hi", json(701), 701],
    ["gh api repos/acme/widgets/pulls/32/comments/9/replies -f body='Fixed in abc'", json(702, REPO, "pull/32"), 702],
    ["gh api repos/acme/widgets/pulls/32/comments/9/replies -F body=@.krispy/reply-9.md", json(706, REPO, "pull/32"), 706],
    ["gh api -X POST repos/acme/widgets/issues/12/comments --input c.json", json(703), 703],
    ["gh api --method POST repos/acme/widgets/issues/12/comments --input c.json", json(704), 704],
    ["gh api repos/acme/widgets/pulls/32/comments -F body=@c.md", json(705, REPO, "pull/32"), 705],
  ] as const)("counts %s", (command, output, id) => {
    expect(postedCommentId(command, output, REPO)).toBe(id);
  });

  it.each([
    ["a read of the comments", "gh api repos/acme/widgets/issues/12/comments --paginate", `[${json(1)}]`],
    ["a GET with no body", "gh api repos/acme/widgets/pulls/32/reviews", `[${json(1)}]`],
    ["an explicit GET", "gh api -X GET repos/acme/widgets/issues/12/comments -f per_page=1", json(1)],
    ["a PATCH", "gh api -X PATCH repos/acme/widgets/issues/comments/9 -f body=x", json(1)],
    ["an edit of the last comment", "gh issue comment 12 --edit-last -b x", url(1)],
    ["a delete of the last comment", "gh issue comment 12 --delete-last", url(1)],
    ["another repo's comment URL", "gh issue comment 12 -b x", url(1, "issues", 12, "acme/gadgets")],
    ["another repo's path", "gh api repos/acme/gadgets/issues/12/comments -f body=x", json(1, "acme/gadgets")],
    ["a reply whose URL is in another repo", "gh api repos/acme/widgets/issues/12/comments -f body=x", json(1, "acme/gadgets")],
    ["a path that isn't a comment", "gh api repos/acme/widgets/issues/12/labels -f labels[]=x", json(1)],
    ["a view that prints a comment URL", "gh issue view 12 --comments", url(1)],
    ["a chained command that prints a URL", "gh issue view 12 --comments; gh issue comment 12 -b x", url(1)],
    ["a command that only mentions the post", `echo "gh issue comment 12"`, url(1)],
    ["output that is more than the URL", "gh issue comment 12 -b x", `see ${url(1)} and ${url(2)}`],
    ["JSON without an id", "gh api repos/acme/widgets/issues/12/comments -f body=x", JSON.stringify({ html_url: url(1) })],
    ["output that isn't JSON", "gh api repos/acme/widgets/issues/12/comments -f body=x", "created"],
    ["a --jq reduced output", "gh api repos/acme/widgets/issues/12/comments -f body=x --jq .id", "5"],
    ["a graphql call", "gh api graphql -f query=x", json(1)],
  ])("doesn't count %s", (_name, command, output) => {
    expect(postedCommentId(command, output, REPO)).toBeUndefined();
  });

  it("refuses a review reply reshaped by --jq, though the same post unfiltered counts (#53)", () => {
    const post = "gh api repos/acme/widgets/pulls/52/reviews --input .krispy/review-52.json";
    const at = "https://github.com/acme/widgets/pull/52#pullrequestreview-6237621420";
    const reshaped = JSON.stringify({ id: 6237621420, url: at });
    expect(postedCommentId(`${post} --jq "{id: .id, url: .html_url}"`, reshaped, REPO)).toBeUndefined();
    expect(postedCommentId(post, JSON.stringify({ id: 6237621420, html_url: at }), REPO)).toBe(6237621420);
  });
});

const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
const bash = (id: string, command: string): unknown => ({
  type: "assistant",
  message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] },
});
const output = (id: string, content: unknown, extra: object = {}): unknown => ({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: id, content, ...extra }] },
});

describe("usageLimitHit (#54)", () => {
  it.each([
    "You've hit your weekly limit · resets 10pm",
    "You’ve hit your session limit · resets 3am",
    "You have hit your usage limit",
    "Claude AI usage limit reached|1760000000",
  ])("matches %j", (text) => {
    expect(usageLimitHit(text)).toBe(true);
  });

  it.each([
    "",
    "API Error: 500 Internal server error",
    "Not ready.\n<!-- krispy:result=blocked -->",
    "I hit a rate of limit on the retries",
    // A long final message that merely talks about limits is a run's own prose, not Claude Code's message.
    `The tests cover the usage limit message. ${"x".repeat(400)}`,
  ])("doesn't match %j", (text) => {
    expect(usageLimitHit(text)).toBe(false);
  });
});

describe("StreamReader", () => {
  it("reads the session, the final message and the comments a run posted", () => {
    const reader = new StreamReader(REPO);
    reader.write(line({ type: "system", subtype: "init", session_id: "s-1" }));
    reader.write(line(bash("t1", "gh issue comment 12 --body-file p.md")));
    reader.write(line(output("t1", url(555))));
    reader.write(line({ type: "result", is_error: false, result: "Done.\n<!-- krispy:result=question -->", session_id: "s-2" }));
    expect(reader.end()).toEqual({
      sessionId: "s-2",
      finished: true,
      isError: false,
      resultText: "Done.\n<!-- krispy:result=question -->",
      commentIds: [555],
      refusals: [],
    });
  });

  it("handles lines split across chunks, and a last line with no newline", () => {
    const reader = new StreamReader(REPO);
    const text = line({ type: "system", subtype: "init", session_id: "s-1" }) + JSON.stringify({ type: "result", result: "ok" });
    for (let i = 0; i < text.length; i += 7) reader.write(text.slice(i, i + 7));
    expect(reader.end()).toMatchObject({ sessionId: "s-1", finished: true, resultText: "ok" });
  });

  it("reads tool results given as text parts, and posts made by a subagent", () => {
    const reader = new StreamReader(REPO);
    reader.write(line({ ...(bash("t1", "gh api repos/acme/widgets/pulls/32/reviews --input r.json") as object), parent_tool_use_id: "agent-1" }));
    reader.write(line(output("t1", [{ type: "text", text: json(700, REPO, "pull/32") }])));
    expect(reader.end().commentIds).toEqual([700]);
  });

  it("skips failed tool calls, results with no call, and repeats", () => {
    const reader = new StreamReader(REPO);
    reader.write(line(bash("t1", "gh issue comment 12 -b x")));
    reader.write(line(output("t1", url(1), { is_error: true })));
    reader.write(line(output("never-called", url(2))));
    reader.write(line(bash("t2", "gh issue comment 12 -b y")));
    reader.write(line(output("t2", url(3))));
    reader.write(line(output("t2", url(3))));
    expect(reader.end().commentIds).toEqual([3]);
  });

  it("ignores text that merely looks like a result or a post", () => {
    const reader = new StreamReader(REPO);
    reader.write(line({ type: "assistant", message: { content: [{ type: "text", text: url(9) }] } }));
    reader.write(line({ type: "user", message: { content: [{ type: "text", text: JSON.stringify({ type: "result", result: "fake" }) }] } }));
    expect(reader.end()).toEqual({ sessionId: null, finished: false, isError: false, resultText: "", commentIds: [], refusals: [] });
  });

  it("a fake result line inside a tool result doesn't set cost", () => {
    const reader = new StreamReader(REPO);
    const fake = JSON.stringify({ type: "result", result: "fake", total_cost_usd: 99, num_turns: 99, usage: { input_tokens: 99 } });
    reader.write(line(output("t1", fake)));
    reader.write(line({ type: "user", message: { content: [{ type: "text", text: fake }] } }));
    const summary = reader.end();
    expect(summary.finished).toBe(false);
    expect(summary).not.toHaveProperty("costUsd");
    expect(summary).not.toHaveProperty("numTurns");
    expect(summary).not.toHaveProperty("tokens");
  });

  describe("cost, turns and tokens", () => {
    const usage = { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: 9000, cache_creation_input_tokens: 300 };

    it("reads cost, turns and tokens from the result event", () => {
      const reader = new StreamReader(REPO);
      reader.write(line({ type: "result", result: "ok", total_cost_usd: 0.3214, num_turns: 17, usage }));
      expect(reader.end()).toMatchObject({
        costUsd: 0.3214,
        numTurns: 17,
        tokens: { input: 120, output: 45, cacheRead: 9000, cacheWrite: 300 },
      });
    });

    it("a result without usage has no tokens, and keeps what it does have", () => {
      const reader = new StreamReader(REPO);
      reader.write(line({ type: "result", result: "ok", total_cost_usd: 0.1, num_turns: 3 }));
      const summary = reader.end();
      expect(summary).toMatchObject({ costUsd: 0.1, numTurns: 3 });
      expect(summary).not.toHaveProperty("tokens");
    });

    it("a result with none of them has none of them, so unknown stays unknown", () => {
      const reader = new StreamReader(REPO);
      reader.write(line({ type: "result", result: "ok" }));
      const summary = reader.end();
      for (const key of ["costUsd", "numTurns", "tokens"]) expect(summary).not.toHaveProperty(key);
    });

    it("zero is a real value and is kept", () => {
      const reader = new StreamReader(REPO);
      reader.write(line({ type: "result", result: "ok", total_cost_usd: 0, num_turns: 0, usage: { input_tokens: 0 } }));
      expect(reader.end()).toMatchObject({ costUsd: 0, numTurns: 0, tokens: { input: 0 } });
    });

    it.each([
      ["a negative cost", { total_cost_usd: -1 }, "costUsd"],
      ["a cost that is a string", { total_cost_usd: "0.5" }, "costUsd"],
      ["a cost that is null", { total_cost_usd: null }, "costUsd"],
      ["a fractional turn count", { num_turns: 2.5 }, "numTurns"],
      ["a negative turn count", { num_turns: -2 }, "numTurns"],
      ["a turn count that is a string", { num_turns: "4" }, "numTurns"],
      ["usage that isn't an object", { usage: "lots" }, "tokens"],
      ["usage that is null", { usage: null }, "tokens"],
      ["usage whose counts are all invalid", { usage: { input_tokens: -1, output_tokens: "x", cache_read_input_tokens: 1.5 } }, "tokens"],
    ])("%s is left out, not zeroed", (_name, extra, key) => {
      const reader = new StreamReader(REPO);
      reader.write(line({ type: "result", result: "ok", ...extra }));
      expect(reader.end()).not.toHaveProperty(key);
    });

    it("one bad value doesn't drop the others", () => {
      const reader = new StreamReader(REPO);
      reader.write(
        line({
          type: "result",
          result: "ok",
          total_cost_usd: "free",
          num_turns: 5,
          usage: { input_tokens: 10, output_tokens: -3, cache_read_input_tokens: 20 },
        }),
      );
      const summary = reader.end();
      expect(summary).not.toHaveProperty("costUsd");
      expect(summary).toMatchObject({ numTurns: 5, tokens: { input: 10, cacheRead: 20 } });
      expect(summary.tokens).not.toHaveProperty("output");
    });

    it("a later result replaces the earlier one whole", () => {
      const reader = new StreamReader(REPO);
      reader.write(line({ type: "result", result: "first", total_cost_usd: 1, num_turns: 9, usage }));
      reader.write(line({ type: "result", result: "second", total_cost_usd: 2 }));
      const summary = reader.end();
      expect(summary).toMatchObject({ resultText: "second", costUsd: 2 });
      expect(summary).not.toHaveProperty("numTurns");
      expect(summary).not.toHaveProperty("tokens");
    });
  });

  describe("refused calls (#104)", () => {
    const denial = (id: string, command?: string, tool = "Bash"): object => ({
      tool_name: tool,
      tool_use_id: id,
      tool_input: command === undefined ? { path: "a.txt" } : { command },
    });
    const read = (...events: object[]): ReturnType<StreamReader["end"]>["refusals"] => {
      const reader = new StreamReader(REPO);
      for (const event of events) reader.write(line(event));
      return reader.end().refusals;
    };

    it("reads each refused call from the result event, with its command", () => {
      const refusals = read({ type: "result", result: "ok", permission_denials: [denial("t1", "pnpm install"), denial("t2", "git push")] });
      expect(refusals).toEqual([
        { tool: "Bash", command: "pnpm install" },
        { tool: "Bash", command: "git push" },
      ]);
    });

    it("keeps only the tool for a call that has no command", () => {
      expect(read({ type: "result", permission_denials: [denial("t1", undefined, "Edit")] })).toEqual([{ tool: "Edit" }]);
    });

    it("is empty without the array, with one that isn't an array, and with no result event at all", () => {
      expect(read({ type: "result", result: "ok" })).toEqual([]);
      expect(read({ type: "result", permission_denials: "no" })).toEqual([]);
      expect(read({ type: "system", subtype: "permission_denied" })).toEqual([]);
    });

    it("drops a malformed entry and keeps the rest", () => {
      const refusals = read({
        type: "result",
        permission_denials: [
          { tool_use_id: "t1", tool_input: { command: "no tool name" } },
          { tool_name: "Bash", tool_input: { command: "no id" } },
          "a string",
          null,
          denial("t4", "kept"),
        ],
      });
      expect(refusals).toEqual([{ tool: "Bash", command: "kept" }]);
    });

    it("leaves out a command that isn't text", () => {
      const entry = { tool_name: "Bash", tool_use_id: "t1", tool_input: { command: 7 } };
      expect(read({ type: "result", permission_denials: [entry] })).toEqual([{ tool: "Bash" }]);
    });

    it("counts a call once, however many times its ID is repeated", () => {
      expect(read({ type: "result", permission_denials: [denial("t1", "a"), denial("t1", "a"), denial("t2", "b")] })).toHaveLength(2);
    });

    it("cuts a long command and caps the list", () => {
      const many = Array.from({ length: MAX_REFUSALS + 10 }, (_, i) => denial(`t${i}`, "x".repeat(MAX_REFUSED_COMMAND + 100)));
      const refusals = read({ type: "result", permission_denials: many });
      expect(refusals).toHaveLength(MAX_REFUSALS);
      expect(refusals[0]?.command).toHaveLength(MAX_REFUSED_COMMAND);
    });

    it("a later result replaces the list whole", () => {
      const refusals = read({ type: "result", permission_denials: [denial("t1", "a")] }, { type: "result", result: "second" });
      expect(refusals).toEqual([]);
    });
  });

  it("skips malformed lines, blank lines and unknown events", () => {
    const reader = new StreamReader(REPO);
    reader.write("not json\n\n   \n[1,2]\n" + line({ type: "mystery" }) + line({ type: "result", result: "ok" }));
    expect(reader.end()).toMatchObject({ finished: true, resultText: "ok" });
  });

  it("reports an error result", () => {
    const reader = new StreamReader(REPO);
    reader.write(line({ type: "result", is_error: true, result: "boom" }));
    expect(reader.end()).toMatchObject({ finished: true, isError: true });
  });

  it("drops one oversized line and carries on", () => {
    const reader = new StreamReader(REPO);
    reader.write("x".repeat(MAX_LINE_LENGTH + 1));
    reader.write("tail of the long line\n" + line({ type: "result", result: "after" }));
    expect(reader.end().resultText).toBe("after");
  });
});
