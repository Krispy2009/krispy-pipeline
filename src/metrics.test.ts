import { describe, expect, it } from "vitest";
import type { UnknownRun } from "./ledger.js";
import { computeStats, isHumanTouch, MODEL_NOT_RECORDED, percentile, type Metrics, type Window } from "./metrics.js";
import type { RunRecord } from "./state.js";

const BASE = Date.UTC(2026, 11, 10, 0, 0, 0);
/** An ISO time `minutes` after the base. */
const at = (minutes: number): string => new Date(BASE + minutes * 60_000).toISOString();
const WINDOW: Window = { from: new Date(BASE - 24 * 60 * 60_000), to: new Date(BASE + 24 * 60 * 60_000) };

/** A run of `command` on `issue` that started and finished `startMin` and `endMin` minutes after the base. */
function run(command: string, issue: number, startMin: number, endMin: number, over: Partial<RunRecord> = {}): RunRecord {
  return {
    repo: "acme/widgets",
    issue,
    command: command as RunRecord["command"],
    outcome: "done",
    commentIds: [],
    startedAt: at(startMin),
    finishedAt: at(endMin),
    ...over,
  };
}

const overall = (ledger: RunRecord[], window: Window = WINDOW): Metrics => computeStats(ledger, window).overall;

describe("a follow-up record (#85)", () => {
  it("is a note, not work: it adds no run, no cost and no human touch", () => {
    const withIt = overall([run("build", 1, 0, 30), run("followup", 1, 30, 31, { followUp: { pr: 30, threads: ["PRRT_a"], issue: 900 } })]);
    const without = overall([run("build", 1, 0, 30)]);
    expect(withIt).toEqual(without);
  });
});

describe("a preview record (#96)", () => {
  it("is a note, not work: a failed one adds no run, no cost and no human touch", () => {
    const withIt = overall([run("build", 1, 0, 30), run("preview", 1, 30, 31, { outcome: "failed", headSha: "a".repeat(40) })]);
    expect(withIt).toEqual(overall([run("build", 1, 0, 30)]));
  });
});

describe("percentile: nearest-rank", () => {
  it.each([
    [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.5, 5],
    [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9, 9],
    [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 1, 10],
    [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0, 1],
    [[10, 2, 7, 1], 0.5, 2],
    [[10, 2, 7, 1], 0.9, 10],
    [[3, 9], 0.5, 3],
    [[3, 9], 0.9, 9],
  ])("%j at %f is %f", (values, q, expected) => {
    expect(percentile(values, q)).toBe(expected);
  });

  it("of 0 values is null, of 1 value is that value", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([], 0.9)).toBeNull();
    expect(percentile([4.5], 0.5)).toBe(4.5);
    expect(percentile([4.5], 0.9)).toBe(4.5);
  });

  it("doesn't reorder its input", () => {
    const values = [3, 1, 2];
    percentile(values, 0.5);
    expect(values).toEqual([3, 1, 2]);
  });
});

describe("the window and tickets", () => {
  it("counts distinct tickets, per repo and overall", () => {
    const ledger = [
      run("pickup", 1, 0, 10),
      run("build", 1, 20, 40),
      run("pickup", 2, 50, 60),
      run("pickup", 1, 70, 80, { repo: "acme/gadgets" }),
    ];
    const stats = computeStats(ledger, WINDOW);
    expect(stats.overall.tickets).toBe(3);
    expect(Object.keys(stats.perRepo)).toEqual(["acme/gadgets", "acme/widgets"]);
    expect(stats.perRepo["acme/widgets"]?.tickets).toBe(2);
    expect(stats.perRepo["acme/gadgets"]?.tickets).toBe(1);
  });

  it("includes a run that starts exactly at either end and leaves out one just outside", () => {
    const window: Window = { from: new Date(BASE), to: new Date(BASE + 60 * 60_000) };
    const ledger = [
      run("pickup", 1, 0, 5),
      run("pickup", 2, 60, 65),
      run("pickup", 3, -0.001, 5),
      run("pickup", 4, 60.001, 65),
    ];
    expect(overall(ledger, window).tickets).toBe(2);
  });

  it("counts a run with no startedAt as undated and leaves it out of every number", () => {
    const undated = run("pickup", 9, 0, 10, { costUsd: 5, outcome: "question" });
    delete undated.startedAt;
    const stats = computeStats([run("pickup", 1, 0, 10), undated], WINDOW);
    expect(stats.undated).toBe(1);
    expect(stats.overall.tickets).toBe(1);
    expect(stats.overall.cost.totalUsd).toBe(0);
    expect(stats.overall.humanTouch.touched).toBe(0);
  });

  it("an empty ledger has every metric empty, never NaN", () => {
    const m = overall([]);
    expect(m.tickets).toBe(0);
    expect(m.reviewRounds).toEqual({ tickets: 0, mean: null, max: null, distribution: {} });
    expect(m.firstPassYield).toEqual({ reviewed: 0, clean: 0, rate: null });
    expect(m.loopTax).toMatchObject({ rate: null, perTicket: [] });
    expect(m.humanTouch).toEqual({ touched: 0, tickets: 0, rate: null });
    expect(m.humanWait).toEqual({ n: 0, open: 0, p50Hours: null, p90Hours: null, totalHours: 0 });
    expect(m.outcomes).toEqual({});
    expect(m.cost).toMatchObject({ totalUsd: 0, meanUsd: null, knownRuns: 0, unknownCostRuns: 0, perTicket: [] });
  });

  it("reports the window as ISO times", () => {
    expect(computeStats([], WINDOW).window).toEqual({ from: WINDOW.from.toISOString(), to: WINDOW.to.toISOString() });
  });
});

describe("review rounds", () => {
  it("counts review runs per ticket that has one, with the mean, the max and the distribution", () => {
    const ledger = [
      run("review", 1, 0, 5),
      run("review", 1, 10, 15),
      run("review", 1, 20, 25),
      run("review", 2, 0, 5),
      run("review", 3, 0, 5),
      run("pickup", 4, 0, 5),
    ];
    expect(overall(ledger).reviewRounds).toEqual({ tickets: 3, mean: 5 / 3, max: 3, distribution: { "1": 2, "3": 1 } });
  });

  it("counts a failed review too", () => {
    expect(overall([run("review", 1, 0, 5, { outcome: "failed" }), run("review", 1, 10, 15)]).reviewRounds.max).toBe(2);
  });

  it("a ticket with no review isn't in it", () => {
    expect(overall([run("pickup", 1, 0, 5)]).reviewRounds).toEqual({ tickets: 0, mean: null, max: null, distribution: {} });
  });
});

