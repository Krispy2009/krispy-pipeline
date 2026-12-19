import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunnerCommand } from "../runner.js";
import type { PreviewConfig } from "./schema.js";

/**
 * What a `pickup` or `build` run is told about a project's preview (#96): a small file, `.krispy/preview.json` in its
 * worktree, that says the project has one, which screens are screenshotted, which native areas need a phone, and whether a
 * phone update is on. Names only, all validated by the private config; no path, no token, no command. `.krispy/` is kept out
 * of git in every clone, so it is never committed. A project without `preview` gets no file, and `/build` then writes
 * nothing about it.
 */

/** The steps that plan or write the PR and so report which case applies. A `review`, `fix` or `sync` doesn't need it. */
export const GETS_PREVIEW_HINT: Readonly<Record<RunnerCommand, boolean>> = {
  pickup: true,
  build: true,
  review: false,
  fix: false,
  sync: false,
};

export const PREVIEW_HINT_FILE = ".krispy/preview.json";

export function previewHint(preview: PreviewConfig): { screens: string[]; nativeAreas: string[]; phoneUpdate: boolean } {
  return {
    screens: preview.web.screens.map((screen) => screen.name),
    nativeAreas: preview.nativeAreas.map((area) => area.name),
    phoneUpdate: preview.phone !== undefined,
  };
}

/** Writes the hint into `worktree`, for a command that gets one. Returns whether it wrote. */
export async function writePreviewHint(worktree: string, command: RunnerCommand, preview: PreviewConfig | undefined): Promise<boolean> {
  if (preview === undefined || !GETS_PREVIEW_HINT[command]) return false;
  await mkdir(join(worktree, ".krispy"), { recursive: true });
  await writeFile(join(worktree, PREVIEW_HINT_FILE), `${JSON.stringify(previewHint(preview), null, 2)}\n`);
  return true;
}
