import { z } from "zod";
import { BLOCKING_KINDS, type BlockingCounts } from "./state.js";

/**
 * The `<!-- krispy:… -->` markers the agent commands write into comments and reviews (see `claude/`). Pure: no I/O.
 *
 * A marker counts only when it is the whole of a line (surrounding whitespace aside) and sits outside a fenced code
 * block, so a quoted log or a pasted comment can't forge one. Anything malformed is dropped. A marker is still only
 * text: who may act on it is decided elsewhere, by numeric ID and the run ledger (ADR 0003).
 */

const planId = z.string().regex(/^p\d+-\d{12}$/, "must look like p<issue>-<YYYYMMDDHHmm>");
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, "must be a full lowercase commit SHA");
const prNumber = z.number().int().positive();

const planMarker = z.strictObject({ kind: z.literal("plan"), id: planId });
const approveMarker = z.strictObject({ kind: z.literal("approve"), plan: planId });
const resultMarker = z.union([
  z.strictObject({ kind: z.literal("result"), value: z.enum(["blocked", "question"]) }),
  z.strictObject({ kind: z.literal("result"), value: z.literal("pr"), pr: prNumber }),
]);
const verdictMarker = z.strictObject({
  kind: z.literal("verdict"),
  value: z.enum(["approve", "changes"]),
  sha,
});

/** Parses a marker and its own output alike: `pr` is a number once parsed. */
export const markerSchema = z.union([planMarker, approveMarker, resultMarker, verdictMarker]);

export type Marker = z.output<typeof markerSchema>;
export type MarkerKind = Marker["kind"];