describe("first-pass yield", () => {
  it("is the share of reviewed tickets with no fix after their first review", () => {
    const ledger = [
      // 1: reviewed, fixed, reviewed again: not clean.
      run("review", 1, 0, 5),
      run("fix", 1, 10, 15),
      run("review", 1, 20, 25),
      // 2: reviewed once and approved: clean.
      run("review", 2, 0, 5),
      // 3: a fix that started before the first review doesn't count against it: clean.
      run("fix", 3, 0, 5),
      run("review", 3, 10, 15),
      // 4: never reviewed: not in the denominator.
      run("pickup", 4, 0, 5),
      run("fix", 4, 10, 15),
    ];
    expect(overall(ledger).firstPassYield).toEqual({ reviewed: 3, clean: 2, rate: 2 / 3 });
  });

  it("no reviewed ticket has no rate", () => {
    expect(overall([run("pickup", 1, 0, 5)]).firstPassYield).toEqual({ reviewed: 0, clean: 0, rate: null });
  });
});

describe("first-review blockers (#190)", () => {
  const review = (issue: number, start: number, blocking?: RunRecord["blocking"], over: Partial<RunRecord> = {}): RunRecord =>
    run("review", issue, start, start + 5, { ...(blocking === undefined ? {} : { blocking }), ...over });

  it("adds up only each ticket's first review, by kind, in the order of the list", () => {
    const found = overall([
      review(1, 10, { bug: 2, "failing-check": 1, docs: 0 }),
      review(1, 20, { bug: 7, other: 1 }),
      review(2, 30, { bug: 1, "missing-test": 3 }),
    ]).firstReviewBlocking;
    expect(found).toEqual({ reviews: 2, recorded: 2, notRecorded: 0, byKind: { "failing-check": 1, bug: 3, "missing-test": 3 } });
    expect(Object.keys(found.byKind)).toEqual(["failing-check", "bug", "missing-test"]);
  });

  it("tells a review with nothing blocking from one with nothing recorded", () => {
    const found = overall([review(1, 10, { bug: 0 }), review(2, 10), review(2, 20, { bug: 5 })]).firstReviewBlocking;
    expect(found).toEqual({ reviews: 2, recorded: 1, notRecorded: 1, byKind: {} });
  });

  it("skips a review that ended without posting counts, and keeps one that posted them", () => {
    const skipped = overall([review(1, 10, undefined, { outcome: "failed" }), review(1, 20, { docs: 1 })]).firstReviewBlocking;
    expect(skipped).toEqual({ reviews: 1, recorded: 1, notRecorded: 0, byKind: { docs: 1 } });
    const kept = overall([review(1, 10, { scope: 1 }, { outcome: "failed" }), review(1, 20, { docs: 1 })]).firstReviewBlocking;
    expect(kept.byKind).toEqual({ scope: 1 });
  });

  it("is counted per repo, and over the reviews in the window", () => {
    const ledger = [review(1, -3000, { bug: 4 }), review(1, 10, { docs: 1 }), review(2, 10, { bug: 1 }, { repo: "acme/gadgets" })];
    const stats = computeStats(ledger, WINDOW);
    expect(stats.perRepo["acme/widgets"]?.firstReviewBlocking.byKind).toEqual({ docs: 1 });
    expect(stats.perRepo["acme/gadgets"]?.firstReviewBlocking.byKind).toEqual({ bug: 1 });
    expect(stats.overall.firstReviewBlocking.byKind).toEqual({ bug: 1, docs: 1 });
  });

  it("is empty for an empty ledger", () => {
    expect(overall([]).firstReviewBlocking).toEqual({ reviews: 0, recorded: 0, notRecorded: 0, byKind: {} });
  });
});

describe("loop tax", () => {
  const ledger = [
    // Ticket 1: 60 minutes of Claude runs, 20 of them in review and fix.
    run("pickup", 1, 0, 10),
    run("build", 1, 10, 40),
    run("review", 1, 40, 50),
    run("fix", 1, 50, 60),
    // Ticket 2: 30 minutes, 30 of them review.
    run("review", 2, 0, 30),
    // The launcher's own records and runs with one timestamp take no part in it.
    run("handback", 1, 100, 400),
    run("merge", 1, 100, 400),
    run("ready", 1, 100, 400),
    run("review", 3, 0, 0, { finishedAt: undefined }),
  ];

  it("is the time in review and fix over the time in all Claude runs", () => {
    const tax = overall(ledger).loopTax;
    expect(tax.loopHours).toBeCloseTo(50 / 60);
    expect(tax.totalHours).toBeCloseTo(90 / 60);
    expect(tax.rate).toBeCloseTo(50 / 90);
  });

  it("counts a conflict fix as loop time (#66)", () => {
    const tax = overall([run("build", 1, 0, 30), run("sync", 1, 30, 40, { baseSha: "d".repeat(40), costUsd: 1.5 })]).loopTax;
    expect(tax.loopHours).toBeCloseTo(10 / 60);
    expect(tax.totalHours).toBeCloseTo(40 / 60);
    expect(overall([run("sync", 1, 0, 5, { costUsd: 1.5 })]).cost.totalUsd).toBeCloseTo(1.5);
  });

  it("is also given per ticket, worst first", () => {
    const { perTicket } = overall(ledger).loopTax;
    expect(perTicket.map((t) => t.ticket)).toEqual(["acme/widgets#2", "acme/widgets#1", "acme/widgets#3"]);
    expect(perTicket[0]?.rate).toBe(1);
    expect(perTicket[1]?.rate).toBeCloseTo(1 / 3);
    expect(perTicket[2]?.rate).toBeNull();
  });

  it("a ticket with no measurable time has no rate rather than a zero", () => {
    expect(overall([run("pickup", 1, 0, 0)]).loopTax.rate).toBeNull();
  });
});

