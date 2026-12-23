import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { redact, stripControl } from "../github/errors.js";
import type { ImageFile, ImageHost } from "../github/image-host.js";
import { scrubbedEnv, type TokenProvider } from "../github/token.js";
import { changedFiles, createPreviewWorktree, removePreviewWorktree, StoppedWhileWaitingError } from "../runners/worktree.js";
import { runSetup } from "../runners/setup.js";
import { touchedAreas } from "./areas.js";
import { previewComment, type PhoneReport, type PhoneResult, type ScreenshotsResult } from "./comment.js";
import { createEasClient, updateLink, type EasClient } from "./eas.js";
import { createExec, type Exec, type ExecResult } from "./exec.js";
import { compareFingerprints, parseFingerprint } from "./fingerprint.js";
import type { PlanScreens } from "./plan-screens.js";
import type { PreviewRequest, PreviewResult, Previewer } from "./previewer.js";
import type { PreviewConfig } from "./schema.js";
import { takeScreenshots } from "./screenshots.js";
import { stagedConfig } from "./stage-config.js";

/**
 * `LocalPreviewer` (#96): builds a PR's preview on this machine, in a detached worktree at exactly the PR's head.
 *
 * Secrets (ADR 0008 rule 3): the Expo token comes from the OS keyring (`TokenProvider`) and goes only into the environment of
 * the one `eas update` process, which runs in a staging folder (outside the scratch folder, with no `node_modules` in any parent) that holds the exported bundle, a static copy of the resolved
 * config (rebuilt from an allowlist, with no plugins) and a `package.json` with no scripts, never in the PR's checkout. Every other process the preview runs (the project's
 * `setup`, the web export, the fingerprint, the bundle, the browser) gets the launcher's environment through `scrubbedEnv`,
 * which holds no GitHub or Expo token. The token is never in an argument, a log line or the comment.
 *
 * This is not a sandbox: the project's own commands and the PR's code run as the launcher's user, as `setup` does.
 */

