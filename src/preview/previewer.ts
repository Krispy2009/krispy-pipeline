import type { Project } from "../config.js";
import type { PlanScreens } from "./plan-screens.js";

/**
 * The preview plug point (#96). The launcher asks a `Previewer` for the comment a PR is owed and posts it itself. Like
 * `Runner` it is an interface the core imports; `main.ts` builds the concrete one. A previewer never posts, never merges and
 * never starts an EAS build, and it throws nothing the launcher has to understand: a part that fails is a line in the
 * comment, and one that can't be done at all is `failed`.
 */

export interface PreviewRequest {
  project: Project;
  /** Lowercased `owner/name`. */
  repo: string;
  issue: number;
  pr: number;
  /** The head the preview is for. Everything is built from exactly this commit. */
  headSha: string;
  /** What the approved plan adds (#98), already validated. Absent when it names nothing, or there is no approved plan. */
  planScreens?: PlanScreens;
}

export type PreviewResult =
  /** The comment to post, in fixed words (see `comment.ts`), and whether it asks for a phone check (#100). */
  | { outcome: "done"; comment: string; phoneCheck: boolean }
  /**
   * Nothing usable was made: no comment. The merge doesn't wait on it, unless the project holds for a phone check (#100),
   * where nobody knows whether one is needed.
   */
  | { outcome: "failed" }
  /** The launcher is stopping. Nothing is recorded, so the sweep asks again after a restart. */
  | { outcome: "cancelled" };

export interface Previewer {
  preview(request: PreviewRequest, signal: AbortSignal): Promise<PreviewResult>;
}
