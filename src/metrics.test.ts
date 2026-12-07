import { describe, expect, it } from "vitest";
import { computeStats, isHumanTouch, percentile, type Metrics, type Window } from "./metrics.js";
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

  it("a merge that went through, a failed run and a legacy ready are not touches", () => {
    expect(isHumanTouch(run("merge", 1, 0, 1))).toBe(false);
    expect(isHumanTouch(run("build", 1, 0, 1, { outcome: "failed" }))).toBe(false);
    expect(isHumanTouch(run("ready", 1, 0, 1))).toBe(false);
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
      { ticket: "acme/widgets#1", usd: 2.5 },
      { ticket: "acme/widgets#2", usd: 0.25 },
    ]);
  });

  it("is per repo", () => {
    const stats = computeStats([...ledger, run("pickup", 1, 0, 5, { repo: "acme/gadgets", costUsd: 10 })], WINDOW);
    expect(stats.perRepo["acme/gadgets"]?.cost.totalUsd).toBe(10);
    expect(stats.perRepo["acme/widgets"]?.cost.totalUsd).toBeCloseTo(2.75);
    expect(stats.overall.cost.totalUsd).toBeCloseTo(12.75);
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
