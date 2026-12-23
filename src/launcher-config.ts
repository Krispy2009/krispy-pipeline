import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { expandHome, type Project } from "./config.js";

/** The names `launcher.yaml` may use. Adding an implementation means adding its name here and its wiring in `main.ts`. */
export const SOURCE_NAMES = ["polling"] as const;
export const RUNNER_NAMES = ["local"] as const;

export const launcherConfigSchema = z.strictObject({
  /** Where events come from. Every source feeds one dedupe step (ADR 0008). */
  sources: z
    .array(z.enum(SOURCE_NAMES))
    .min(1, "must name at least one source")
    .refine((names) => new Set(names).size === names.length, "must not repeat a source")
    .default(["polling"]),
  /** Where Claude Code runs. One runner. */
  runner: z.enum(RUNNER_NAMES).default("local"),
  /**
   * The sweep (#65): minutes from the end of one round to the start of the next. A round looks at every open ticket and does
   * the step it is owed, so a missed event doesn't leave a ticket forgotten. `0` turns it off. At most a day.
   */
  sweepMinutes: z.number().int().min(0).max(1440).default(5),
  /**
   * How many `pickup` and `review` runs go at once, across all projects (#174). Each project has one write slot beside them
   * whatever this says.
   */
  readSlots: z.number().int().min(1).max(8).default(2),
  /**
   * A command the launcher runs when a ticket starts waiting for a person (#115), with `/bin/sh -c`. It is told what
   * happened through four `KRISPY_*` variables. Absent means nothing is run. It may hold a secret, so it is never logged.
   */
  notify: z
    .string()
    .refine((command) => command.trim() !== "", "must not be empty")
    .refine((command) => !command.includes("\0"), "must not hold a NUL character")
    .optional(),
  /** Also run `notify` when a ticket merges (#115). No default, so a config without it parses as it always did. */
  notifyOnMerge: z.boolean().optional(),
}).refine((config) => config.notifyOnMerge !== true || config.notify !== undefined, {
  path: ["notifyOnMerge"],
  message: "needs notify: without a command there is nothing to run",
});

export type LauncherConfig = z.output<typeof launcherConfigSchema>;

export function launcherConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.KRISPY_LAUNCHER_CONFIG;
  return expandHome(override !== undefined && override !== "" ? override : "~/.config/krispy-pipeline/launcher.yaml");
}

/** Reads `launcher.yaml`. A missing file means the defaults; any other problem is an error listing the fields. */
export function loadLauncherConfig(path: string = launcherConfigPath()): LauncherConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return launcherConfigSchema.parse({});
    throw new Error(`Invalid launcher config: could not read ${path}`, { cause: err });
  }
  let raw: unknown;
  try {
    raw = parse(text) ?? {};
  } catch {
    throw new Error("Invalid launcher config: could not parse YAML");
  }
  const result = launcherConfigSchema.safeParse(raw);
  if (!result.success) {
    const lines = result.error.issues.map((issue) => `  - ${issue.path.length > 0 ? issue.path.join(".") : "(root)"}: ${issue.message}`);
    throw new Error(`Invalid launcher config:\n${lines.join("\n")}`);
  }
  return result.data;
}

/**
 * Checks the launcher config against the projects it will serve. Throws one error listing every problem.
 * - `runner: local` posts as the token's owner (ADR 0008 rule 3), so a project must use `byo-token`: an `app` project
 *   would never accept a verdict the local runner posted.
 * - One polling source watches one label, and every instance writes the same cursor file, so projects share a label.
 */
export function checkLauncherConfig(config: LauncherConfig, projects: readonly Project[]): void {
  const problems: string[] = [];
  if (projects.length === 0) problems.push("no projects: add a project YAML to the config directory");
  if (config.runner === "local") {
    for (const project of projects.filter((p) => p.auth !== "byo-token")) {
      problems.push(`project ${project.id}: runner local needs auth: byo-token, because it posts as the token's owner`);
    }
  }
  const labels = new Set(projects.map((p) => p.triggerLabel.toLowerCase()));
  if (labels.size > 1) problems.push("projects must share one triggerLabel (one polling source watches one label)");
  if (problems.length > 0) throw new Error(`Invalid launcher setup:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
}
