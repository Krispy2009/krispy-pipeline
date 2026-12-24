import { describe, expect, it } from "vitest";
import { handbackFields, handedBack, legacyMarker, runHandbackFields, type HandbackQuestion } from "./handback.js";
import { HANDBACK_KINDS, type HandbackKind, type HandbackSubject, type RunRecord } from "./state.js";

const REPO = "acme/widgets";
const PR = 40;
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const BASE_1 = "1".repeat(40);
const BASE_2 = "2".repeat(40);

const run = (command: RunRecord["command"], over: Partial<RunRecord> = {}): RunRecord => ({
  repo: REPO,
  issue: 12,
  command,
  outcome: "done",
  commentIds: [],
  ...over,
});

/** What the launcher writes today: the subject, the old marker beside it, and a head only where a decision sets one. */
const written = (subject: HandbackSubject, over: Partial<RunRecord> = {}): RunRecord =>
  run("handback", { commentIds: [900], ...handbackFields(subject), ...over });

/** One question per kind, and the hand-back an older launcher wrote for it (no `handback` field). */
interface Row {
  kind: HandbackKind;
  about: HandbackQuestion;
  /** A record from before #122 that says the same thing. */
  old: RunRecord[];
  /** The same kind about something else: another head, PR, base or run. */
  other: HandbackQuestion;
}

const reviewWithId = run("review", { commentIds: [800], headSha: SHA_A });
const reviewWithoutId = run("review", { commentIds: [], headSha: SHA_A });

const rows: Row[] = [
  {
    kind: "failed-run",
    about: { kind: "failed-run", runId: "run-finished:acme/widgets:12:build:T1" },
    old: [run("handback", { failedRunId: "run-finished:acme/widgets:12:build:T1" })],
    other: { kind: "failed-run", runId: "run-finished:acme/widgets:12:build:T2" },
  },
  {
    kind: "question-unposted",
    about: { kind: "question-unposted", runId: "run:1" },
    old: [run("handback", { failedRunId: "run:1" })],
    other: { kind: "question-unposted", runId: "run:2" },
  },
  {
    kind: "interrupted",
    about: { kind: "interrupted", runId: "claim-1" },
    old: [run("handback", { failedRunId: "claim-1" })],
    other: { kind: "interrupted", runId: "claim-2" },
  },
  {
    kind: "plan-rounds",
    about: { kind: "plan-rounds" },
    old: [run("handback")],
    // The kind is once per ticket; the only thing that is not it is a hand-back about a PR.
    other: { kind: "reviews-used" },
  },
  {
    kind: "reviews-used",
    about: { kind: "reviews-used" },
    // Before #81 the reviews-used hand-back had a head and no marker; with no review before it, it is the cap.
    old: [run("handback", { headSha: SHA_B }), run("handback", { failedRunId: "reviews-used" })],
    other: { kind: "plan-rounds" },
  },
  {
    kind: "merge-gate",
    about: { kind: "merge-gate", pr: PR, headSha: SHA_A },
    // A head-only hand-back after a review that recorded an ID is the merge gate.
    old: [reviewWithId, run("handback", { headSha: SHA_A })],
    other: { kind: "merge-gate", pr: PR, headSha: SHA_B },
  },
  {
    kind: "no-verdict",
    about: { kind: "no-verdict", pr: PR, headSha: SHA_A },
    old: [run("handback", { headSha: SHA_A, failedRunId: `no-verdict:${PR}:${SHA_A}` })],
    other: { kind: "no-verdict", pr: PR, headSha: SHA_B },
  },
  {
    kind: "fix-no-push",
    about: { kind: "fix-no-push", pr: PR, headSha: SHA_A },
    old: [run("handback", { failedRunId: `fix-no-push:${PR}:${SHA_A}` })],
    other: { kind: "fix-no-push", pr: PR, headSha: SHA_B },
  },
  {
    kind: "checks-failing",
    about: { kind: "checks-failing", pr: PR, headSha: SHA_A },
    old: [run("handback", { failedRunId: `checks-failing:${PR}:${SHA_A}` })],
    other: { kind: "checks-failing", pr: PR, headSha: SHA_B },
  },
  {
    kind: "checks-stuck",
    about: { kind: "checks-stuck", pr: PR, headSha: SHA_A },
    old: [run("handback", { failedRunId: `checks-stuck:${PR}:${SHA_A}` })],
    other: { kind: "checks-stuck", pr: PR, headSha: SHA_B },
  },
  {
    kind: "conflict-no-reviews",
    about: { kind: "conflict-no-reviews", pr: PR },
    old: [run("handback", { failedRunId: `conflict:${PR}` })],
    other: { kind: "conflict-no-reviews", pr: PR + 1 },
  },
  {
    kind: "conflict-left",
    about: { kind: "conflict-left", pr: PR, headSha: SHA_A, baseSha: BASE_1 },
    old: [run("handback", { failedRunId: `conflict-left:${PR}:${SHA_A}:${BASE_1}` })],
    other: { kind: "conflict-left", pr: PR, headSha: SHA_A, baseSha: BASE_2 },
  },
  {
    kind: "followup-failed",
    about: { kind: "followup-failed", pr: PR },
    old: [run("handback", { failedRunId: `followup:${PR}` })],
    other: { kind: "followup-failed", pr: PR + 1 },
  },
  {
    kind: "followup-new",
    about: { kind: "followup-new", pr: PR },
    old: [run("handback", { failedRunId: `followup-new:${PR}` })],
    other: { kind: "followup-new", pr: PR + 1 },
  },
  {
    kind: "phone-check",
    about: { kind: "phone-check", pr: PR, headSha: SHA_A },
    // Newer than #122 (#100), so no ledger holds one without the `handback` field.
    old: [],
    other: { kind: "phone-check", pr: PR, headSha: SHA_B },
  },
  {
    kind: "hold-paths",
    about: { kind: "hold-paths", pr: PR, headSha: SHA_A },
    // Newer than #122 (#177), as phone-check is.
    old: [],
    other: { kind: "hold-paths", pr: PR, headSha: SHA_B },
  },
];