describe("human touch rate", () => {
  it("counts tickets with a question, a handback or a refused merge", () => {
    const ledger = [
      run("pickup", 1, 0, 5, { outcome: "question" }),
      run("review", 2, 0, 5),
      run("handback", 2, 10, 11),
      run("merge", 3, 0, 1, { outcome: "failed" }),
      run("merge", 4, 0, 1),
      run("ready", 5, 0, 1),
      run("pickup", 6, 0, 5),
    ];
    expect(overall(ledger).humanTouch).toEqual({ touched: 3, tickets: 6, rate: 0.5 });
  });

  it("counts a ticket once however many times it needed a person", () => {
    const ledger = [run("pickup", 1, 0, 5, { outcome: "question" }), run("build", 1, 50, 60, { outcome: "question" })];
    expect(overall(ledger).humanTouch).toEqual({ touched: 1, tickets: 1, rate: 1 });
  });

  it("a quiet merge retry (cancelled, #114) is not a touch, and a ticket with only that isn't touched", () => {
    expect(isHumanTouch(run("merge", 1, 0, 1, { outcome: "cancelled" }))).toBe(false);
    expect(isHumanTouch(run("merge", 1, 0, 1, { outcome: "failed" }))).toBe(true);
    const ledger = [run("merge", 1, 0, 1, { outcome: "cancelled" }), run("merge", 1, 5, 6)];
    expect(overall(ledger).humanTouch).toEqual({ touched: 0, tickets: 1, rate: 0 });
  });

  it("a merge that went through, a failed run and a legacy ready are not touches", () => {
    expect(isHumanTouch(run("merge", 1, 0, 1))).toBe(false);
    expect(isHumanTouch(run("build", 1, 0, 1, { outcome: "failed" }))).toBe(false);
    expect(isHumanTouch(run("ready", 1, 0, 1))).toBe(false);
  });
});

describe("a reminder about a plan the launcher didn't post (#57)", () => {
  it("is no ticket, no run and no outcome: a ticket with only a reminder isn't counted", () => {
    const metrics = overall([run("remind", 1, 0, 1), run("pickup", 2, 0, 5)]);
    expect(metrics.tickets).toBe(1);
    expect(metrics.outcomes).not.toHaveProperty("remind");
    expect(metrics.humanTouch).toEqual({ touched: 0, tickets: 1, rate: 0 });
  });

  it("doesn't end a human wait early", () => {
    const ledger = [run("pickup", 1, 0, 60, { outcome: "question" }), run("remind", 1, 70, 71), run("pickup", 1, 180, 190)];
    // 60 → 180, the next real run, is 2 hours.
    expect(overall(ledger).humanWait).toEqual({ n: 1, open: 0, p50Hours: 2, p90Hours: 2, totalHours: 2 });
  });

  it("changes no number and leaves out of the undated count", () => {
    const ledger = [run("pickup", 1, 0, 10), run("build", 1, 20, 40, { costUsd: 1 })];
    const undated: RunRecord = { ...run("remind", 1, 0, 0), commentIds: [7001] };
    delete undated.startedAt;
    delete undated.finishedAt;
    expect(computeStats([...ledger, run("remind", 1, 5, 6), undated], WINDOW)).toEqual(computeStats(ledger, WINDOW));
  });
});

describe("a reply to a /retry or /answer that started nothing (#63)", () => {
  it("is no ticket, no run and no outcome, like a reminder", () => {
    const metrics = overall([run("reply", 1, 0, 1), run("pickup", 2, 0, 5)]);
    expect(metrics.tickets).toBe(1);
    expect(metrics.outcomes).not.toHaveProperty("reply");
    expect(metrics.humanTouch).toEqual({ touched: 0, tickets: 1, rate: 0 });
  });

  it("doesn't end a human wait early, and changes no number", () => {
    const ledger = [run("pickup", 1, 0, 60, { outcome: "question" }), run("pickup", 1, 180, 190)];
    expect(overall([...ledger, run("reply", 1, 70, 71)]).humanWait).toEqual({ n: 1, open: 0, p50Hours: 2, p90Hours: 2, totalHours: 2 });
    expect(computeStats([...ledger, run("reply", 1, 70, 71)], WINDOW)).toEqual(computeStats(ledger, WINDOW));
  });
});

describe("the run ID a record carries (#64)", () => {
  it("is only a name for the run: it changes no number", () => {
    const ledger = [
      run("pickup", 1, 0, 10, { costUsd: 0.5 }),
      run("build", 1, 20, 40, { costUsd: 1, outcome: "question" }),
      run("pickup", 1, 90, 100),
      run("review", 1, 120, 130, { outcome: "failed" }),
    ];
    const named = ledger.map((record, index) => ({ ...record, runId: `run-${index}` }));
    expect(computeStats(named, WINDOW)).toEqual(computeStats(ledger, WINDOW));
  });

  it("a step cut off and recorded `cancelled` with no end time is counted once, as cancelled, and has no duration", () => {
    const cut: RunRecord = { ...run("build", 1, 0, 0), outcome: "cancelled", runId: "run-1" };
    delete cut.finishedAt;
    const metrics = overall([run("pickup", 1, 0, 10), cut]);
    expect(metrics.outcomes.build).toEqual({ done: 0, question: 0, failed: 0, timeout: 0, cancelled: 1 });
    expect(metrics.loopTax.totalHours).toBeCloseTo(10 / 60);
    expect(metrics.cost.unknownCostRuns).toBe(2);
  });
});

