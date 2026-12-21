import type { HandbackKind, HandbackSubject, RunRecord } from "./state.js";

/**
 * What the ledger says about hand-backs (#122). A hand-back is recorded once and never said again, so every decision that
 * could post one asks `handedBack()` first. The question is "was this kind already said for this PR and head?", and the
 * answer is read from the record's `handback` field. A record written before the field existed is read through the one
 * fallback at the bottom of this file, which holds the rules as they were: a marker in `failedRunId`, or, for a record with
 * neither, the `review` runs of its head recorded before it (#81).
 *
 * This is the only file that knows the marker strings. `failedRunId` is still written beside `handback`, so a launcher
 * without the field dedupes exactly as before.
 */

/** The three kinds that tell a person about one run, once. The run's ID is in `failedRunId`, not in `handback`. */
const RUN_KINDS: ReadonlySet<HandbackKind> = new Set(["failed-run", "question-unposted", "interrupted"]);

/** What a decision asks about: a kind and where it applies, or a run ID for the three run kinds. */
export type HandbackQuestion = HandbackSubject & { runId?: string };

/** The fields a decision adds so the launcher records a hand-back: the subject, and the old marker or run ID. */
export interface HandbackFields {
  handback: HandbackSubject;
  failedRunId?: string;
}

/**
 * The old `failedRunId` of a kind, or `undefined` for a kind that never had one (`plan-rounds`, `merge-gate`, and the run
 * kinds, whose `failedRunId` is the run's own ID). Written beside `handback` so an older launcher reads it as before.
 */
export function legacyMarker(subject: HandbackSubject): string | undefined {
  const { kind, pr, headSha, baseSha } = subject;
  switch (kind) {
    case "reviews-used":
      return "reviews-used";
    case "no-verdict":
    case "fix-no-push":
    case "checks-failing":
    case "checks-stuck":
      return `${kind}:${pr}:${headSha}`;
    case "conflict-no-reviews":
      return `conflict:${pr}`;
    case "conflict-left":
      return `conflict-left:${pr}:${headSha}:${baseSha}`;
    case "followup-failed":
      return `followup:${pr}`;
    case "followup-new":
      return `followup-new:${pr}`;
    default:
      return undefined;
  }
}

/** What a decision spreads into its hand-back: the subject, with the marker it has always carried. */
export function handbackFields(subject: HandbackSubject): HandbackFields {
  const marker = legacyMarker(subject);
  return { handback: subject, ...(marker === undefined ? {} : { failedRunId: marker }) };
}

/** As `handbackFields`, for a hand-back about one run: its ID is the `failedRunId`. */
export function runHandbackFields(subject: HandbackSubject, runId: string): HandbackFields {
  return { handback: subject, failedRunId: runId };
}

/** True when `runs` already holds a hand-back of this kind for this PR, head and base (or run). */
export function handedBack(runs: readonly RunRecord[], about: HandbackQuestion): boolean {
  return runs.some((record) => record.command === "handback" && says(runs, record, about));
}

function says(runs: readonly RunRecord[], record: RunRecord, about: HandbackQuestion): boolean {
  if (RUN_KINDS.has(about.kind)) return about.runId !== undefined && record.failedRunId === about.runId;
  const found = record.handback;
  if (found === undefined) return legacySays(runs, record, about);
  if (found.kind !== about.kind) return false;
  switch (about.kind) {
    case "plan-rounds":
    case "reviews-used":
      return true;
    case "no-verdict":
    case "merge-gate":
      return found.headSha === about.headSha;
    case "conflict-no-reviews":
    case "followup-failed":
    case "followup-new":
      return found.pr === about.pr;
    case "conflict-left":
      return found.pr === about.pr && found.headSha === about.headSha && found.baseSha === about.baseSha;
    default:
      return found.pr === about.pr && found.headSha === about.headSha;
  }
}

// ---- The fallback: a record from before #122 ----

type LegacyKind = "cap" | "unrecorded" | "gate" | "other";

/**
 * What a recorded `handback` was about (#81), for a record with no `handback` field. A record with a `failedRunId` says it
 * itself. One without it (from before, and a merge-gate hand-back, which was recorded with only a `headSha`) is told apart
 * by the `review` runs of its head recorded before it. A run counts if it ended `done` or recorded a review ID, because a
 * review can post its approval and then time out or crash. None counted → the reviews ran out; only ones that recorded no
 * review ID → no recorded review; otherwise the merge gate. A plan-round hand-back has no head and is `other`.
 */
function legacyKind(runs: readonly RunRecord[], record: RunRecord): LegacyKind {
  if (record.failedRunId !== undefined) {
    if (record.failedRunId === "reviews-used") return "cap";
    return record.failedRunId.startsWith("no-verdict:") ? "unrecorded" : "other";
  }
  if (record.headSha === undefined) return "other";
  const before = runs
    .slice(0, Math.max(runs.indexOf(record), 0))
    .filter((run) => run.command === "review" && (run.outcome === "done" || run.commentIds.length > 0) && run.headSha === record.headSha);
  if (before.length === 0) return "cap";
  return before.every((run) => run.commentIds.length === 0) ? "unrecorded" : "gate";
}

function legacySays(runs: readonly RunRecord[], record: RunRecord, about: HandbackQuestion): boolean {
  switch (about.kind) {
    case "plan-rounds":
      return record.headSha === undefined && record.failedRunId === undefined;
    case "reviews-used":
      return legacyKind(runs, record) === "cap";
    case "no-verdict":
      return record.headSha === about.headSha && (record.failedRunId === legacyMarker(about) || legacyKind(runs, record) === "unrecorded");
    case "merge-gate":
      return record.headSha === about.headSha && legacyKind(runs, record) === "gate";
    default: {
      const marker = legacyMarker(about);
      return marker !== undefined && record.failedRunId === marker;
    }
  }
}
