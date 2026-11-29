import { z } from "zod";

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

/** Every well-formed marker in `body`, in order, skipping fenced code. */
export function parseMarkers(body: string): Marker[] {
  const markers: Marker[] = [];
  let fence: string | undefined;
  for (const raw of body.split(/\r?\n/)) {
    const open = FENCE_OPEN.exec(raw);
    if (fence === undefined) {
      if (open?.[1] !== undefined) {
        fence = open[1];
        continue;
      }
    } else {
      // A fence closes on a line of the same character, at least as long, with nothing else on it.
      const char = fence.charAt(0);
      const closes = open?.[1] !== undefined && open[1].startsWith(char) && open[1].length >= fence.length;
      if (closes && raw.trim() === open[1]) fence = undefined;
      continue;
    }
    const match = LINE.exec(raw.trim());
    if (match?.[1] === undefined) continue;
    const parsed = markerSchema.safeParse(candidate(match[1]));
    if (parsed.success) markers.push(parsed.data);
  }
  return markers;
}

/** The last marker of `kind` in `body`, if any. */
export function lastMarker<K extends MarkerKind>(body: string, kind: K): Extract<Marker, { kind: K }> | undefined {
  const found = parseMarkers(body).filter((m): m is Extract<Marker, { kind: K }> => m.kind === kind);
  return found.at(-1);
}