describe("human wait", () => {
  it("a ticket with two questions counts both waits", () => {
    const ledger = [
      run("pickup", 1, 0, 60, { outcome: "question" }),
      run("pickup", 1, 180, 240, { outcome: "question" }),
      run("pickup", 1, 300, 330),
    ];
    // 60 → 180 is 2 hours; 240 → 300 is 1 hour.
    expect(overall(ledger).humanWait).toEqual({ n: 2, open: 0, p50Hours: 1, p90Hours: 2, totalHours: 3 });
  });

  it("measures a handback and a refused merge too", () => {
    const ledger = [
      run("handback", 1, 0, 1),
      run("fix", 1, 61, 70),
      run("merge", 2, 0, 1, { outcome: "failed" }),
      run("pickup", 2, 121, 130),
    ];
    const wait = overall(ledger).humanWait;
    expect(wait.n).toBe(2);
    expect(wait.totalHours).toBeCloseTo(1 + 2);
  });

  it("a wait with no next run yet is open and left out of the percentiles", () => {
    const ledger = [run("pickup", 1, 0, 60, { outcome: "question" }), run("pickup", 2, 0, 60, { outcome: "question" }), run("build", 2, 120, 130)];
    expect(overall(ledger).humanWait).toEqual({ n: 1, open: 1, p50Hours: 1, p90Hours: 1, totalHours: 1 });
  });

  it("a touch with no end time is open", () => {
    const ledger = [run("pickup", 1, 0, 0, { outcome: "question", finishedAt: undefined }), run("build", 1, 100, 110)];
    expect(overall(ledger).humanWait).toMatchObject({ n: 0, open: 1 });
  });

  it("finds the next run after the window, and only on the same ticket", () => {
    const window: Window = { from: new Date(BASE), to: new Date(BASE + 60 * 60_000) };
    const ledger = [
      run("pickup", 1, 0, 30, { outcome: "question" }),
      // Another ticket's run, even in another repo, isn't the answer to ticket 1.
      run("pickup", 2, 31, 40),
      run("pickup", 1, 31, 40, { repo: "acme/gadgets" }),
      run("build", 1, 150, 160),
    ];
    // 30 → 150 minutes is 2 hours, though the run that ends it is outside the window.
    expect(overall(ledger, window).humanWait).toMatchObject({ n: 1, open: 0, totalHours: 2 });
  });

  it("a run that started before the touch ended isn't the next one", () => {
    const ledger = [run("pickup", 1, 0, 60, { outcome: "question" }), run("review", 1, 10, 20), run("build", 1, 90, 100)];
    expect(overall(ledger).humanWait).toMatchObject({ n: 1, totalHours: 0.5 });
  });

  it("is per repo too", () => {
    const ledger = [run("pickup", 1, 0, 60, { outcome: "question" }), run("build", 1, 120, 130), run("handback", 1, 0, 1, { repo: "acme/gadgets" })];
    const stats = computeStats(ledger, WINDOW);
    expect(stats.perRepo["acme/widgets"]?.humanWait.n).toBe(1);
    expect(stats.perRepo["acme/gadgets"]?.humanWait).toMatchObject({ n: 0, open: 1 });
  });
});

describe("failures by reason (#74)", () => {
  const failed = (command: string, issue: number, over: Partial<RunRecord> = {}): RunRecord =>
    run(command, issue, issue, issue + 1, { outcome: "failed", ...over });

  it("counts failed Claude runs per code, in the order of the list, and leaves out codes that never occur", () => {
    const m = overall([
      failed("fix", 1, { failureCode: "usage-limit" }),
      failed("fix", 2, { failureCode: "branch-in-the-way" }),
      failed("build", 3, { failureCode: "usage-limit" }),
      failed("pickup", 4, { failureCode: "crashed" }),
    ]);
    expect(m.failures.byCode).toEqual({ "branch-in-the-way": 1, "usage-limit": 2, crashed: 1 });
    expect(Object.keys(m.failures.byCode)).toEqual(["branch-in-the-way", "usage-limit", "crashed"]);
    expect(m.failures.unrecorded).toBe(0);
  });

  it("counts a run that hit the usage limit under its code though it is recorded cancelled (#109), and no other cancelled run", () => {
    const m = overall([
      run("build", 1, 1, 2, { outcome: "cancelled", failureCode: "usage-limit" }),
      failed("fix", 2, { failureCode: "usage-limit" }),
      run("pickup", 3, 2, 3, { outcome: "cancelled" }),
      run("review", 4, 3, 4, { outcome: "cancelled", failureCode: "crashed" }),
    ]);
    expect(m.failures).toEqual({ byCode: { "usage-limit": 2 }, unrecorded: 0 });
    expect(m.outcomes.build).toMatchObject({ cancelled: 1, failed: 0 });
  });

  it("counts a failed run with no code as unrecorded, never as one of the codes", () => {
    const m = overall([failed("pickup", 1), failed("build", 2, { failureCode: "setup" }), failed("review", 3)]);
    expect(m.failures).toEqual({ byCode: { setup: 1 }, unrecorded: 2 });
  });

  it("leaves out runs that didn't fail, and the launcher's own records", () => {
    const m = overall([
      run("pickup", 1, 0, 1),
      run("build", 2, 1, 2, { outcome: "timeout" }),
      run("review", 3, 2, 3, { outcome: "cancelled" }),
      run("fix", 4, 3, 4, { outcome: "question" }),
      run("merge", 5, 4, 5, { outcome: "failed" }),
      run("handback", 6, 5, 6),
    ]);
    expect(m.failures).toEqual({ byCode: {}, unrecorded: 0 });
  });

  it("only counts runs in the window, per repo", () => {
    const stats = computeStats(
      [
        failed("fix", 1, { failureCode: "crashed" }),
        failed("fix", 2, { failureCode: "crashed", repo: "acme/gadgets" }),
        run("fix", 3, -5000, -4990, { outcome: "failed", failureCode: "crashed" }),
      ],
      WINDOW,
    );
    expect(stats.overall.failures.byCode).toEqual({ crashed: 2 });
    expect(stats.perRepo["acme/widgets"]?.failures.byCode).toEqual({ crashed: 1 });
    expect(stats.perRepo["acme/gadgets"]?.failures.byCode).toEqual({ crashed: 1 });
  });

  it("an empty ledger has none", () => {
    expect(overall([]).failures).toEqual({ byCode: {}, unrecorded: 0 });
  });
});

describe("outcomes per command", () => {
  it("counts every outcome per command, with zeros, and gives a command it doesn't know its own row", () => {
    const ledger = [
      run("pickup", 1, 0, 5),
      run("pickup", 2, 0, 5, { outcome: "question" }),
      run("build", 1, 10, 20, { outcome: "failed" }),
      run("merge", 1, 30, 31),
      run("ready", 3, 0, 1),
      run("teleport", 4, 0, 1, { outcome: "timeout" }),
    ];
    const table = overall(ledger).outcomes;
    expect(Object.keys(table)).toEqual(["build", "merge", "pickup", "ready", "teleport"]);
    expect(table.pickup).toEqual({ done: 1, question: 1, failed: 0, timeout: 0, cancelled: 0 });
    expect(table.build).toEqual({ done: 0, question: 0, failed: 1, timeout: 0, cancelled: 0 });
    expect(table.merge?.done).toBe(1);
    expect(table.ready?.done).toBe(1);
    expect(table.teleport?.timeout).toBe(1);
  });

  it("a command it doesn't know is ignored by every other metric but still makes its ticket count", () => {
    const m = overall([run("teleport", 4, 0, 600)]);
    expect(m.tickets).toBe(1);
    expect(m.loopTax.totalHours).toBe(0);
    expect(m.cost.unknownCostRuns).toBe(0);
    expect(m.humanTouch.touched).toBe(0);
  });
});

