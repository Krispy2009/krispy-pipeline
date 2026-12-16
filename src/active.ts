import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { stateDir } from "./sources/cursor.js";
import type { Claim } from "./state.js";
import { writeStateFile } from "./state-file.js";

/**
 * The store of active claims (`active.json` in the state dir, #64): what the launcher has taken on and not finished.
 * The ledger answers "what has been done"; this answers "what is being done now", so a crash or a power cut leaves a
 * trace of the run that was going and of the steps waiting behind it.
 *
 * It is an interface so a store that isn't a file on one machine can stand in later (ADR 0008): `claim` says whether the
 * step was taken, which is the question a second machine would ask. Nothing outside `main.ts` knows it is a file.
 *
 * A file that can't be read or doesn't validate is an error, never an empty store: an empty one would forget the run
 * that was going, and the ticket would sit there for ever.
 */

const FILE_NAME = "active.json";

export class ActiveStoreError extends Error {
  override name = "ActiveStoreError";
}

export function activePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), FILE_NAME);
}

export interface ActiveStore {
  /** Every claim, in the order they were made. Rejects if the store can't be read. */
  list(): Promise<Claim[]>;
  /**
   * Takes a step on. Resolves `false`, writing nothing, when a claim for the same step (`key`) or run is already there.
   * Rejects when the claim couldn't be written, and then the step must not start.
   */
  claim(claim: Claim): Promise<boolean>;
  /** Swaps the claim `runId` for `next`, in the same place in the order. Rejects if there is no such claim. */
  replace(runId: string, next: Claim): Promise<void>;
  /** Removes the claim. Not an error when it is already gone. Resolves once the removal is on disk. */
  finish(runId: string): Promise<void>;
}

const id = z.number().int().positive();
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

const claimSchema = z.strictObject({
  runId: z.string().min(1).max(100),
  key: z.string().min(1).max(500),
  repo: z.string().regex(/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/),
  issue: id,
  command: z.enum(["pickup", "build", "review", "fix", "sync"]),
  state: z.enum(["queued", "running"]),
  attempt: id,
  resumed: z.boolean().optional(),
  machine: z.string().min(1).max(255),
  queuedAt: z.iso.datetime(),
  startedAt: z.iso.datetime().optional(),
  triggerCommentId: id.optional(),
  triggerReactionId: id.optional(),
  retryCommentId: id.optional(),
  answerCommentIds: z.array(id).optional(),
  seenCommentId: id.optional(),
  planId: z.string().min(1).optional(),
  pr: id.optional(),
  headSha: sha.optional(),
  baseSha: sha.optional(),
  process: z.strictObject({ pgid: id, identity: z.string().min(1).max(200) }).optional(),
});

const fileSchema = z.strictObject({ version: z.literal(1), claims: z.array(claimSchema) });

/**
 * The claim for the same step, waiting to run again (#64): what `claim` held, with `changes` on top, `queued`, and without
 * the time it started and the process it had, which belong to the attempt that was cut off. A `changes` value of
 * `undefined` removes that field.
 */
export function requeue(claim: Claim, changes: Partial<Claim> & { runId: string }): Claim {
  const next: Claim = { ...claim, ...changes, state: "queued" };
  delete next.startedAt;
  delete next.process;
  const loose = next as unknown as Record<string, unknown>;
  for (const key of Object.keys(loose)) if (loose[key] === undefined) delete loose[key];
  return next;
}

/** Throws `ActiveStoreError` unless `claim` is one the file could hold, so a bad claim is refused before it is written. */
export function checkClaim(claim: Claim): Claim {
  const checked = claimSchema.safeParse(claim);
  if (!checked.success) throw new ActiveStoreError("refusing to write a claim that doesn't match the store's shape");
  return checked.data;
}

export function createActiveStore(file: string = activePath()): ActiveStore {
  // One chain, so writes can't interleave and a read sees every write that was started before it.
  let chain: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work);
    chain = next.catch(() => undefined);
    return next;
  };

  async function read(): Promise<Claim[]> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new ActiveStoreError(`could not read the active claims at ${file}`);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new ActiveStoreError(`the active claims at ${file} are not valid JSON; fix or move the file, the launcher won't guess`);
    }
    const parsed = fileSchema.safeParse(raw);
    if (!parsed.success) throw new ActiveStoreError(`the active claims at ${file} don't match the expected shape; fix or move the file`);
    return parsed.data.claims;
  }

  const write = (claims: Claim[]): Promise<void> =>
    writeStateFile(file, `${JSON.stringify({ version: 1, claims })}\n`, { dirMode: 0o700 });

  return {
    list: () => exclusive(read),
    claim: (claim) =>
      exclusive(async () => {
        const next = checkClaim(claim);
        const claims = await read();
        if (claims.some((held) => held.key === next.key || held.runId === next.runId)) return false;
        await write([...claims, next]);
        return true;
      }),
    replace: (runId, next) =>
      exclusive(async () => {
        const checked = checkClaim(next);
        const claims = await read();
        const index = claims.findIndex((held) => held.runId === runId);
        if (index === -1) throw new ActiveStoreError("there is no such claim to replace");
        claims[index] = checked;
        await write(claims);
      }),
    finish: (runId) =>
      exclusive(async () => {
        const claims = await read();
        const left = claims.filter((held) => held.runId !== runId);
        if (left.length !== claims.length) await write(left);
      }),
  };
}
