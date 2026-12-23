import { describe, expect, it } from "vitest";
import { nearMiss, parseCommand } from "./commands.js";

const PLAN = "p12-202611290648";

describe("parseCommand", () => {
  it.each([
    ["/approve", { name: "approve" }],
    ["  /approve  ", { name: "approve" }],
    ["\n\n/approve\nlooks good", { name: "approve" }],
    [`/approve ${PLAN}`, { name: "approve", planId: PLAN }],
    ["/approve\r\nthanks", { name: "approve" }],
    ["/changes", { name: "changes" }],
    ["/changes please split step 3", { name: "changes" }],
    ["/answer use the second option", { name: "answer", hasText: true }],
    ["/answer\nuse the second option", { name: "answer", hasText: true }],
    ["/answer\r\n\r\n  option B  ", { name: "answer", hasText: true }],
    ["/answer", { name: "answer", hasText: false }],
    ["/answer   \n\n  \n", { name: "answer", hasText: false }],
    ["/stop", { name: "stop" }],
    ["/retry", { name: "retry" }],
    ["/retry please", { name: "retry" }],
    ["/checked", { name: "checked" }],
    ["\n  /checked  \n", { name: "checked" }],
  ])("reads %j", (body, expected) => {
    expect(parseCommand(body)).toEqual(expected);
  });

  it.each([
    ["no command", "looks fine to me"],
    ["an empty comment", ""],
    ["a command that isn't first", "thanks\n/approve"],
    ["a quoted command", "> /approve"],
    ["a command inside a fence", "```\n/approve\n```"],
    ["an approval followed by more words", "/approve but only if CI is green"],
    ["an approval with a bad plan ID", "/approve latest"],
    ["an approval with two plan IDs", `/approve ${PLAN} ${PLAN}`],
    ["a longer command name", "/approved"],
    ["a longer command name with a dash", "/changes-requested"],
    ["an unknown command", "/merge"],
    ["a command in the middle of a line", "please /approve"],
    ["a confirmation followed by words (#100)", "/checked it is broken"],
    ["a confirmation with a note below it (#100)", "/checked\nbut payments are broken"],
    ["a quoted confirmation (#100)", "> /checked"],
  ])("ignores %s", (_name, body) => {
    expect(parseCommand(body)).toBeUndefined();
  });
});

describe("nearMiss (#87)", () => {
  it.each([
    ["/approve.", "approve"],
    ["/approve!", "approve"],
    ["/approve please", "approve"],
    ["/approve latest", "approve"],
    [`/approve ${PLAN} ${PLAN}`, "approve"],
    ["/Approve", "approve"],
    ["/APPROVE.", "approve"],
    ["/aprove", "approve"],
    ["/approved", "approve"],
    ["/aprpove", "approve"],
    ["/appove now", "approve"],
    ["/apporve", "approve"],
    ["\n\n/approve.\nthanks", "approve"],
    ["  /approve.  ", "approve"],
    ["/change", "changes"],
    ["/changes.", "changes"],
    ["/chnages please", "changes"],
    ["/answers B", "answer"],
    ["/anwser B", "answer"],
    ["/answer.", "answer"],
    ["/retry!", "retry"],
    ["/Retry", "retry"],
    ["/retyr", "retry"],
    ["/rerty", "retry"],
    ["/stop.", "stop"],
    ["/stoop", "stop"],
    ["/stop!!", "stop"],
    ["/checked.", "checked"],
    ["/checked it is broken", "checked"],
    ["/checked\nbut payments are broken", "checked"],
    ["/cheked", "checked"],
  ])("reads %j as a mistyped %s", (body, expected) => {
    expect(nearMiss(body)).toBe(expected);
  });

  it.each([
    ["an ordinary comment", "looks fine to me"],
    ["an empty comment", ""],
    ["a blank comment", "  \n \n"],
    ["a bare slash", "/"],
    ["a path", "/api/users"],
    ["a path that starts with a command", "/approve/foo"],
    ["a file name", "/stop.txt"],
    ["a longer name with a dash", "/changes-requested"],
    ["a name with an underscore", "/retry_now"],
    ["a name with a digit", "/retry2"],
    ["an unrelated command", "/merge"],
    ["two edits away", "/aproove"],
    ["two letters missing", "/appve"],
    ["a word one edit from /stop", "/shop"],
    ["a word one edit from /stop (step)", "/step by step"],
    ["a word one edit from /stop (top)", "/top"],
    ["a word one edit from /retry", "/retro"],
    ["a word one edit from /changes", "/charges"],
    ["a word one edit from /changes (chances)", "/chances are"],
    ["a command that isn't first", "thanks\n/approve."],
    ["a quoted command", "> /approve."],
    ["a command inside a fence", "```\n/approve.\n```"],
    ["a tilde fence", "~~~\n/retry!\n~~~"],
    ["a command in the middle of a line", "please /approve."],
    ["a URL", "https://example.com/approve."],
    ["punctuation before the slash", "(/approve.)"],
    ["a word one edit from /checked (#100)", "/checker"],
  ])("says nothing about %s", (_name, body) => {
    expect(nearMiss(body)).toBeUndefined();
  });

  it.each([
    "/approve",
    `/approve ${PLAN}`,
    "/approve\nlooks good",
    "/changes",
    "/changes please split step 3",
    "/answer use the second option",
    "/answer\nuse the second option",
    "/answer",
    "/stop",
    "/retry",
    "/retry please",
  ])("says nothing about %j, which parseCommand accepts", (body) => {
    expect(parseCommand(body)).toBeDefined();
    expect(nearMiss(body)).toBeUndefined();
  });
});