describe("records this version can't read as a run (#116)", () => {
  const unknown = (command: string, issue: number, startMin: number | undefined, over: Partial<UnknownRun> = {}): UnknownRun => ({
    repo: "acme/widgets",
    issue,
    command,
    outcome: "done",
    ...(startMin === undefined ? {} : { startedAt: at(startMin) }),
    ...over,
  });

  it("reach the outcomes table, under their own command, and no other number", () => {
    const known = [run("pickup", 1, 0, 5, { costUsd: 0.5 }), run("build", 1, 10, 20)];
    const withIt = computeStats(known, WINDOW, [unknown("audit", 2, 30, { outcome: "failed" }), unknown("audit", 3, 40, { outcome: "parked" })]);
    const without = computeStats(known, WINDOW);
    expect({ ...withIt.overall, outcomes: undefined }).toEqual({ ...without.overall, outcomes: undefined });
    expect(withIt.overall.outcomes.audit).toEqual({ done: 0, question: 0, failed: 1, timeout: 0, cancelled: 0, parked: 1 });
    expect(Object.keys(withIt.overall.outcomes)).toEqual(["audit", "build", "pickup"]);
    expect(withIt.perRepo["acme/widgets"]?.outcomes.audit?.failed).toBe(1);
  });

  it("add to the row of a command that is known when only the outcome is new", () => {
    const stats = computeStats([run("build", 1, 0, 5)], WINDOW, [unknown("build", 2, 10, { outcome: "parked" })]);
    expect(stats.overall.outcomes.build).toEqual({ done: 1, question: 0, failed: 0, timeout: 0, cancelled: 0, parked: 1 });
  });

  it("are counted in the whole ledger, and in the table only when they started in the window", () => {
    const outside = unknown("audit", 4, 60 * 24 * 5);
    const undated = unknown("audit", 5, undefined);
    const stats = computeStats([], WINDOW, [unknown("audit", 2, 30), outside, undated]);
    expect(stats.unknownRecords).toBe(3);
    expect(stats.overall.outcomes.audit?.done).toBe(1);
    expect(stats.undated).toBe(0);
  });

  it("make a repo of their own when it has no other run in the window", () => {
    const stats = computeStats([], WINDOW, [unknown("audit", 2, 30, { repo: "acme/gadgets" })]);
    expect(Object.keys(stats.perRepo)).toEqual(["acme/gadgets"]);
    expect(stats.perRepo["acme/gadgets"]?.tickets).toBe(0);
    expect(stats.perRepo["acme/gadgets"]?.outcomes.audit?.done).toBe(1);
  });

  it("are none by default", () => {
    expect(computeStats([run("pickup", 1, 0, 5)], WINDOW).unknownRecords).toBe(0);
  });
});

describe("cost", () => {
  const ledger = [
    run("pickup", 1, 0, 5, { costUsd: 0.5 }),
    run("build", 1, 10, 30, { costUsd: 2 }),
    run("review", 2, 0, 5, { costUsd: 0.25 }),
    // Free is a value that was reported; it is known.
    run("fix", 2, 10, 15, { costUsd: 0 }),
    // Reported nothing: unknown, whatever it did.
    run("review", 3, 0, 5),
    run("build", 3, 10, 20, { outcome: "timeout" }),
    // Launcher-only records aren't Claude runs, so they aren't unknown cost.
    run("handback", 3, 30, 31),
    run("merge", 3, 40, 41),
  ];

  it("totals what was reported, and counts runs with no cost as unknown, not as $0", () => {
    const { cost } = overall(ledger);
    expect(cost.totalUsd).toBeCloseTo(2.75);
    expect(cost.knownRuns).toBe(4);
    expect(cost.meanUsd).toBeCloseTo(2.75 / 4);
    expect(cost.unknownCostRuns).toBe(2);
  });

  it("a run with unknown cost doesn't pull the mean down", () => {
    const { cost } = overall([run("pickup", 1, 0, 5, { costUsd: 1 }), run("pickup", 2, 0, 5)]);
    expect(cost.meanUsd).toBe(1);
    expect(cost.unknownCostRuns).toBe(1);
  });

  it("is totalled per ticket, most expensive first, only for tickets with a known cost", () => {
    expect(overall(ledger).cost.perTicket).toEqual([
      { ticket: "acme/widgets#1", usd: 2.5, rawUsd: 2.5 },
      { ticket: "acme/widgets#2", usd: 0.25, rawUsd: 0.25 },
    ]);
  });

  it("is per repo", () => {
    const stats = computeStats([...ledger, run("pickup", 1, 0, 5, { repo: "acme/gadgets", costUsd: 10 })], WINDOW);
    expect(stats.perRepo["acme/gadgets"]?.cost.totalUsd).toBe(10);
    expect(stats.perRepo["acme/widgets"]?.cost.totalUsd).toBeCloseTo(2.75);
    expect(stats.overall.cost.totalUsd).toBeCloseTo(12.75);
  });
});

describe("human touches by cause (#123)", () => {
  const handback = (issue: number, kind?: "failed-run" | "reviews-used"): RunRecord =>
    run("handback", issue, 10, 11, kind === undefined ? {} : { handback: { kind } });

  it("counts questions per command, hand-backs per kind and refused merges", () => {
    const causes = overall([
      run("pickup", 1, 0, 5, { outcome: "question" }),
      run("pickup", 2, 0, 5, { outcome: "question" }),
      run("build", 3, 0, 5, { outcome: "question" }),
      handback(4, "reviews-used"),
      handback(5, "failed-run"),
      handback(6, "failed-run"),
      handback(7),
      run("merge", 8, 0, 1, { outcome: "failed" }),
      run("merge", 9, 0, 1, { outcome: "cancelled" }),
      run("merge", 10, 0, 1),
    ]).humanTouchCauses;
    expect(causes).toEqual({
      questions: { build: 1, pickup: 2 },
      handbacks: { "failed-run": 2, "reviews-used": 1, "kind-not-recorded": 1 },
      refusedMerges: 1,
    });
    expect(Object.keys(causes.handbacks)).toEqual(["failed-run", "reviews-used", "kind-not-recorded"]);
  });

  it("counts a hand-back with no kind as not recorded, without guessing one from its run ID", () => {
    const old = run("handback", 1, 0, 1, { failedRunId: "reviews-used", headSha: "a".repeat(40) });
    expect(overall([old]).humanTouchCauses.handbacks).toEqual({ "kind-not-recorded": 1 });
  });

  it("is empty for an empty ledger", () => {
    expect(overall([]).humanTouchCauses).toEqual({ questions: {}, handbacks: {}, refusedMerges: 0 });
  });
});