/** The record the launcher writes for a question: run kinds keep the run's ID in `failedRunId`. */
function recordFor(about: HandbackQuestion): RunRecord {
  const { runId, ...subject } = about;
  const fields = runId === undefined ? handbackFields(subject) : runHandbackFields(subject, runId);
  // A decision sets a top-level head only for the two kinds that always had one.
  const head = subject.kind === "reviews-used" || subject.kind === "no-verdict" || subject.kind === "merge-gate" ? { headSha: subject.headSha ?? SHA_A } : {};
  return run("handback", { commentIds: [900], ...fields, ...head });
}

describe("the rows cover every kind", () => {
  it("names each kind in the closed list once", () => {
    expect(rows.map((row) => row.kind).sort()).toEqual([...HANDBACK_KINDS].sort());
  });
});

describe.each(rows)("$kind", ({ about, old, other }) => {
  it("nothing said yet → not handed back", () => {
    expect(handedBack([], about)).toBe(false);
    expect(handedBack([run("pickup"), run("review", { headSha: SHA_A })], about)).toBe(false);
  });

  it("a hand-back written now records its kind, and is found again", () => {
    const record = recordFor(about);
    expect(record.handback).toEqual({ ...about, runId: undefined });
    expect(handedBack([record], about)).toBe(true);
  });

  it("one for another head, PR, base or run is not it", () => {
    expect(handedBack([recordFor(about)], other)).toBe(false);
    for (const record of old) expect(handedBack([record], other)).toBe(false);
  });

  it("a ledger written before #122 (no `handback` field) is found, so nothing is said twice", () => {
    const ledger = old;
    for (const record of ledger) expect(record).not.toHaveProperty("handback");
    // `phone-check` and `hold-paths` are newer than the field, so there are no records from before.
    expect(handedBack(ledger, about)).toBe(about.kind !== "phone-check" && about.kind !== "hold-paths");
  });
});

