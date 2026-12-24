import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { MODEL_PATTERN } from "./models.js";
import { pathGlob } from "./path-glob.js";
import { previewSchema } from "./preview/schema.js";

const DEFAULT_CONFIG_DIR = "~/.config/krispy-pipeline/projects";

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.KRISPY_CONFIG_DIR;
  return expandHome(override !== undefined && override !== "" ? override : DEFAULT_CONFIG_DIR);
}

const limitsSchema = z.strictObject({
  maxPlanRounds: z.number().int().positive().default(3),
  /** ADR 0009, amended for #85: five agent reviews, so the fix-and-review round after an approval doesn't eat a blocker's budget. */
  maxPrRounds: z.number().int().positive().default(5),
  runMinutes: z.number().int().positive().default(60),
});

const idSchema = z.string().min(1);
const repoSchema = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "must look like owner/name");

/** A numeric GitHub user or App ID. Logins are never accepted (ADR 0003). */
const numericIdSchema = z.number().int().positive();

const modelSchema = z.string().regex(MODEL_PATTERN, "must be a model alias or ID: letters, digits, '.', '-', '[' and ']'");

/**
 * The model each runner command starts on (#119). Every key is optional: an unset one takes the default in `runner.ts`,
 * and an unset `review` adds nothing to the review prompt. Strict, so a misspelled key is an error, not a silent default.
 */
const modelsSchema = z.strictObject({
  pickup: modelSchema.optional(),
  build: modelSchema.optional(),
  review: modelSchema.optional(),
  fix: modelSchema.optional(),
  sync: modelSchema.optional(),
});

/**
 * Opt-in auto-approval (#177, ADR 0020): a ticket carrying `label`, added by an allowlisted ID, has a low-risk plan
 * approved in advance. An auto-approved PR that changes a file matching `holdPaths` waits for a person, so the list may
 * not be empty.
 */
const autoApproveSchema = z.strictObject({
  label: z.string().min(1),
  holdPaths: z.array(pathGlob).min(1),
});

/** Settings that were accepted and read by nothing (#121). Named, so an old config file says why it no longer loads. */
const REMOVED_KEYS: ReadonlySet<string> = new Set(["planApproval", "decisions"]);

/** The message for unknown top-level keys, or `undefined` (zod's own) when none of them is a removed one. */
function removedKeysMessage(keys: readonly string[]): string | undefined {
  const removed = keys.filter((key) => REMOVED_KEYS.has(key));
  if (removed.length === 0) return undefined;
  const unknown = keys.filter((key) => !REMOVED_KEYS.has(key));
  const parts = removed.map((key) => `${key} was removed because nothing read it, delete the line`);
  if (unknown.length > 0) parts.push(`unrecognized: ${unknown.join(", ")}`);
  return parts.join("; ");
}

const projectShape = {
  id: idSchema,
  repo: repoSchema,
  /** Only GitHub has a tracker so far. */
  tracker: z.enum(["github"], { error: "only github is supported" }).default("github"),
  auth: z.enum(["app", "byo-token"]).default("app"),
  /** Numeric user IDs whose commands (`/approve`, `/changes`, …) count. Never empty: no allowlist, no commands. */
  commandUserIds: z.array(numericIdSchema).min(1),
  /**
   * The reviewer App's bot user ID: the `user.id` its reviews carry, which is NOT the App ID (ADR 0003). Verdicts in
   * `app` mode must come from it.
   */
  reviewerBotUserId: numericIdSchema.optional(),
  /** Opt-in: one issue per project that always shows what waits, runs and merged (#175, ADR 0019). */
  digest: z.boolean().optional(),
  /** The label that starts work on a ticket. */
  triggerLabel: z.string().min(1).default("agent:build"),
  /** Opt-in auto-approval (#177). Absent means a person approves every plan. */
  autoApprove: autoApproveSchema.optional(),
  workdir: z.string().min(1).transform(expandHome),
  /**
   * Tools a headless run may use, as Claude Code `--allowedTools` rules. Must not be empty and must not hold a wildcard
   * Bash rule: the runner checks both before it starts anything (`LocalRunner`).
   */
  allowedTools: z.array(z.string()).default([]),
  setup: z.array(z.string()).default([]),
  /**
   * The commands a build must be able to run. `pnpm check-project` (#117) runs each one and checks that `allowedTools`
   * allows it. The launcher itself doesn't read it.
   */
  checks: z.array(z.string()).default([]),
  /**
   * How the launcher's merge step merges an approved, green PR (ADR 0010). A merge commit by default, so the builder's
   * commits stay in the history; the repo must allow the method chosen, or GitHub refuses the merge.
   */
  mergeMethod: z.enum(["merge", "squash", "rebase"]).default("merge"),
  limits: limitsSchema.prefault({}),
  /** The model for each step (#119). Absent, or a key left out, means the default for that step. */
  models: modelsSchema.optional(),
  /** Opt-in phone-app previews (#96). Absent means the project runs exactly as before. */
  preview: previewSchema.optional(),
};

