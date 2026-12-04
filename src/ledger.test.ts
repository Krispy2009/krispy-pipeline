import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLedger, LedgerError, ledgerPath } from "./ledger.js";
import type { RunRecord } from "./state.js";

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "krispy-ledger-"));
  file = join(dir, "nested", "runs.json");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const record = (over: Partial<RunRecord> = {}): RunRecord => ({
  repo: "acme/widgets",
  issue: 7,
  command: "pickup",
  outcome: "done",
  commentIds: [5001],
  sessionId: "sess-1",
  planId: "p7-202612041906",
  triggerCommentId: 4001,
  startedAt: "2026-12-04T10:00:00.000Z",
  finishedAt: "2026-12-04T10:01:00.000Z",
  ...over,
});

describe("ledger", () => {
  it("is empty when there is no file yet", async () => {
    await expect(createLedger(file).load()).resolves.toEqual([]);
  });

  it("round-trips a record with every field, creating the directory", async () => {
    const ledger = createLedger(file);
    await ledger.append(record());
    expect(await createLedger(file).load()).toEqual([record()]);
  });

  it("keeps records in the order they were appended, even when appends overlap", async () => {
    const ledger = createLedger(file);
    await Promise.all([1, 2, 3, 4, 5].map((issue) => ledger.append(record({ issue }))));
    expect((await ledger.load()).map((r) => r.issue)).toEqual([1, 2, 3, 4, 5]);
  });

  it("a load started after an append sees it", async () => {
    const ledger = createLedger(file);
    void ledger.append(record());
    expect(await ledger.load()).toHaveLength(1);
  });

  it("writes through a temp file that is gone afterwards, readable only by the owner", async () => {
    await createLedger(file).append(record());
    expect(await readdir(join(dir, "nested"))).toEqual(["runs.json"]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("a corrupt file is an error, never an empty ledger", async () => {
    await createLedger(file).append(record());
    await writeFile(file, "{ not json");
    const ledger = createLedger(file);
    await expect(ledger.load()).rejects.toBeInstanceOf(LedgerError);
    await expect(ledger.append(record())).rejects.toBeInstanceOf(LedgerError);
    expect(await readFile(file, "utf8")).toBe("{ not json");
  });

  it("a file of the wrong shape is an error", async () => {
    await createLedger(file).append(record());
    await writeFile(file, JSON.stringify({ version: 1, runs: [{ repo: "acme/widgets" }] }));
    await expect(createLedger(file).load()).rejects.toBeInstanceOf(LedgerError);
  });

  it("refuses to write a record that doesn't match the shape, and a later append still works", async () => {
    const ledger = createLedger(file);
    await expect(ledger.append(record({ headSha: "not-a-sha" }))).rejects.toBeInstanceOf(LedgerError);
    await ledger.append(record());
    expect(await ledger.load()).toHaveLength(1);
  });

  it("puts runs.json in the state dir", () => {
    expect(ledgerPath({ XDG_STATE_HOME: "/state" })).toBe("/state/krispy-pipeline/runs.json");
  });
});