describe("the cost of a resumed session (#123)", () => {
  const pickup = (over: Partial<RunRecord> = {}): RunRecord => run("pickup", 1, 0, 5, { sessionId: "s1", costUsd: 1, ...over });
  const build = (startMin: number, costUsd: number, over: Partial<RunRecord> = {}): RunRecord =>
    run("build", 1, startMin, startMin + 5, { sessionId: "s1", costUsd, ...over });

  it("counts a resumed pickup's cost once, even when the pickup is before the window", () => {
    const window: Window = { from: new Date(BASE), to: WINDOW.to };
    const ledger = [pickup({ startedAt: at(-60), finishedAt: at(-55) }), build(10, 3), run("merge", 1, 20, 21)];
    const inside = overall(ledger, window);
    expect(inside.cost).toMatchObject({ totalUsd: 2, rawTotalUsd: 3, meanUsd: 2, correctedRuns: 1 });
    expect(inside.merged.cost).toMatchObject({ totalUsd: 3, rawTotalUsd: 4, meanPerTicketUsd: 3 });
    expect(overall(ledger).cost.perTicket).toEqual([{ ticket: "acme/widgets#1", usd: 3, rawUsd: 4 }]);
  });

  it("takes a restarted build's earlier build off it too", () => {
    const { cost } = overall([pickup(), build(10, 3, { outcome: "question" }), build(20, 5)]);
    expect(cost).toMatchObject({ totalUsd: 5, rawTotalUsd: 9, correctedRuns: 2 });
  });

  it("leaves a build as reported when the pickup's cost is unknown", () => {
    const unknown = pickup();
    delete unknown.costUsd;
    expect(overall([unknown, build(10, 3)]).cost).toMatchObject({ totalUsd: 3, rawTotalUsd: 3, correctedRuns: 0 });
  });

  it("leaves a build as reported when its session is different", () => {
    expect(overall([pickup(), build(10, 3, { sessionId: "s2" })]).cost).toMatchObject({ totalUsd: 4, correctedRuns: 0 });
  });

  it("never takes another ticket's run off a build", () => {
    expect(overall([pickup({ issue: 2 }), build(10, 3)]).cost.totalUsd).toBe(4);
  });

  it("never charges a build less than nothing", () => {
    expect(overall([pickup({ costUsd: 4 }), build(10, 3)]).cost).toMatchObject({ totalUsd: 4, rawTotalUsd: 7 });
  });
});