export const projectSchema = z.strictObject(projectShape, {
  error: (issue) => (issue.code === "unrecognized_keys" ? removedKeysMessage(issue.keys) : undefined),
}).refine((project) => project.auth !== "app" || project.reviewerBotUserId !== undefined, {
  path: ["reviewerBotUserId"],
  message: "is required when auth is app",
}).refine((project) => project.autoApprove === undefined || project.autoApprove.label.toLowerCase() !== project.triggerLabel.toLowerCase(), {
  path: ["autoApprove", "label"],
  message: "must differ from triggerLabel, or every ticket would be auto-approved",
});

export type Project = z.output<typeof projectSchema>;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "unknown error";
}

/**
 * Reads `path` only if it is a regular file at the moment it is opened, else returns `undefined`. Opening non-blocking
 * and checking the open descriptor means an entry swapped for a FIFO after the directory scan can't block the read.
 */
function readRegularFile(path: string): string | undefined {
  // O_NONBLOCK is undefined on Windows, where there are no FIFOs to guard against.
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    return fstatSync(fd).isFile() ? readFileSync(fd, "utf8") : undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * Loads every `*.yaml` file in `dir`. Extensions are matched case-insensitively, so `widgets.YAML` loads too, and
 * `.yml` in any case is rejected, not ignored. Throws one error listing every file and field that failed, including
 * duplicate `id` or `repo` across files; nothing is returned unless every file is valid.
 * Messages carry paths and schema messages only, never parsed values.
 *
 * Deliberately ignored: subdirectories and other non-regular files (such as FIFOs), and files named exactly `.yaml`
 * or `.yml` (hidden files with no extension). Symlinks are followed, so a linked config file loads (e.g. one kept in a
 * dotfiles repo) and a link to a directory is skipped like a directory.
 */
export function loadProjects(dir: string): Project[] {
  // Only regular files are considered, so directories, FIFOs and other special files are skipped whatever their name
  // (a FIFO would block the read). An entry that can't be stat'ed (a broken symlink, a symlink loop, no permission) is
  // kept, so reading it reports the problem in the combined error.
  const isCandidate = (name: string): boolean => {
    try {
      return statSync(join(dir, name)).isFile();
    } catch {
      return true;
    }
  };
  const names = readdirSync(dir).filter(isCandidate).sort();
  // extname ignores a leading dot, so hidden files named just ".yaml" or ".yml" are neither loaded nor reported.
  const extension = (name: string): string => extname(name).toLowerCase();
  const files = names.filter((name) => extension(name) === ".yaml");

  const problems: string[] = [];
  for (const name of names.filter((n) => extension(n) === ".yml")) {
    problems.push(`${name}: unsupported extension, rename it to .yaml`);
  }
  const loaded: Project[] = [];
  const identities: { file: string; id?: string; repo?: string }[] = [];

  for (const file of files) {
    let raw: unknown;
    try {
      const text = readRegularFile(join(dir, file));
      if (text === undefined) {
        // Was a regular file at scan time but not when opened: report it rather than skip it silently.
        problems.push(`${file}: not a regular file when read, check the config directory`);
        continue;
      }
      raw = parse(text);
    } catch (err) {
      problems.push(`${file}: could not read or parse YAML (${errorMessage(err).split("\n")[0]})`);
      continue;
    }
    // Validated with the same field schemas as the project, so only well-formed values are compared.
    const fields = z.record(z.string(), z.unknown()).safeParse(raw);
    if (fields.success) {
      const id = idSchema.safeParse(fields.data.id);
      const repo = repoSchema.safeParse(fields.data.repo);
      identities.push({
        file,
        ...(id.success ? { id: id.data } : {}),
        ...(repo.success ? { repo: repo.data.toLowerCase() } : {}),
      });
    }
    const result = projectSchema.safeParse(raw);
    if (!result.success) {
      for (const issue of result.error.issues) {
        const field = issue.path.length > 0 ? issue.path.join(".") : "(root)";
        problems.push(`${file}: ${field}: ${issue.message}`);
      }
      continue;
    }
    loaded.push(result.data);
  }

  const seen = { id: new Map<string, string>(), repo: new Map<string, string>() };
  // Checked for every file that parsed, even ones with other schema errors, so duplicates surface alongside them.
  for (const identity of identities) {
    for (const key of ["id", "repo"] as const) {
      const value = identity[key];
      if (value === undefined) continue;
      const file = identity.file;
      const first = seen[key].get(value);
      if (first === undefined) seen[key].set(value, file);
      else problems.push(`${file}: ${key}: duplicate of ${first}`);
    }
  }

  if (problems.length > 0) {
    throw new Error(`Invalid project config:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
  return loaded;
}
