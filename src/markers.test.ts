import { describe, expect, it } from "vitest";
import { AUTO_FIT_MARKER, blockingCounts, isOutOfScope, lastMarker, OUT_OF_SCOPE_MARKER, parseMarkers, planFit } from "./markers.js";

describe("blockingCounts (#190)", () => {
  const zero = "failing-check=0 acceptance-not-met=0 bug=0 missing-test=0 docs=0 scope=0 other=0";
  const some = "failing-check=0 acceptance-not-met=1 bug=2 missing-test=0 docs=0 scope=0 other=0";
  const line = (pairs: string): string => `<!-- krispy:blocking ${pairs} -->`;
  const review = (...lines: string[]): string => ["Review.", "", ...lines, `<!-- krispy:verdict=changes sha=${"a".repeat(40)} -->`].join("\n");
  const counted = { "failing-check": 0, "acceptance-not-met": 1, bug: 2, "missing-test": 0, docs: 0, scope: 0, other: 0 };

  it("reads every kind, in any order, with Windows line endings", () => {
    expect(blockingCounts(review(line(some)), "changes")).toEqual(counted);
    expect(blockingCounts(review(`  ${line(some.split(" ").reverse().join(" "))}  `).replace(/\n/g, "\r\n"), "changes")).toEqual(counted);
  });

  it("reads all zeros on an approval", () => {
    expect(blockingCounts(review(line(zero)), "approve")).toMatchObject({ bug: 0, other: 0 });
  });

  it.each([
    ["no line", review()],
    ["a repeated line", review(line(some), line(some))],
    ["a second, malformed mention", review(line(some), "<!--krispy:blocking-->")],
    ["a fenced line", review("```", line(some), "```")],
    ["a line inside a sentence", review(`see ${line(some)}`)],
    ["a missing kind", review(line(some.replace(" other=0", "")))],
    ["an unknown kind", review(line(some.replace("other=0", "style=0")))],
    ["a doubled kind", review(line(some.replace("other=0", "bug=2")))],
    ["an extra word", review(line(`${some} please`))],
    ["a negative number", review(line(some.replace("bug=2", "bug=-2")))],
    ["a decimal", review(line(some.replace("bug=2", "bug=2.0")))],
    ["a number too large", review(line(some.replace("bug=2", "bug=1000")))],
    ["a word for a number", review(line(some.replace("bug=2", "bug=two")))],
    ["changes with nothing blocking", review(line(zero))],
  ])("records nothing for %s", (_name, body) => {
    expect(blockingCounts(body, "changes")).toBeUndefined();
  });

  it("records nothing for an approval that counts a blocking finding", () => {
    expect(blockingCounts(review(line(some)), "approve")).toBeUndefined();
  });

  it("leaves the verdict as it reads without the line, whatever the line holds", () => {
    const without = parseMarkers(review());
    expect(without).toHaveLength(1);
    for (const body of [review(line(some)), review(line("nonsense")), review("<!-- krispy:blocking -->")]) {
      expect(parseMarkers(body)).toEqual(without);
    }
  });
});

describe("planFit (#177)", () => {
  const plan = "<!-- krispy:plan id=p12-202601011200 -->";
  const unfit = "<!-- krispy:auto=unfit -->";
  const comment = (...lines: string[]): string => ["The plan.", "", ...lines].join("\n");

  it("is true only with the fit line just above the plan marker", () => {
    expect(planFit(comment(AUTO_FIT_MARKER, plan))).toBe(true);
    expect(planFit(comment(`  ${AUTO_FIT_MARKER}  `, "", plan, "", "").replace(/\n/g, "\r\n"))).toBe(true);
    expect(planFit(comment("```", unfit, "```", AUTO_FIT_MARKER, plan))).toBe(true);
  });

  it.each([
    ["unfit", comment(unfit, plan)],
    ["no marker", comment(plan)],
    ["a marker higher up", comment(AUTO_FIT_MARKER, "A warning.", plan)],
    ["a marker below the plan marker", comment(plan, AUTO_FIT_MARKER)],
    ["a repeated marker", comment(AUTO_FIT_MARKER, AUTO_FIT_MARKER, plan)],
    ["both markers", comment(unfit, "text", AUTO_FIT_MARKER, plan)],
    ["a malformed second marker", comment("<!--krispy:auto=unfit-->", AUTO_FIT_MARKER, plan)],
    ["a malformed marker", comment("<!-- krispy:auto=fit yes -->", plan)],
    ["a marker inside a sentence", comment(`It is ${AUTO_FIT_MARKER}`, plan)],
    ["a fenced marker", comment("```", AUTO_FIT_MARKER, "```", plan)],
    ["a fence left open", comment("```", AUTO_FIT_MARKER, plan)],
    ["no plan marker", comment(AUTO_FIT_MARKER)],
    ["an empty comment", ""],
  ])("is false for %s", (_name, body) => {
    expect(planFit(body)).toBe(false);
  });

  it("leaves the plan as the comment's marker", () => {
    expect(parseMarkers(comment(AUTO_FIT_MARKER, plan))).toEqual([{ kind: "plan", id: "p12-202601011200" }]);
  });
});

