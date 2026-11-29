/**
 * Human commands in comments (ADR 0003). Pure: no I/O. Parsing says what a comment asks for; whether the author may ask
 * is decided by numeric ID in `decide()`.
 *
 * A command is the first non-empty line of the comment, outside a fenced block. `/approve` is strict (it starts a
 * build): bare, or followed by exactly one plan ID. Anything else after it is not an approval.
 */

export type Command =
  | { name: "approve"; planId?: string }
  | { name: "changes" | "answer" | "stop" | "retry" };

const APPROVE = /^\/approve(?:[ \t]+(p\d+-\d{12}))?$/;
const OTHER = /^\/(changes|answer|stop|retry)(?:[ \t]|$)/;
const FENCE = /^\s*(`{3,}|~{3,})/;

export function parseCommand(body: string): Command | undefined {
  const first = body.split(/\r?\n/).find((line) => line.trim() !== "");
  if (first === undefined || FENCE.test(first)) return undefined;
  const line = first.trim();
  const approve = APPROVE.exec(line);
  if (approve) return approve[1] === undefined ? { name: "approve" } : { name: "approve", planId: approve[1] };
  const other = OTHER.exec(line);
  const name = other?.[1];
  if (name === "changes" || name === "answer" || name === "stop" || name === "retry") return { name };
  return undefined;
}
