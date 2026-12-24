import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { stateDir } from "./sources/cursor.js";
import type { Claim } from "./state.js";
import { writeStateFile } from "./state-file.js";
import { knownKeysOnly, type Raw } from "./tolerant.js";

/**
 * The store of active claims (`active.json` in the state dir, #64): what the launcher has taken on and not finished.
 * The ledger answers "what has been done"; this answers "what is being done now", so a crash or a power cut leaves a
 * trace of the run that was going and of the steps waiting behind it.
 *
 * It is an interface so a store that isn't a file on one machine can stand in later (ADR 0008): `claim` says whether the
 * step was taken, which is the question a second machine would ask. Nothing outside `main.ts` knows it is a file.
 *
 * A file that can't be read, isn't JSON, or holds a known field with a bad value is an error, never an empty store: an
 * empty one would forget the run that was going, and the ticket would sit there for ever.
 *
 * As for the ledger (#116), every entry stays in the file as it was found, and a claim whose `command` or `state` this
 * version doesn't know is kept and reported by `listAll()` instead of refusing the file.
 */

const FILE_NAME = "active.json";

export class ActiveStoreError extends Error {
  override name = "ActiveStoreError";
}

export function activePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), FILE_NAME);
}

export interface ActiveStore {
  /** Every claim this version knows, in the order they were made. Rejects if the store can't be read. */
  list(): Promise<Claim[]>;
  /** As `list`, and the claims this version doesn't know (#116). Those are never run and never removed. */
  listAll(): Promise<{ claims: Claim[]; unknown: UnknownClaim[] }>;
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
const name = z.string().min(1).max(100);

const processSchema = z.strictObject({ pgid: id, identity: z.string().min(1).max(200) });

/** Every field except the two whose values come from a list this version knows. */
const common = {
  runId: z.string().min(1).max(100),
  key: z.string().min(1).max(500),
  repo: z.string().regex(/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/),
  issue: id,
  attempt: id,
  resumed: z.boolean().optional(),
  machine: z.string().min(1).max(255),
  queuedAt: z.iso.datetime(),
  startedAt: z.iso.datetime().optional(),
  triggerCommentId: id.optional(),
  triggerReactionId: id.optional(),
  // A `build` the auto-approval label approved (#177).
  approvedBy: z.literal("label").optional(),
  retryCommentId: id.optional(),
  answerCommentIds: z.array(id).optional(),
  seenCommentId: id.optional(),
  unblocked: z.literal(true).optional(),
  // A `fix` for failing checks (#112), as on the ledger record.
  reason: z.literal("checks").optional(),
  // The launcher's one try by itself after a failure that may pass (#110), as on the ledger record.
  autoRetry: z.literal(true).optional(),
  planId: z.string().min(1).optional(),
  pr: id.optional(),
  headSha: sha.optional(),
  baseSha: sha.optional(),
  process: processSchema.optional(),
};

/** A claim this version knows, and the only kind it writes. */
const claimSchema = z.strictObject({
  ...common,
  command: z.enum(["pickup", "build", "review", "fix", "sync"]),
  state: z.enum(["queued", "running"]),
});

/** A claim that is valid except for a command or state this version doesn't have. */
const openClaimSchema = z.strictObject({ ...common, command: name, state: name });

const KNOWN_KEYS = Object.keys(claimSchema.shape);
const NESTED_KEYS = { process: Object.keys(processSchema.shape) };

const fileSchema = z.looseObject({ version: z.literal(1), claims: z.array(z.unknown()) });

/**
 * A claim this version can't run (#116): kept in the file, never started, never dropped. It carries what the start log
 * needs and what a new claim must not collide with. The strings are as found.
 */
export interface UnknownClaim {
  runId: string;
  key: string;
  repo: string;
  issue: number;
  command: string;
  state: string;
}

interface Item {
  /** The entry as found on disk, written back as it is. */
  raw: unknown;
  /** Set for a claim this version knows. */
  claim?: Claim;
  /** Set for one it doesn't. */
  unknown?: UnknownClaim;
}

interface Loaded {
  top: Raw;
  items: Item[];
}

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

  async function read(): Promise<Loaded> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { top: {}, items: [] };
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
    const { claims: entries, ...top } = parsed.data;
    const items: Item[] = entries.map((entry) => {
      const seen = knownKeysOnly(entry, KNOWN_KEYS, NESTED_KEYS);
      const known = claimSchema.safeParse(seen);
      if (known.success) return { raw: entry, claim: known.data };
      // Not a claim this version can run. It must still be one it can read, or the file is refused: a bad value in a
      // known field is never taken for "newer".
      const open = openClaimSchema.safeParse(seen);
      if (!open.success) throw new ActiveStoreError(`the active claims at ${file} don't match the expected shape; fix or move the file`);
      const { runId, key, repo, issue, command, state } = open.data;
      return { raw: entry, unknown: { runId, key, repo, issue, command, state } };
    });
    return { top, items };
  }

  const claimsOf = (items: readonly Item[]): Claim[] => items.flatMap((item) => (item.claim === undefined ? [] : [item.claim]));

  /** Writes `entries` as they are: the ones this version didn't change keep every key they had. */
  const write = (top: Raw, entries: readonly unknown[]): Promise<void> =>
    writeStateFile(file, `${JSON.stringify({ ...top, version: 1, claims: entries })}\n`, { dirMode: 0o700 });

  return {
    list: () => exclusive(async () => claimsOf((await read()).items)),
    listAll: () =>
      exclusive(async () => {
        const { items } = await read();
        return {
          claims: claimsOf(items),
          unknown: items.flatMap((item) => (item.unknown === undefined ? [] : [item.unknown])),
        };
      }),
    claim: (claim) =>
      exclusive(async () => {
        const next = checkClaim(claim);
        const { top, items } = await read();
        // An unknown claim counts too: it is somebody's step, and taking the same one twice is what the key prevents.
        const taken = items.some((item) => {
          const held = item.claim ?? item.unknown;
          return held !== undefined && (held.key === next.key || held.runId === next.runId);
        });
        if (taken) return false;
        await write(top, [...items.map((item) => item.raw), next]);
        return true;
      }),
    replace: (runId, next) =>
      exclusive(async () => {
        const checked = checkClaim(next);
        const { top, items } = await read();
        const index = items.findIndex((item) => item.claim?.runId === runId);
        if (index === -1) throw new ActiveStoreError("there is no such claim to replace");
        await write(top, items.map((item, at) => (at === index ? checked : item.raw)));
      }),
    finish: (runId) =>
      exclusive(async () => {
        const { top, items } = await read();
        const left = items.filter((item) => item.claim?.runId !== runId);
        // An unknown claim is never removed here: this version can't tell what finishing it would mean.
        if (left.length !== items.length) await write(top, left.map((item) => item.raw));
      }),
  };
}