describe("merged", () => {
  const HOUR = 60;
  const merge = (issue: number, startMin: number, over: Partial<RunRecord> = {}): RunRecord =>
    run("merge", issue, startMin, startMin + 1, { headSha: "a".repeat(40), mergeCommitSha: "e".repeat(40), ...over });
  const none = { n: 0, missing: 1, p50Hours: null, p90Hours: null };

  it("a ticket that never merged is in no merged number", () => {
    const { merged } = overall([run("pickup", 1, 0, 5, { costUsd: 1 }), run("build", 1, 10, 30, { costUsd: 2 }), run("review", 1, 40, 50)]);
    expect(merged.tickets).toBe(0);
    expect(merged.leadTime.fromPickup).toEqual({ n: 0, missing: 0, p50Hours: null, p90Hours: null });
    expect(merged.leadTime.fromBuild).toEqual({ n: 0, missing: 0, p50Hours: null, p90Hours: null });
    expect(merged.cost).toEqual({ totalUsd: 0, rawTotalUsd: 0, meanPerTicketUsd: null, ticketsWithCost: 0, unknownCostRuns: 0 });
    expect(merged.firstPassYield).toEqual({ reviewed: 0, clean: 0, unreviewed: 0, rate: null });
  });

  it("a refused merge doesn't count", () => {
    const { merged } = overall([run("pickup", 1, 0, 5), merge(1, 60, { outcome: "failed", mergeCommitSha: undefined })]);
    expect(merged.tickets).toBe(0);
  });

  it("a merge with no pickup on record has a build lead time only", () => {
    const { merged } = overall([run("build", 1, HOUR, HOUR + 30), merge(1, 3 * HOUR)]);
    expect(merged.tickets).toBe(1);
    expect(merged.leadTime.fromPickup).toEqual(none);
    expect(merged.leadTime.fromBuild).toEqual({ n: 1, missing: 0, p50Hours: 2, p90Hours: 2 });
  });

  it("a ticket picked up before the window and merged inside it counts, timed from that pickup", () => {
    const beforeWindow = -3000;
    const ledger = [
      run("pickup", 1, beforeWindow, beforeWindow + 10, { costUsd: 1 }),
      run("build", 1, beforeWindow + 2 * HOUR, beforeWindow + 3 * HOUR, { costUsd: 2 }),
      run("review", 1, 10, 20, { costUsd: 0.5 }),
      merge(1, 60),
    ];
    const { merged, tickets } = overall(ledger);
    expect(tickets).toBe(1);
    expect(merged.tickets).toBe(1);
    expect(merged.leadTime.fromPickup.p50Hours).toBeCloseTo((60 - beforeWindow) / HOUR);
    expect(merged.leadTime.fromBuild.p50Hours).toBeCloseTo((60 - (beforeWindow + 2 * HOUR)) / HOUR);
    // The runs from before the window are part of what the ticket cost.
    expect(merged.cost.totalUsd).toBeCloseTo(3.5);
  });

  it("a merge outside the window doesn't count, before it or after it", () => {
    const { merged } = overall([run("pickup", 1, 0, 5), merge(1, -2000), run("pickup", 2, 0, 5), merge(2, 3000)]);
    expect(merged.tickets).toBe(0);
  });

  it("takes p50 and p90 over merged tickets (nearest-rank), and one ticket gives that value for both", () => {
    const ticket = (issue: number, hours: number): RunRecord[] => [run("pickup", issue, 0, 5), merge(issue, hours * HOUR)];
    const three = overall([...ticket(1, 1), ...ticket(2, 2), ...ticket(3, 10)]).merged.leadTime.fromPickup;
    expect(three).toEqual({ n: 3, missing: 0, p50Hours: 2, p90Hours: 10 });
    const one = overall(ticket(1, 4)).merged.leadTime.fromPickup;
    expect(one).toEqual({ n: 1, missing: 0, p50Hours: 4, p90Hours: 4 });
  });

  it("lead time ignores a pickup or build that started after the merge", () => {
    const { merged } = overall([run("pickup", 1, 0, 5), merge(1, 2 * HOUR), run("pickup", 1, 3 * HOUR, 3 * HOUR + 5), run("build", 1, 4 * HOUR, 5 * HOUR)]);
    expect(merged.leadTime.fromPickup).toEqual({ n: 1, missing: 0, p50Hours: 2, p90Hours: 2 });
    // The only build is after the merge, so there is none to time from.
    expect(merged.leadTime.fromBuild).toEqual(none);
  });

  it("uses the earliest pickup and the earliest build, whatever their outcome", () => {
    const { merged } = overall([
      run("pickup", 1, 0, 5, { outcome: "question" }),
      run("pickup", 1, 2 * HOUR, 2 * HOUR + 5),
      run("build", 1, 3 * HOUR, 3 * HOUR + 30, { outcome: "failed" }),
      run("build", 1, 4 * HOUR, 5 * HOUR),
      merge(1, 6 * HOUR),
    ]);
    expect(merged.leadTime.fromPickup.p50Hours).toBe(6);
    expect(merged.leadTime.fromBuild.p50Hours).toBe(3);
  });

  it("a ticket merged twice counts once, timed to its first merge", () => {
    const { merged } = overall([run("pickup", 1, 0, 5), merge(1, HOUR), merge(1, 5 * HOUR)]);
    expect(merged.tickets).toBe(1);
    expect(merged.leadTime.fromPickup).toEqual({ n: 1, missing: 0, p50Hours: 1, p90Hours: 1 });
  });

  it("a reopened issue merged again is timed, costed and judged from after its earlier merge", () => {
    const earlier = -3000;
    const { merged } = overall([
      // First cycle: merged before the window, with a fix after its first review.
      run("pickup", 1, earlier, earlier + 5, { costUsd: 10 }),
      run("build", 1, earlier + 10, earlier + 20, { costUsd: 20 }),
      run("review", 1, earlier + 30, earlier + 40),
      run("fix", 1, earlier + 50, earlier + 60),
      merge(1, earlier + 100),
      // Second cycle, merged in the window: a clean first review.
      run("pickup", 1, 0, 5, { costUsd: 1 }),
      run("build", 1, HOUR, HOUR + 30, { costUsd: 2 }),
      run("review", 1, 2 * HOUR, 2 * HOUR + 10),
      merge(1, 3 * HOUR),
    ]);
    expect(merged.tickets).toBe(1);
    expect(merged.leadTime.fromPickup).toEqual({ n: 1, missing: 0, p50Hours: 3, p90Hours: 3 });
    expect(merged.leadTime.fromBuild).toEqual({ n: 1, missing: 0, p50Hours: 2, p90Hours: 2 });
    expect(merged.cost.totalUsd).toBe(3);
    expect(merged.firstPassYield).toEqual({ reviewed: 1, clean: 1, unreviewed: 0, rate: 1 });
  });

  it("a second cycle with no pickup of its own has no pickup lead time, not the first cycle's", () => {
    const earlier = -3000;
    const { merged } = overall([run("pickup", 1, earlier, earlier + 5), merge(1, earlier + 100), run("build", 1, 0, 30), merge(1, 2 * HOUR)]);
    expect(merged.leadTime.fromPickup).toEqual(none);
    expect(merged.leadTime.fromBuild).toEqual({ n: 1, missing: 0, p50Hours: 2, p90Hours: 2 });
  });

  it("a refused merge isn't the start of a new cycle", () => {
    const { merged } = overall([
      run("pickup", 1, 0, 5, { costUsd: 1 }),
      merge(1, HOUR, { outcome: "failed", mergeCommitSha: undefined }),
      run("fix", 1, 2 * HOUR, 2 * HOUR + 10, { costUsd: 2 }),
      merge(1, 3 * HOUR),
    ]);
    expect(merged.leadTime.fromPickup.p50Hours).toBe(3);
    expect(merged.cost.totalUsd).toBe(3);
  });

  it("costs a merged ticket by its runs up to the merge, with unknown cost counted as unknown, not $0", () => {
    const { merged } = overall([
      run("pickup", 1, 0, 5, { costUsd: 1 }),
      run("build", 1, 10, 30, { costUsd: 2 }),
      run("review", 1, 40, 50),
      merge(1, 60),
      // After the merge and on a ticket that never merged: neither is in it.
      run("fix", 1, 2 * HOUR, 2 * HOUR + 5, { costUsd: 100 }),
      run("pickup", 2, 0, 5, { costUsd: 50 }),
      // A merged ticket that reported no cost at all stays out of the mean.
      run("pickup", 3, 0, 5),
      run("build", 3, 10, 30),
      merge(3, 60),
    ]);
    expect(merged.tickets).toBe(2);
    expect(merged.cost.totalUsd).toBe(3);
    expect(merged.cost.ticketsWithCost).toBe(1);
    expect(merged.cost.meanPerTicketUsd).toBe(3);
    // The review on #1 and both runs on #3.
    expect(merged.cost.unknownCostRuns).toBe(3);
  });

  it("first-pass yield over merged tickets: clean, fixed, and not reviewed", () => {
    const { merged } = overall([
      // Clean: a review, then a merge. A fix after the merge isn't part of it.
      run("review", 1, 10, 20),
      merge(1, 30),
      run("fix", 1, 2 * HOUR, 2 * HOUR + 5),
      // A fix after the first review.
      run("review", 2, 10, 20),
      run("fix", 2, 30, 40),
      run("review", 2, 50, 60),
      merge(2, 70),
      // No review on record.
      run("build", 3, 10, 20),
      merge(3, 30),
      // Reviewed but never merged: not in it.
      run("review", 4, 10, 20),
      run("fix", 4, 30, 40),
    ]);
    expect(merged.firstPassYield).toEqual({ reviewed: 2, clean: 1, unreviewed: 1, rate: 0.5 });
  });

  it("is per repo, and overall is both", () => {
    const stats = computeStats(
      [
        run("pickup", 1, 0, 5, { costUsd: 1 }),
        merge(1, 2 * HOUR),
        run("pickup", 1, 0, 5, { repo: "acme/gadgets", costUsd: 4 }),
        merge(1, 4 * HOUR, { repo: "acme/gadgets" }),
        run("pickup", 2, 0, 5, { repo: "acme/gadgets" }),
      ],
      WINDOW,
    );
    expect(stats.perRepo["acme/widgets"]?.merged.leadTime.fromPickup.p50Hours).toBe(2);
    expect(stats.perRepo["acme/gadgets"]?.merged.tickets).toBe(1);
    expect(stats.perRepo["acme/gadgets"]?.merged.leadTime.fromPickup.p50Hours).toBe(4);
    expect(stats.overall.merged.tickets).toBe(2);
    expect(stats.overall.merged.leadTime.fromPickup).toEqual({ n: 2, missing: 0, p50Hours: 2, p90Hours: 4 });
    expect(stats.overall.merged.cost.totalUsd).toBe(5);
  });

  it("a run with no start time isn't placed, so it counts in no merged number", () => {
    const undated = merge(1, 60);
    delete undated.startedAt;
    const { merged } = overall([run("pickup", 1, 0, 5), undated]);
    expect(merged.tickets).toBe(0);
  });
});

