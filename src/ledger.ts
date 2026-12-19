import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { stateDir } from "./sources/cursor.js";
import { FAILURE_CODES, type RunRecord } from "./state.js";
import { writeStateFile } from "./state-file.js";

/**
 * The run ledger (`runs.json` in the state dir): what the launcher did, per ticket. `decide()` reads it to know which
 * comments were acted on and which comments and reviews a launcher run posted (ADR 0003).
 *
 * A file that can't be read or doesn't validate is an error, never an empty ledger: an empty one would let an
 * `/approve` that was already acted on fire again.
 */

const FILE_NAME = "runs.json";

export class LedgerError extends Error {
  override name = "LedgerError";
}

export function ledgerPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), FILE_NAME);
}

const id = z.number().int().positive();
const count = z.number().int().nonnegative();
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

const runRecordSchema = z.strictObject({
  repo: z.string().regex(/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/),
  issue: id,
  // `ready` is read so an old ledger still loads; nothing writes it any more (#37).
  // `sync` (#66). An older launcher refuses a ledger that holds a `sync` record or a `baseSha` (the file schema is strict).
  // `followup` (#85): an older launcher refuses a ledger that holds one, as for `sync`.
  // `preview` (#96): an older launcher refuses a ledger that holds one, as for `followup`.
  command: z.enum(["pickup", "build", "review", "fix", "sync", "merge", "handback", "ready", "remind", "reply", "followup", "preview"]),
  outcome: z.enum(["done", "question", "failed", "timeout", "cancelled"]),
  triggerCommentId: id.optional(),
  triggerReactionId: id.optional(),
  // #63. An older launcher refuses a ledger that holds any of these three (the file schema is strict).
  retryCommentId: id.optional(),
  answerCommentIds: z.array(id).optional(),
  seenCommentId: id.optional(),
  // #64: the run this record is the end of, so a claim left in `active.json` can be matched to it. An older launcher
  // refuses a ledger that holds one (the file schema is strict).
  runId: z.string().min(1).max(100).optional(),
  commentIds: z.array(id),
  sessionId: z.string().min(1).optional(),
  planId: z.string().min(1).optional(),
  headSha: sha.optional(),
  baseSha: sha.optional(),
  failedRunId: z.string().min(1).optional(),
  // #74: why a run ended `failed`, from a closed list. An older launcher refuses a ledger that holds one (the file schema
  // is strict).
  failureCode: z.enum(FAILURE_CODES).optional(),
  bodyHash: z.string().regex(/^[0-9a-f]{12}$/).optional(),
  mergeCommitSha: sha.optional(),
  // #85: the ticket opened for the findings an approved PR left open. Thread IDs are GitHub node IDs.
  followUp: z
    .strictObject({
      pr: id,
      threads: z.array(z.string().regex(/^PRRT_[A-Za-z0-9_-]{1,100}$/)).min(1).max(200),
      issue: id.optional(),
    })
    .optional(),
  costUsd: z.number().finite().nonnegative().optional(),
  numTurns: z.number().int().nonnegative().optional(),
  tokens: z
    .strictObject({
      input: count.optional(),
      output: count.optional(),
      cacheRead: count.optional(),
      cacheWrite: count.optional(),
    })
    .optional(),
  startedAt: z.iso.datetime().optional(),
  finishedAt: z.iso.datetime().optional(),
});

const fileSchema = z.strictObject({ version: z.literal(1), runs: z.array(runRecordSchema) });

export interface Ledger {
  load(): Promise<RunRecord[]>;
  /** Adds one record. Resolves once it is on disk. */
  append(record: RunRecord): Promise<void>;
}

export function createLedger(file: string = ledgerPath()): Ledger {
  // One chain, so appends can't interleave and `load` sees every append that was started before it.
  let chain: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work);
    chain = next.catch(() => undefined);
    return next;
  };

  async function read(): Promise<RunRecord[]> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new LedgerError(`could not read the run ledger at ${file}`);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new LedgerError(`the run ledger at ${file} is not valid JSON; fix or move it, the launcher won't guess`);
    }
    const parsed = fileSchema.safeParse(raw);
    if (!parsed.success) throw new LedgerError(`the run ledger at ${file} doesn't match the expected shape; fix or move it`);
    return parsed.data.runs;
  }

  return {
    load: () => exclusive(read),
    append: (record) =>
      exclusive(async () => {
        const checked = runRecordSchema.safeParse(record);
        if (!checked.success) throw new LedgerError("refusing to write a run record that doesn't match the ledger's shape");
        const runs = [...(await read()), checked.data];
        await writeStateFile(file, `${JSON.stringify({ version: 1, runs })}\n`);
      }),
  };
}