describe("one kind never stands in for another (#81)", () => {
  it("a stuck-checks hand-back of a head doesn't stand in for the merge gate or a missing verdict on it", () => {
    const stuck = written({ kind: "checks-stuck", pr: PR, headSha: SHA_A });
    expect(handedBack([stuck], { kind: "merge-gate", pr: PR, headSha: SHA_A })).toBe(false);
    expect(handedBack([stuck], { kind: "no-verdict", pr: PR, headSha: SHA_A })).toBe(false);
    expect(handedBack([stuck], { kind: "reviews-used" })).toBe(false);
  });

  it("a failing-checks hand-back doesn't stand in for the stuck-checks one on the same head", () => {
    const failing = written({ kind: "checks-failing", pr: PR, headSha: SHA_A });
    expect(handedBack([failing], { kind: "checks-stuck", pr: PR, headSha: SHA_A })).toBe(false);
  });

  it("a conflict hand-back without a head doesn't stand in for the reviews running out", () => {
    const conflict = written({ kind: "conflict-no-reviews", pr: PR });
    expect(conflict).not.toHaveProperty("headSha");
    expect(handedBack([conflict], { kind: "reviews-used" })).toBe(false);
  });

  it("a new merge-gate hand-back carries its head and still isn't the reviews running out", () => {
    const gate = written({ kind: "merge-gate", pr: PR, headSha: SHA_A }, { headSha: SHA_A });
    expect(handedBack([gate], { kind: "reviews-used" })).toBe(false);
    expect(handedBack([gate], { kind: "no-verdict", pr: PR, headSha: SHA_A })).toBe(false);
    expect(handedBack([gate], { kind: "merge-gate", pr: PR, headSha: SHA_A })).toBe(true);
  });

  it("an old head-only hand-back after reviews that recorded no ID is a missing verdict, not the gate (#81)", () => {
    const ledger = [reviewWithoutId, run("handback", { headSha: SHA_A })];
    expect(handedBack(ledger, { kind: "no-verdict", pr: PR, headSha: SHA_A })).toBe(true);
    expect(handedBack(ledger, { kind: "merge-gate", pr: PR, headSha: SHA_A })).toBe(false);
    expect(handedBack(ledger, { kind: "reviews-used" })).toBe(false);
  });

  it("an old head-only hand-back with no review before it is the reviews running out", () => {
    const ledger = [run("handback", { headSha: SHA_A })];
    expect(handedBack(ledger, { kind: "reviews-used" })).toBe(true);
    expect(handedBack(ledger, { kind: "merge-gate", pr: PR, headSha: SHA_A })).toBe(false);
  });

  it("an old plan-rounds hand-back has no head and no marker, and a failed-run one doesn't count as it", () => {
    expect(handedBack([run("handback")], { kind: "plan-rounds" })).toBe(true);
    expect(handedBack([run("handback", { failedRunId: "run:1" })], { kind: "plan-rounds" })).toBe(false);
    expect(handedBack([written({ kind: "failed-run" }, { failedRunId: "run:1" })], { kind: "plan-rounds" })).toBe(false);
  });

  it("only hand-backs count, whatever else carries the same marker or head", () => {
    expect(handedBack([run("review", { headSha: SHA_A, failedRunId: "reviews-used" })], { kind: "reviews-used" })).toBe(false);
    expect(handedBack([run("merge", { failedRunId: "run:1" })], { kind: "failed-run", runId: "run:1" })).toBe(false);
  });

  it("a run kind is found by the run's ID whichever of the three kinds recorded it, and never without an ID", () => {
    const told = written({ kind: "question-unposted" }, { failedRunId: "run:1" });
    expect(handedBack([told], { kind: "failed-run", runId: "run:1" })).toBe(true);
    expect(handedBack([told], { kind: "interrupted", runId: "run:1" })).toBe(true);
    expect(handedBack([told], { kind: "failed-run" })).toBe(false);
  });
});

describe("what a decision writes", () => {
  it("keeps the old marker beside the kind, so an older launcher dedupes as before", () => {
    expect(handbackFields({ kind: "checks-failing", pr: PR, headSha: SHA_A })).toEqual({
      handback: { kind: "checks-failing", pr: PR, headSha: SHA_A },
      failedRunId: `checks-failing:${PR}:${SHA_A}`,
    });
    expect(handbackFields({ kind: "conflict-left", pr: PR, headSha: SHA_A, baseSha: BASE_1 }).failedRunId).toBe(`conflict-left:${PR}:${SHA_A}:${BASE_1}`);
    expect(handbackFields({ kind: "conflict-no-reviews", pr: PR }).failedRunId).toBe(`conflict:${PR}`);
    expect(handbackFields({ kind: "followup-failed", pr: PR }).failedRunId).toBe(`followup:${PR}`);
    expect(handbackFields({ kind: "reviews-used" }).failedRunId).toBe("reviews-used");
  });

  it("writes no marker for the kinds that never had one, and the run's ID for the run kinds", () => {
    expect(handbackFields({ kind: "plan-rounds" })).toEqual({ handback: { kind: "plan-rounds" } });
    expect(handbackFields({ kind: "merge-gate", pr: PR, headSha: SHA_A })).not.toHaveProperty("failedRunId");
    expect(legacyMarker({ kind: "failed-run" })).toBeUndefined();
    expect(runHandbackFields({ kind: "interrupted" }, "claim-1")).toEqual({ handback: { kind: "interrupted" }, failedRunId: "claim-1" });
  });
});
