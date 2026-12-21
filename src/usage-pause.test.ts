import { describe, expect, it } from "vitest";
import { FIRST_WAIT_MS, MAX_WAIT_MS, waitFor } from "./usage-pause.js";

const MIN = 60_000;

describe("waitFor", () => {
  it("starts at 30 minutes and doubles up to 4 hours", () => {
    expect([0, 1, 2, 3, 4, 5, 50].map(waitFor)).toEqual([30 * MIN, 60 * MIN, 120 * MIN, 240 * MIN, 240 * MIN, 240 * MIN, 240 * MIN]);
    expect(waitFor(0)).toBe(FIRST_WAIT_MS);
    expect(waitFor(9)).toBe(MAX_WAIT_MS);
  });

  it("treats a negative or fractional count as the nearest whole step", () => {
    expect(waitFor(-3)).toBe(30 * MIN);
    expect(waitFor(1.9)).toBe(60 * MIN);
  });
});