const SHA = "a".repeat(40);
const PLAN = "p12-202611290648";

describe("isOutOfScope (#176)", () => {
  const finding = (tag: string, ...lines: string[]): string => [`**[${tag}]** 🟡 Make this configurable.`, ...lines].join("\n");

  it("is true for a non-blocking finding with the marker as a whole line", () => {
    expect(isOutOfScope(finding("non-blocking", "", OUT_OF_SCOPE_MARKER))).toBe(true);
    expect(isOutOfScope(finding("non-blocking", `  ${OUT_OF_SCOPE_MARKER}  `).replace(/\n/g, "\r\n"))).toBe(true);
  });

  it.each([
    ["no marker", finding("non-blocking")],
    ["a blocking finding", finding("blocking", OUT_OF_SCOPE_MARKER)],
    ["no tag", `Make this configurable.\n${OUT_OF_SCOPE_MARKER}`],
    ["the marker inline", finding("non-blocking", `see ${OUT_OF_SCOPE_MARKER} here`)],
    ["the marker quoted", finding("non-blocking", `> ${OUT_OF_SCOPE_MARKER}`)],
    ["the marker in a code fence", finding("non-blocking", "```", OUT_OF_SCOPE_MARKER, "```")],
    ["a malformed marker", finding("non-blocking", "<!-- krispy:scope=inside -->")],
    ["nothing at all", ""],
  ])("is false for %s", (_name, body) => {
    expect(isOutOfScope(body)).toBe(false);
  });

  it("is not a marker a run or a verdict could be read from", () => {
    expect(parseMarkers(OUT_OF_SCOPE_MARKER)).toEqual([]);
  });
});