const LINE = /^<!-- krispy:(\S.*?) -->$/;
const FENCE_OPEN = /^\s*(`{3,}|~{3,})/;
const RESERVED = new Set(["kind", "value"]);
const PR_NUMBER = /^[1-9]\d{0,9}$/;

/** `key=value` tokens after the head token. Undefined when one is malformed, repeated or reserved. */
function pairs(tokens: string[]): Record<string, string | number> | undefined {
  const result: Record<string, string | number> = {};
  for (const token of tokens) {
    const eq = token.indexOf("=");
    if (eq <= 0) return undefined;
    const key = token.slice(0, eq);
    if (RESERVED.has(key) || Object.hasOwn(result, key)) return undefined;
    const value = token.slice(eq + 1);
    // `pr` is the only numeric attribute; anything that isn't a plain number stays a string and fails validation.
    result[key] = key === "pr" && PR_NUMBER.test(value) ? Number(value) : value;
  }
  return result;
}

function candidate(inner: string): unknown {
  const [head = "", ...rest] = inner.split(" ");
  const attrs = pairs(rest);
  if (attrs === undefined) return undefined;
  const eq = head.indexOf("=");
  const name = eq === -1 ? head : head.slice(0, eq);
  const value = eq === -1 ? undefined : head.slice(eq + 1);
  switch (name) {
    case "plan":
    case "approve":
      return value === undefined ? { ...attrs, kind: name } : undefined;
    case "result":
    case "verdict":
      return value === undefined ? undefined : { ...attrs, kind: name, value };
    default:
      return undefined;
  }
}

/** Every line of `body`, saying whether it belongs to a fenced code block (the fences themselves included). */
export function fencedLines(body: string): { text: string; fenced: boolean }[] {
  let fence: string | undefined;
  return body.split(/\r?\n/).map((text) => {
    const open = FENCE_OPEN.exec(text);
    if (fence === undefined) {
      fence = open?.[1];
      return { text, fenced: fence !== undefined };
    }
    // A fence closes on a line of the same character, at least as long, with nothing else on it.
    const char = fence.charAt(0);
    const closes = open?.[1] !== undefined && open[1].startsWith(char) && open[1].length >= fence.length;
    if (closes && text.trim() === open[1]) fence = undefined;
    return { text, fenced: true };
  });
}

/** Every well-formed marker in `body`, in order, skipping fenced code. */
export function parseMarkers(body: string): Marker[] {
  const markers: Marker[] = [];
  for (const { text, fenced } of fencedLines(body)) {
    if (fenced) continue;
    const match = LINE.exec(text.trim());
    if (match?.[1] === undefined) continue;
    const parsed = markerSchema.safeParse(candidate(match[1]));
    if (parsed.success) markers.push(parsed.data);
  }
  return markers;
}

/** The line the reviewer adds to a `[non-blocking]` finding that belongs outside the PR (#176). */
export const OUT_OF_SCOPE_MARKER = "<!-- krispy:scope=outside -->";

/**
 * True when a finding's text is a `[non-blocking]` one that says it belongs outside the PR (#176). Anything else, a
 * `[blocking]` finding included, is in scope, so it still gets the extra fix. It is not a `Marker`: a run's and a
 * verdict's readers take the last marker of a text, and this one must never stand in for theirs.
 *
 * It says nothing about who wrote the text: `decide()` counts it only on a thread it ties to a trusted verdict review.
 */
export function isOutOfScope(body: string): boolean {
  if (!body.trimStart().startsWith("**[non-blocking]**")) return false;
  return fencedLines(body).some(({ text, fenced }) => !fenced && text.trim() === OUT_OF_SCOPE_MARKER);
}

/** The line a plan carries when its planner found nothing that needs a person first (#177). */
export const AUTO_FIT_MARKER = "<!-- krispy:auto=fit -->";

/**
 * True when a plan comment says it may be auto-approved (#177): its last line is the plan marker, the line just above is
 * `AUTO_FIT_MARKER`, and no other `krispy:auto` line sits outside fenced code. `unfit`, a missing, repeated or misplaced
 * marker, and anything malformed are all `false`. Like the scope marker it is not a `Marker`, so it never stands in for
 * a run's or a verdict's last marker.
 *
 * It says nothing about who wrote the text: `decide()` reads it only from the plan of a recorded `pickup` run.
 */
export function planFit(body: string): boolean {
  const lines = fencedLines(body).filter(({ text }) => text.trim() !== "");
  const [above, last] = [lines.at(-2), lines.at(-1)];
  if (above === undefined || last === undefined || above.fenced || last.fenced) return false;
  if (above.text.trim() !== AUTO_FIT_MARKER || lastMarker(last.text.trim(), "plan") === undefined) return false;
  return lines.filter(({ text, fenced }) => !fenced && text.includes("krispy:auto")).length === 1;
}

const BLOCKING_LINE = /^<!-- krispy:blocking (.+) -->$/;
const BLOCKING_PAIR = /^([a-z-]+)=(\d{1,3})$/;

/**
 * The counts of a review's blocking findings per kind (#190), from the line the reviewer writes above its verdict. It
 * returns them only when exactly one line outside fenced code mentions `krispy:blocking`, that line is the whole marker
 * with every kind exactly once, and the counts agree with `verdict` (none on an `approve`, some on `changes`). Anything
 * else is `undefined`, which means "not recorded" and never zero.
 *
 * Like the scope marker it is not a `Marker`, so verdicts are read as before, whatever this line holds. It says nothing
 * about who wrote the text: it is read only from a trusted verdict review.
 */
export function blockingCounts(body: string, verdict: "approve" | "changes"): BlockingCounts | undefined {
  const lines = fencedLines(body).filter(({ text, fenced }) => !fenced && text.includes("krispy:blocking"));
  const inner = lines.length === 1 ? BLOCKING_LINE.exec(lines[0]?.text.trim() ?? "")?.[1] : undefined;
  if (inner === undefined) return undefined;
  const tokens = inner.split(" ");
  if (tokens.length !== BLOCKING_KINDS.length) return undefined;
  const counts: BlockingCounts = {};
  let total = 0;
  for (const token of tokens) {
    const [, name, value] = BLOCKING_PAIR.exec(token) ?? [];
    const kind = BLOCKING_KINDS.find((known) => known === name);
    if (kind === undefined || Object.hasOwn(counts, kind)) return undefined;
    counts[kind] = Number(value);
    total += Number(value);
  }
  return (verdict === "approve") === (total === 0) ? counts : undefined;
}

/** The last marker of `kind` in `body`, if any. */
export function lastMarker<K extends MarkerKind>(body: string, kind: K): Extract<Marker, { kind: K }> | undefined {
  const found = parseMarkers(body).filter((m): m is Extract<Marker, { kind: K }> => m.kind === kind);
  return found.at(-1);
}
