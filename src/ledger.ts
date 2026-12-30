import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { MODEL_PATTERN } from "./models.js";
import { stateDir } from "./sources/cursor.js";
import { BLOCKING_KINDS, FAILURE_CODES, HANDBACK_KINDS, type BlockingKind, type RunRecord } from "./state.js";
import { writeStateFile } from "./state-file.js";
import { knownKeysOnly, type Raw } from "./tolerant.js";

/**
 * The run ledger (`runs.json` in the state dir): what the launcher did, per ticket. `decide()` reads it to know which
 * comments were acted on and which comments and reviews a launcher run posted (ADR 0003).
 *
 * A file that can't be read, isn't JSON, or holds a known field with a bad value is an error, never an empty ledger: an
 * empty one would let an `/approve` that was already acted on fire again.
 *
 * It is read so that a launcher can go back to an older version (#116). Every entry stays in the file exactly as it was
 * found, and an append writes them all back. What the rest of the launcher sees is a copy cut down to the keys this
 * version knows. An entry whose `command`, `outcome` or `failureCode` isn't in this version's lists is an unknown run:
 * `load()` leaves it out, so it takes no part in any decision, and `loadAll()` reports it so the launcher can say so and
 * leave its ticket alone.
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
const name = z.string().min(1).max(100);

const tokensSchema = z.strictObject({
  input: count.optional(),
  output: count.optional(),
  cacheRead: count.optional(),
  cacheWrite: count.optional(),
});

const followUpSchema = z.strictObject({
  pr: id,
  threads: z.array(z.string().regex(/^PRRT_[A-Za-z0-9_-]{1,100}$/)).min(1).max(200),
  issue: id.optional(),
  list: z.literal(true).optional(),
});

/** A review's blocking findings per kind (#190). A kind a newer launcher adds is cut from what this version reads. */
const blockingSchema = z.strictObject(
  Object.fromEntries(BLOCKING_KINDS.map((kind) => [kind, count.optional()])) as Record<BlockingKind, z.ZodOptional<typeof count>>,
);

const handbackFields = { pr: id.optional(), headSha: sha.optional(), baseSha: sha.optional() };
/** What a hand-back was about (#122). */
const handbackSchema = z.strictObject({ kind: z.enum(HANDBACK_KINDS), ...handbackFields });
/** The same, with a kind this version doesn't have: the record is then an unknown run (#116) and not a refused file. */
const openHandbackSchema = z.strictObject({ kind: name, ...handbackFields });

/** Every field except the four whose values come from a list this version knows. */
const common = {
  repo: z.string().regex(/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/),
  issue: id,
  triggerCommentId: id.optional(),
  triggerReactionId: id.optional(),
  // A `build` the auto-approval label approved (#177).
  approvedBy: z.literal("label").optional(),
  retryCommentId: id.optional(),
  answerCommentIds: z.array(id).optional(),
  seenCommentId: id.optional(),
  // The run this record is the end of, so a claim left in `active.json` can be matched to it (#64).
  runId: z.string().min(1).max(100).optional(),
  commentIds: z.array(id),
  sessionId: z.string().min(1).optional(),
  planId: z.string().min(1).optional(),
  headSha: sha.optional(),
  baseSha: sha.optional(),
  failedRunId: z.string().min(1).optional(),
  bodyHash: z.string().regex(/^[0-9a-f]{12}$/).optional(),
  // A `pickup` the sweep started because the ticket's blockers had closed (#107).
  unblocked: z.literal(true).optional(),
  // A `fix` the launcher started because an approved head's checks were failing (#112).
  reason: z.literal("checks").optional(),
  // The launcher's one try by itself after a failure that may pass (#110).
  autoRetry: z.literal(true).optional(),
  // The edits of a run that was cut short (timeout, crash, refused command) were saved for the next one (#124, #153).
  editsKept: z.literal(true).optional(),
  // Whether a `preview` asked for a phone check (#100).
  phoneCheck: z.boolean().optional(),
  blocking: blockingSchema.optional(),
  mergeCommitSha: sha.optional(),
  // The ticket opened for the findings an approved PR left open (#85). Thread IDs are GitHub node IDs.
  followUp: followUpSchema.optional(),
  costUsd: z.number().finite().nonnegative().optional(),
  numTurns: z.number().int().nonnegative().optional(),
  tokens: tokensSchema.optional(),
  // The model the step ran on (#119), a name from the same pattern the project config uses.
  model: z.string().regex(MODEL_PATTERN).optional(),
  startedAt: z.iso.datetime().optional(),
  finishedAt: z.iso.datetime().optional(),
};

