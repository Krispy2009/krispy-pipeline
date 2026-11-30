import { describe, expect, it } from "vitest";
import { isSingleCommand, MAX_LINE_LENGTH, postedCommentId, StreamReader } from "./stream.js";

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
    expect(reader.end()).toEqual({ sessionId: null, finished: false, isError: false, resultText: "", commentIds: [] });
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