describe("computeStats", () => {
  it("doesn't change the ledger it is given", () => {
    const ledger = [run("review", 1, 0, 5), run("fix", 1, 10, 15, { costUsd: 1 })];
    const before = JSON.stringify(ledger);
    computeStats(ledger, WINDOW);
    expect(JSON.stringify(ledger)).toBe(before);
  });

  it("gives the same answer for the same input, whatever order the ledger is in", () => {
    const ledger = [run("pickup", 1, 0, 5), run("review", 1, 10, 15), run("fix", 1, 20, 25), run("pickup", 2, 0, 5, { repo: "acme/gadgets" })];
    expect(computeStats([...ledger].reverse(), WINDOW)).toEqual(computeStats(ledger, WINDOW));
  });
});

describe("by model (#137)", () => {
  const built = (issue: number, start: number, model?: string, over: Partial<RunRecord> = {}): RunRecord =>
    run("build", issue, start, start + 5, { ...(model === undefined ? {} : { model }), ...over });
  const review = (issue: number, start: number): RunRecord => run("review", issue, start, start + 5);
  const fix = (issue: number, start: number): RunRecord => run("fix", issue, start, start + 5);

  it("gives each build model its own yield and mean rounds, and the rows add up to first-pass yield", () => {
    const m = overall([
      built(1, 0, "opus"), review(1, 10),
      built(2, 0, "sonnet"), review(2, 10), fix(2, 20), review(2, 30),
      built(3, 0, "sonnet"), review(3, 10),
    ]);
    expect(m.byModel.builds).toEqual({
      opus: { reviewed: 1, clean: 1, rate: 1, meanRounds: 1 },
      sonnet: { reviewed: 2, clean: 1, rate: 0.5, meanRounds: 1.5 },
    });
    expect(m.firstPassYield).toMatchObject({ reviewed: 3, clean: 2 });
  });

  it("takes the latest build before the first review, not an earlier one or one after it", () => {
    const m = overall([built(1, 0, "sonnet"), built(1, 10, "opus"), review(1, 20), built(1, 30, "haiku"), review(1, 40)]);
    expect(Object.keys(m.byModel.builds)).toEqual(["opus"]);
  });

  it("names the model of a build from before the window", () => {
    const window = { from: new Date(at(100)), to: WINDOW.to };
    expect(Object.keys(overall([built(1, 0, "opus"), review(1, 200)], window).byModel.builds)).toEqual(["opus"]);
  });

  it("puts a build with no model, and a ticket with no build, under not recorded, sorted last", () => {
    const m = overall([built(1, 0), review(1, 10), review(2, 10), built(3, 0, "sonnet"), review(3, 10), built(4, 0, "Opus"), review(4, 10)]);
    expect(Object.keys(m.byModel.builds)).toEqual(["Opus", "sonnet", MODEL_NOT_RECORDED]);
    expect(m.byModel.builds[MODEL_NOT_RECORDED]?.reviewed).toBe(2);
  });

  it("counts runs per command and model with the corrected cost, and never an unknown cost as $0", () => {
    const m = overall([
      run("pickup", 1, 0, 5, { model: "opus", sessionId: "s1", costUsd: 1 }),
      built(1, 10, "opus", { sessionId: "s1", costUsd: 3 }),
      built(2, 10, "opus"),
      built(3, 10, "sonnet"),
      run("handback", 3, 20, 21),
    ]);
    expect(m.byModel.runs).toEqual({
      pickup: { opus: { runs: 1, knownCostRuns: 1, totalUsd: 1, meanUsd: 1 } },
      build: {
        opus: { runs: 2, knownCostRuns: 1, totalUsd: 2, meanUsd: 2 },
        sonnet: { runs: 1, knownCostRuns: 0, totalUsd: 0, meanUsd: null },
      },
    });
  });

  it("gives a model named like an Object member an ordinary row", () => {
    const m = overall([built(1, 0, "constructor"), review(1, 10)]);
    expect(Object.entries(m.byModel.builds)).toEqual([["constructor", { reviewed: 1, clean: 1, rate: 1, meanRounds: 1 }]]);
    expect(Object.entries(m.byModel.runs.build ?? {}).map(([name, row]) => [name, row.runs])).toEqual([["constructor", 1]]);
  });

  it("is split per repo, and empty for an empty ledger", () => {
    const stats = computeStats([built(1, 0, "opus"), built(2, 0, "sonnet", { repo: "acme/gadgets" })], WINDOW);
    expect(Object.keys(stats.perRepo["acme/widgets"]?.byModel.runs.build ?? {})).toEqual(["opus"]);
    expect(Object.keys(stats.perRepo["acme/gadgets"]?.byModel.runs.build ?? {})).toEqual(["sonnet"]);
    expect(overall([]).byModel).toEqual({ builds: {}, runs: {} });
  });
});