/**
 * A record this version knows, and the only kind it writes. `ready` is read so an old ledger still loads; nothing writes
 * it any more (#37). `failureCode` is a reason from a closed list (#74).
 */
const runRecordSchema = z.strictObject({
  ...common,
  command: z.enum(["pickup", "build", "review", "fix", "sync", "merge", "handback", "ready", "remind", "reply", "followup", "preview"]),
  outcome: z.enum(["done", "question", "failed", "timeout", "cancelled"]),
  failureCode: z.enum(FAILURE_CODES).optional(),
  handback: handbackSchema.optional(),
});

/** A record that is valid except for a command, outcome, failure code or hand-back kind this version doesn't have. */
const openRecordSchema = z.strictObject({
  ...common,
  command: name,
  outcome: name,
  failureCode: name.optional(),
  handback: openHandbackSchema.optional(),
});

const KNOWN_KEYS = Object.keys(runRecordSchema.shape);
const NESTED_KEYS = {
  followUp: Object.keys(followUpSchema.shape),
  tokens: Object.keys(tokensSchema.shape),
  handback: Object.keys(handbackSchema.shape),
  blocking: Object.keys(blockingSchema.shape),
};

const fileSchema = z.looseObject({ version: z.literal(1), runs: z.array(z.unknown()) });

/**
 * A record this version can't read as a run (#116): kept in the file, in no decision. It carries what the start log and
 * `pnpm stats` need and nothing else. The strings are as found, never a type this version trusts.
 */
export interface UnknownRun {
  repo: string;
  issue: number;
  command: string;
  outcome: string;
  failureCode?: string;
  startedAt?: string;
}

export interface Ledger {
  /** Every record this version knows. An unknown record is not here. */
  load(): Promise<RunRecord[]>;
  /** As `load`, and the records this version doesn't know. */
  loadAll(): Promise<{ runs: RunRecord[]; unknown: UnknownRun[] }>;
  /** Adds one record. Resolves once it is on disk. */
  append(record: RunRecord): Promise<void>;
}

interface Loaded {
  /** The file's own top-level keys, written back as found. */
  top: Raw;
  /** Every entry, as found. */
  entries: unknown[];
  runs: RunRecord[];
  unknown: UnknownRun[];
}

export function createLedger(file: string = ledgerPath()): Ledger {
  // One chain, so appends can't interleave and `load` sees every append that was started before it.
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
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { top: {}, entries: [], runs: [], unknown: [] };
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
    const { runs: entries, ...top } = parsed.data;
    const runs: RunRecord[] = [];
    const unknown: UnknownRun[] = [];
    for (const entry of entries) {
      const seen = knownKeysOnly(entry, KNOWN_KEYS, NESTED_KEYS);
      const known = runRecordSchema.safeParse(seen);
      if (known.success) {
        runs.push(known.data);
        continue;
      }
      // Not a run this version knows. It is still a record it can read, or the file is refused: a bad value in a known
      // field is never taken for "newer".
      const open = openRecordSchema.safeParse(seen);
      if (!open.success) throw new LedgerError(`the run ledger at ${file} doesn't match the expected shape; fix or move it`);
      const { repo, issue, command, outcome, failureCode, startedAt } = open.data;
      unknown.push({
        repo,
        issue,
        command,
        outcome,
        ...(failureCode === undefined ? {} : { failureCode }),
        ...(startedAt === undefined ? {} : { startedAt }),
      });
    }
    return { top, entries, runs, unknown };
  }

  return {
    load: () => exclusive(async () => (await read()).runs),
    loadAll: () =>
      exclusive(async () => {
        const { runs, unknown } = await read();
        return { runs, unknown };
      }),
    append: (record) =>
      exclusive(async () => {
        const checked = runRecordSchema.safeParse(record);
        if (!checked.success) throw new LedgerError("refusing to write a run record that doesn't match the ledger's shape");
        const { top, entries } = await read();
        await writeStateFile(file, `${JSON.stringify({ ...top, version: 1, runs: [...entries, checked.data] })}\n`);
      }),
  };
}
