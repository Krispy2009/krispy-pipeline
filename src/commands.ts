/**
 * Human commands in comments (ADR 0003). Pure: no I/O. Parsing says what a comment asks for; whether the author may ask
 * is decided by numeric ID in `decide()`.
 *
 * A command is the first non-empty line of the comment, outside a fenced block. `/approve` is strict (it starts a
 * build): bare, or followed by exactly one plan ID. Anything else after it is not an approval.
 *
 * `/answer` carries a decision as free text, on the command's line or below it. Only whether there is any text is read
 * here (`hasText`): the text itself never leaves the comment, because the agent reads the comment, not a copy (#63).
 */

export type Command =
  | { name: "approve"; planId?: string }
  | { name: "answer"; hasText: boolean }
  | { name: "retry" }
  | { name: "changes" | "stop" };

const APPROVE = /^\/approve(?:[ \t]+(p\d+-\d{12}))?$/;
const OTHER = /^\/(changes|answer|stop|retry)(?:[ \t]|$)/;
const FENCE = /^\s*(`{3,}|~{3,})/;

export function parseCommand(body: string): Command | undefined {
  const lines = body.split(/\r?\n/);
  const at = lines.findIndex((line) => line.trim() !== "");
  const first = lines[at];
  if (first === undefined || FENCE.test(first)) return undefined;
  const line = first.trim();
  const approve = APPROVE.exec(line);
  if (approve) return approve[1] === undefined ? { name: "approve" } : { name: "approve", planId: approve[1] };
  const other = OTHER.exec(line);
  const name = other?.[1];
  if (name === "answer") {
    const sameLine = line.slice("/answer".length).trim() !== "";
    return { name, hasText: sameLine || lines.slice(at + 1).some((later) => later.trim() !== "") };
  }
  if (name === "retry") return { name };
  if (name === "changes" || name === "stop") return { name };
  return undefined;
}