const GRACE_MS = 5000;
const JSON_START = /[[{]/;

export interface LocalPreviewerOptions {
  /** Reads the Expo token for a project, from the keyring. */
  tokens: (projectId: string) => TokenProvider;
  images: ImageHost;
  /** Builds the EAS client. Defaults to the real one, which runs the project's `eas` binary. */
  eas?: (bin: string, exec: Exec, env: NodeJS.ProcessEnv) => EasClient;
  /** Builds the function that runs programs, given what to remove from their output. Tests give a fake. */
  makeExec?: (redactText: (text: string) => string, log: (message: string) => void) => Exec;
  env?: NodeJS.ProcessEnv;
  /** Where the staging folder for the publish is made. Defaults to the temp directory, never inside the preview's scratch folder. */
  stageRoot?: string;
  now?: () => number;
  /** A line about why a part failed, with secrets removed. Never the comment. */
  log?: (message: string) => void;
}

type Run = (bin: string, args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv) => Promise<ExecResult>;

type PhoneConfig = NonNullable<PreviewConfig["phone"]>;
type PhoneEntry = PhoneConfig["platforms"][number];
type PhoneShared = Omit<PhoneConfig, "platforms">;

/** What both parts of a preview share. */
interface Common {
  pr: number;
  headSha: string;
  worktree: string;
  scratch: string;
  /** The launcher's environment without any GitHub or Expo token. */
  clean: NodeJS.ProcessEnv;
  deadline: number;
  now: () => number;
  signal: AbortSignal;
  run: Run;
  exec: Exec;
  logLine: (message: string) => void;
}

/** True when `dir` or any folder above it has a `node_modules` entry. */
async function hasNodeModulesAbove(dir: string): Promise<boolean> {
  let current = resolve(dir);
  for (;;) {
    if (await lstat(join(current, "node_modules")).then(() => true, () => false)) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/** Copies the regular files under `from` into `to`, keeping the layout. Symlinks and anything else are left out. */
async function copyRegularFiles(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (entry.isDirectory()) await copyRegularFiles(join(from, entry.name), join(to, entry.name));
    else if (entry.isFile()) await copyFile(join(from, entry.name), join(to, entry.name));
  }
}

export class LocalPreviewer implements Previewer {
  readonly #options: LocalPreviewerOptions;

  constructor(options: LocalPreviewerOptions) {
    this.#options = options;
  }

  async preview(request: PreviewRequest, signal: AbortSignal): Promise<PreviewResult> {
    const { project, pr, headSha, repo } = request;
    const config = project.preview;
    if (config === undefined) return { outcome: "failed" };
    const now = this.#options.now ?? Date.now;
    const baseEnv = this.#options.env ?? process.env;
    const clean = scrubbedEnv(baseEnv);
    const deadline = now() + config.minutes * 60_000;
    const secrets: string[] = [];
    const redactText = (text: string): string => redact(text, secrets);
    const logLine = (message: string): void => {
      try {
        this.#options.log?.(stripControl(redactText(message)));
      } catch {
        // A faulty logger must not change how a preview ends.
      }
    };
    const exec = (this.#options.makeExec ?? createExec)(redactText, logLine);
    const runBy =
      (until: number): Run =>
      (bin, args, cwd, env = clean) =>
        exec(bin, args, { cwd, env, timeoutMs: Math.max(1, until - now()), signal });
    const aborted = (): boolean => signal.aborted;

    if (aborted()) return { outcome: "cancelled" };
    const scratch = await mkdtemp(join(tmpdir(), "krispy-preview-"));
    let worktree: string | undefined;
    try {
      try {
        worktree = await createPreviewWorktree(project.workdir, pr, headSha, baseEnv, signal);
      } catch (error) {
        if (error instanceof StoppedWhileWaitingError) return { outcome: "cancelled" };
        logLine(`preview #${pr}: could not prepare a worktree: ${error instanceof Error ? error.message : "unexpected error"}`);
        return { outcome: "failed" };
      }

      if (project.setup.length > 0) {
        const setup = await runSetup({
          commands: project.setup,
          cwd: worktree,
          baseEnv,
          deadline,
          now,
          graceMs: GRACE_MS,
          signal,
          redactText,
          log: logLine,
        });
        if (setup.kind === "stopped" && setup.reason === "cancelled") return { outcome: "cancelled" };
        if (setup.kind !== "ok") {
          logLine(`preview #${pr}: setup command ${setup.position} of ${setup.total} didn't finish, so nothing was built`);
          return { outcome: "failed" };
        }
      }

      let areas: string[];
      try {
        areas = touchedAreas(config.nativeAreas, await changedFiles(project.workdir, headSha, baseEnv));
      } catch (error) {
        logLine(`preview #${pr}: could not list the changed files: ${error instanceof Error ? error.message : "unexpected error"}`);
        return { outcome: "failed" };
      }

      const common: Common = { pr, headSha, worktree, scratch, clean, deadline, now, signal, run: runBy(deadline), exec, logLine };
      const screenshots = await this.#screenshots({ ...common, config, repo, extra: request.planScreens });
      if (aborted()) return { outcome: "cancelled" };

      // One phone type at a time, never in parallel: a staging folder next to the token must not exist while PR code bundles.
      const phones: PhoneReport[] = [];
      if (config.phone !== undefined) {
        const { platforms, ...shared } = config.phone;
        const several = platforms.length > 1;
        for (const [index, entry] of platforms.entries()) {
          // With two, the first gets half of the time left, so a stuck one can't starve the second.
          const until = several && index === 0 ? now() + Math.floor((deadline - now()) / 2) : deadline;
          let result: PhoneResult;
          try {
            result = await this.#phone({
              ...common,
              deadline: until,
              run: runBy(until),
              phone: { ...shared, ...entry },
              several,
              projectId: project.id,
              redactSecret: (token) => void secrets.push(token),
            });
          } catch (error) {
            logLine(`preview #${pr} (${entry.platform}): the phone update failed: ${error instanceof Error ? error.message : "unexpected error"}`);
            result = { kind: "not-published", why: "failed" };
          }
          if (aborted()) return { outcome: "cancelled" };
          phones.push({ platform: entry.platform, result });
        }
      }

      const { malformed = false, overLimit = false } = request.planScreens ?? {};
      const comment = previewComment({ sha: headSha, screenshots, phones, areas, plan: { malformed, overLimit } });
      return { outcome: "done", comment, phoneCheck: areas.length > 0 };
    } finally {
      if (worktree !== undefined) await removePreviewWorktree(project.workdir, pr, baseEnv).catch(() => undefined);
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async #screenshots(c: Common & { config: PreviewConfig; repo: string; extra: PlanScreens | undefined }): Promise<ScreenshotsResult> {
    const { web } = c.config;
    const exported = await c.run("/bin/sh", ["-c", web.command], c.worktree);
    if (exported.stopped === "timeout") return { kind: "missing", why: "time" };
    if (exported.code !== 0 || exported.stopped !== undefined) {
      c.logLine(`preview #${c.pr}: the web export failed${exported.code === null ? "" : ` (exit ${exported.code})`}`);
      return { kind: "missing", why: "export" };
    }
    const root = resolve(c.worktree, web.outputDir);
    if (!root.startsWith(resolve(c.worktree) + sep)) return { kind: "missing", why: "export" };
    const out = join(c.scratch, "shots");
    await mkdir(out, { recursive: true });
    let taken;
    try {
      taken = await takeScreenshots({
        exec: c.exec,
        chromium: web.chromium,
        root,
        outDir: out,
        profileDir: join(c.scratch, "chromium-profile"),
        screens: web.screens,
        extraScreens: c.extra?.screens ?? [],
        viewport: web.viewport,
        env: c.clean,
        signal: c.signal,
        deadline: c.deadline,
        now: c.now,
      });
    } catch (error) {
      c.logLine(`preview #${c.pr}: the screenshots couldn't be taken: ${error instanceof Error ? error.message : "unexpected error"}`);
      return { kind: "missing", why: "browser" };
    }
    if (taken.kind === "failed") {
      c.logLine(`preview #${c.pr}: the screenshots failed (${taken.why})`);
      return { kind: "missing", why: taken.why };
    }
    try {
      const files: ImageFile[] = [];
      for (const [index, shot] of taken.shots.entries()) {
        files.push({ path: `pr-${c.pr}/${c.headSha}/${index + 1}.png`, png: await readFile(shot.file) });
      }
      const links = await this.#options.images.upload(c.repo, files);
      if (taken.extraFailed) c.logLine(`preview #${c.pr}: a screen the plan named couldn't be taken`);
      const shots = taken.shots.map((shot, index) => ({ name: shot.name, url: links[index] ?? "", ...(shot.fromPlan === true ? { fromPlan: true as const } : {}) }));
      return { kind: "shown", shots, extraFailed: taken.extraFailed };
    } catch (error) {
      c.logLine(`preview #${c.pr}: the screenshots couldn't be saved for the PR: ${error instanceof Error ? error.message : "unexpected error"}`);
      return { kind: "missing", why: "upload" };
    }
  }

  /** The phone part for one platform. `several` says the project has two. */
  async #phone(
    c: Common & { phone: PhoneShared & PhoneEntry; several: boolean; projectId: string; redactSecret: (token: string) => void },
  ): Promise<PhoneResult> {
    const { phone } = c;
    const fail = (why: Extract<PhoneResult, { kind: "not-published" }>["why"], line: string): PhoneResult => {
      c.logLine(`preview #${c.pr} (${phone.platform}): ${line}`);
      return { kind: "not-published", why };
    };
    // 1. The fingerprint saved for the dev build on the phone. Without a readable one nothing is compared, so nothing is published.
    const installed = parseFingerprint(await readFile(phone.installedFingerprint, "utf8").catch(() => ""));
    if (installed === undefined) return fail("no-fingerprint", "the saved fingerprint couldn't be read");
    // 2. The PR's own.
    const generated = await c.run("npx", ["@expo/fingerprint", "fingerprint:generate", "--platform", phone.platform], c.worktree);
    if (generated.stopped === "timeout") return fail("time", "ran out of time while taking the fingerprint");
    const current = generated.code === 0 ? parseFingerprint(generated.stdout.slice(Math.max(0, generated.stdout.search(JSON_START)))) : undefined;
    if (current === undefined) return fail("no-fingerprint", "the PR's fingerprint couldn't be taken");

    const compared = compareFingerprints(installed, current);
    if (compared.kind === "differs") return { kind: "new-build", causes: compared.causes };

    // 3. Same native parts: bundle with no token, then publish from a staging folder that holds no project code.
    let token: string;
    try {
      token = await this.#options.tokens(c.projectId).getToken();
    } catch {
      return fail("no-token", "the Expo token couldn't be read from the keyring");
    }
    c.redactSecret(token);
    // The PR's bundler runs here and can write anywhere it is given, so it gets a folder `eas` never runs in.
    // A new name each time, so the other platform's bundler couldn't have filled this folder beforehand.
    const exportDir = await mkdtemp(join(c.scratch, `export-${phone.platform}-`));
    const bundled = await c.run("npx", ["expo", "export", "--platform", phone.platform, "--output-dir", exportDir], c.worktree);
    if (bundled.stopped === "timeout") return fail("time", "ran out of time while bundling");
    if (bundled.code !== 0) return fail("failed", "the bundle for the phone couldn't be made");
    const config = await c.run("npx", ["expo", "config", "--json", "--type", "public"], c.worktree);
    const text = config.stdout.slice(Math.max(0, config.stdout.search(JSON_START)));
    let resolved: unknown;
    try {
      resolved = config.code === 0 ? JSON.parse(text) : undefined;
    } catch {
      resolved = undefined;
    }
    if (typeof resolved !== "object" || resolved === null || Array.isArray(resolved)) return fail("failed", "the app's config couldn't be resolved");
    let easJson: unknown;
    try {
      easJson = JSON.parse(await readFile(join(c.worktree, "eas.json"), "utf8"));
    } catch {
      easJson = undefined;
    }
    // Both files are PR content and `eas` runs next to the token: rebuild each from an allowlist (no plugins, mods or hooks).
    const staged = stagedConfig(resolved as Record<string, unknown>, easJson, c.several ? phone.platform : undefined);
    if (staged.kind === "runtime-policy") return fail("runtime-policy", "the runtime version is a policy, which can't be worked out outside the project");
    // Bundling has ended. The staging folder is made now, outside the scratch folder the PR's bundler could write to: Node
    // and `eas` look for packages (`expo/fingerprint`, the `expo-updates` tool) in every parent folder, so a `node_modules`
    // planted in the scratch folder would be found from a child of it. The name is one the PR's code couldn't know, and only
    // regular files of the export go into it.
    const stage = await mkdtemp(join(this.#options.stageRoot ?? tmpdir(), "krispy-stage-"));
    try {
      // PR code can write to the temp directory too, so a `node_modules` in any parent of the staging folder stops the publish.
      if (await hasNodeModulesAbove(stage)) return fail("failed", "a node_modules folder sits above the staging folder, so nothing was published");
      try {
        await copyRegularFiles(exportDir, join(stage, "dist"));
      } catch {
        return fail("failed", "the bundle for the phone couldn't be read");
      }
      await writeFile(join(stage, "app.json"), JSON.stringify({ expo: staged.app }));
      await writeFile(join(stage, "eas.json"), JSON.stringify(staged.eas));
      // `eas update` only checks that `expo-updates` is listed here (nothing is installed), so the entry is fixed text, never the PR's.
      await writeFile(
        join(stage, "package.json"),
        JSON.stringify({ name: "krispy-preview-stage", version: "0.0.0", private: true, dependencies: { "expo-updates": "*" } }),
      );

      const eas = (this.#options.eas ?? createEasClient)(phone.easBin, c.exec, c.clean);
      const branch = `pr-${c.pr}`;
      try {
        const published = await eas.publishUpdate({
          branch,
          platform: phone.platform,
          cwd: stage,
          message: `PR ${c.pr} at ${c.headSha.slice(0, 7)}`,
          token,
          signal: c.signal,
          timeoutMs: Math.max(1, c.deadline - c.now()),
        });
        return { kind: "published", branch, link: updateLink(phone.account, phone.project, published.groupId) };
      } catch (error) {
        return fail("failed", `publishing failed: ${error instanceof Error ? error.message : "unexpected error"}`);
      }
    } finally {
      await rm(stage, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
