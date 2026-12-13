import { describe, expect, it } from "vitest";
import { parseCommand } from "./commands.js";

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
  ])("ignores %s", (_name, body) => {
    expect(parseCommand(body)).toBeUndefined();
  });
});