describe("parseMarkers", () => {
  it.each([
    [`<!-- krispy:plan id=${PLAN} -->`, { kind: "plan", id: PLAN }],
    [`<!-- krispy:approve plan=${PLAN} -->`, { kind: "approve", plan: PLAN }],
    ["<!-- krispy:result=blocked -->", { kind: "result", value: "blocked" }],
    ["<!-- krispy:result=question -->", { kind: "result", value: "question" }],
    ["<!-- krispy:result=pr pr=31 -->", { kind: "result", value: "pr", pr: 31 }],
    [`<!-- krispy:verdict=approve sha=${SHA} -->`, { kind: "verdict", value: "approve", sha: SHA }],
    [`<!-- krispy:verdict=changes sha=${SHA} -->`, { kind: "verdict", value: "changes", sha: SHA }],
  ])("parses %s", (line, expected) => {
    expect(parseMarkers(line)).toEqual([expected]);
  });

  it("accepts a 64-character SHA", () => {
    const sha = "b".repeat(64);
    expect(parseMarkers(`<!-- krispy:verdict=approve sha=${sha} -->`)).toEqual([
      { kind: "verdict", value: "approve", sha },
    ]);
  });

  it("finds markers among other text, in order, with CRLF line endings", () => {
    const body = `Plan text\r\n\r\n<!-- krispy:plan id=${PLAN} -->\r\nmore\r\n<!-- krispy:result=question -->\r\n`;
    expect(parseMarkers(body).map((m) => m.kind)).toEqual(["plan", "result"]);
  });

  it("tolerates whitespace around the line but not inside the marker", () => {
    expect(parseMarkers(`   <!-- krispy:plan id=${PLAN} -->  `)).toHaveLength(1);
    expect(parseMarkers(`<!--  krispy:plan id=${PLAN} -->`)).toEqual([]);
    expect(parseMarkers(`<!-- krispy:plan  id=${PLAN} -->`)).toEqual([]);
  });

  it("ignores a marker that isn't the whole line", () => {
    expect(parseMarkers(`see <!-- krispy:plan id=${PLAN} --> here`)).toEqual([]);
    expect(parseMarkers(`> <!-- krispy:plan id=${PLAN} -->`)).toEqual([]);
  });

  it.each([
    ["backtick fence", "```\n<!-- krispy:result=question -->\n```"],
    ["tilde fence", "~~~\n<!-- krispy:result=question -->\n~~~"],
    ["fence with a language", "```md\n<!-- krispy:result=question -->\n```"],
    ["longer fence holding a shorter one", "````\n```\n<!-- krispy:result=question -->\n```\n````"],
    ["unclosed fence", "```\n<!-- krispy:result=question -->"],
    ["indented fence", "  ```\n<!-- krispy:result=question -->\n  ```"],
  ])("ignores a marker inside a %s", (_name, body) => {
    expect(parseMarkers(body)).toEqual([]);
  });

  it("counts a marker again once the fence has closed", () => {
    const body = "```\n<!-- krispy:result=blocked -->\n```\n<!-- krispy:result=question -->";
    expect(parseMarkers(body)).toEqual([{ kind: "result", value: "question" }]);
  });

  it("does not let a different fence character close a fence", () => {
    expect(parseMarkers("```\n~~~\n<!-- krispy:result=question -->\n~~~")).toEqual([]);
  });

  it.each([
    ["unknown kind", "<!-- krispy:merge now -->"],
    ["unknown result", "<!-- krispy:result=done -->"],
    ["result=pr without a number", "<!-- krispy:result=pr -->"],
    ["result=pr with a bad number", "<!-- krispy:result=pr pr=abc -->"],
    ["result=pr with zero", "<!-- krispy:result=pr pr=0 -->"],
    ["blocked with a stray pair", "<!-- krispy:result=blocked pr=3 -->"],
    ["plan without an id", "<!-- krispy:plan -->"],
    ["plan with a bad id", "<!-- krispy:plan id=latest -->"],
    ["plan with an extra pair", `<!-- krispy:plan id=${PLAN} extra=1 -->`],
    ["plan with a repeated key", `<!-- krispy:plan id=${PLAN} id=${PLAN} -->`],
    ["plan with a value on the head", `<!-- krispy:plan=x id=${PLAN} -->`],
    ["approve with a bad plan", "<!-- krispy:approve plan=nope -->"],
    ["verdict with a short SHA", "<!-- krispy:verdict=approve sha=abc1234 -->"],
    ["verdict with an uppercase SHA", `<!-- krispy:verdict=approve sha=${"A".repeat(40)} -->`],
    ["verdict with an unknown value", `<!-- krispy:verdict=merge sha=${SHA} -->`],
    ["verdict with no SHA", "<!-- krispy:verdict=approve -->"],
    ["a pair that tries to set the value", `<!-- krispy:verdict=changes value=approve sha=${SHA} -->`],
    ["a pair that tries to set the kind", `<!-- krispy:plan kind=result id=${PLAN} -->`],
    ["an empty marker", "<!-- krispy: -->"],
  ])("drops a malformed marker: %s", (_name, line) => {
    expect(parseMarkers(line)).toEqual([]);
  });

  it("keeps the good markers when a bad one sits between them", () => {
    const body = `<!-- krispy:result=blocked -->\n<!-- krispy:bogus -->\n<!-- krispy:result=question -->`;
    expect(parseMarkers(body)).toEqual([
      { kind: "result", value: "blocked" },
      { kind: "result", value: "question" },
    ]);
  });
});

describe("lastMarker", () => {
  it("returns the last marker of the kind", () => {
    const body = `<!-- krispy:plan id=p1-202611290001 -->\n<!-- krispy:plan id=${PLAN} -->\n<!-- krispy:result=question -->`;
    expect(lastMarker(body, "plan")).toEqual({ kind: "plan", id: PLAN });
    expect(lastMarker(body, "verdict")).toBeUndefined();
  });
});
