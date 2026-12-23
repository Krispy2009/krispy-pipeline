/**
 * Human commands in comments (ADR 0003). Pure: no I/O. Parsing says what a comment asks for; whether the author may ask
 * is decided by numeric ID in `decide()`.
 *
 * A command is the first non-empty line of the comment, outside a fenced block. `/approve` is strict (it starts a
 * build): bare, or followed by exactly one plan ID. Anything else after it is not an approval.
 *
 * `/checked` (#100) is stricter still: it confirms a phone check only when it is the whole comment.
 *
 * `/answer` carries a decision as free text, on the command's line or below it. Only whether there is any text is read
 * here (`hasText`): the text itself never leaves the comment, because the agent reads the comment, not a copy (#63).
 */

export type Command =
  | { name: "approve"; planId?: string }
  | { name: "answer"; hasText: boolean }
  | { name: "retry" }
  | { name: "checked" }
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
  // `/checked` lets a merge go ahead (#100), so it is the whole comment: "/checked" with a note below it confirms nothing.
  if (body.trim() === "/checked") return { name: "checked" };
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

// ---- Near misses (#87) ----

export type CommandName = Command["name"];

const COMMAND_NAMES: readonly CommandName[] = ["approve", "changes", "answer", "stop", "retry", "checked"];

/** The word after the slash: letters only, then closing punctuation, then a space or the end of the line. */
const NEAR_MISS = /^\/([A-Za-z]+)[.,!?;:]*(?:[ \t]|$)/;

/** Ordinary words one edit away from a command. A comment that starts with one of them is prose, not a typo. */
const ORDINARY_WORDS: ReadonlySet<string> = new Set(["shop", "step", "slop", "stow", "top", "atop", "charges", "chances", "retro", "checker"]);

/** Whether `a` and `b` are one edit apart: a letter missing, extra or wrong, or two neighbours swapped. */
function oneEditApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  const restA = a.slice(start);
  const restB = b.slice(start);
  if (restA.length === restB.length) {
    if (restA.slice(1) === restB.slice(1)) return true;
    return restA.length >= 2 && restA[0] === restB[1] && restA[1] === restB[0] && restA.slice(2) === restB.slice(2);
  }
  return restA.length > restB.length ? restA.slice(1) === restB : restB.slice(1) === restA;
}

/**
 * The command a comment looks like it was meant to be, though `parseCommand` doesn't accept it, or `undefined`. It reads the
 * same line `parseCommand` does (the first non-empty one, outside a fence) and decides nothing itself: the caller only uses
 * it to say, once, that the comment wasn't understood. It prefers silence: the first word must be letters only, so paths
 * (`/api/users`) and file names (`/stop.txt`) don't count, and it must be a command or one edit away from one.
 */
export function nearMiss(body: string): CommandName | undefined {
  if (parseCommand(body) !== undefined) return undefined;
  const first = body.split(/\r?\n/).find((line) => line.trim() !== "");
  if (first === undefined || FENCE.test(first)) return undefined;
  const word = NEAR_MISS.exec(first.trim())?.[1]?.toLowerCase();
  if (word === undefined) return undefined;
  const exact = COMMAND_NAMES.find((name) => name === word);
  if (exact !== undefined) return exact;
  if (ORDINARY_WORDS.has(word)) return undefined;
  return COMMAND_NAMES.find((name) => oneEditApart(word, name));
}
