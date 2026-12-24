import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { activePath, createActiveStore, type ActiveStore } from "./active.js";
import type { RepoActivity } from "./activity.js";
import { awaitingApproval } from "./awaiting.js";
import { configDir, loadProjects, type Project } from "./config.js";
import type { EventSource } from "./events.js";
import { createGitHubClient } from "./github/client.js";
import { createImageHost } from "./github/image-host.js";
import { GhCliTokenProvider, scrubbedEnv, type TokenProvider } from "./github/token.js";
import { createLauncher, type Launcher } from "./launcher.js";
import { checkLauncherConfig, launcherConfigPath, loadLauncherConfig, type LauncherConfig } from "./launcher-config.js";
import { createLedger, ledgerPath, type Ledger } from "./ledger.js";
import { createLogger, type Logger } from "./log.js";
import type { Notifier } from "./notify.js";
import { KeyringExpoTokenProvider } from "./preview/expo-token.js";
import { LocalPreviewer } from "./preview/local.js";
import type { Previewer } from "./preview/previewer.js";
import type { Runner } from "./runner.js";
import { allowsChecksLog, allowsSyncMerge, CHECKS_LOG_RULE, LocalRunner, SYNC_MERGE_RULE, validateAllowedTools } from "./runners/local.js";
import { CommandNotifier } from "./runners/notify.js";
import { cursorPath } from "./sources/cursor.js";
import { createPollingSource } from "./sources/polling.js";
import type { Tracker } from "./tracker.js";
import { GitHubActivity } from "./trackers/github-activity.js";
import { GitHubTracker } from "./trackers/github.js";
import { readVersion, type Version } from "./version.js";

/**
 * The launcher's entry point and the only file that builds concrete sources, runners and trackers (ADR 0008). Everything
 * else imports interfaces. `main(deps)` takes its parts as arguments so tests can supply fakes; run as a program it uses
 * the real ones: `PollingSource`, `LocalRunner` and `GitHubTracker`, all on the token from `gh auth token` (the OS keyring).
 */

/** How long shutdown waits for the run in flight to be recorded before exiting anyway. */
export const SHUTDOWN_MS = 30_000;

export interface Parts {
  tracker: Tracker;
  runner: Runner;
  sources: EventSource[];
  /** Builds screenshots and phone updates for projects with a `preview` block (#96). */
  previewer?: Previewer;
  /** Runs the `notify` command (#115). Absent without one. */
  notifier?: Notifier;
}

export interface BuildContext {
  projects: readonly Project[];
  config: LauncherConfig;
  env: NodeJS.ProcessEnv;
  log: Logger;
  /** Hand this to each source as its error callback, so an abandoned event is logged loudly. */
  onSourceError: (repo: string, error: unknown) => void;
  /** The run ledger, so a source can tell which plans are still waiting for approval (#50). */
  ledger: Ledger;
}

export interface MainDeps {
  env?: NodeJS.ProcessEnv;
  log?: Logger;
  /** Builds the tracker, runner and sources. Tests replace it; the default builds the concrete ones. */
  build?: (context: BuildContext) => Parts;
  ledger?: Ledger;
  /** The steps taken on and not yet recorded (#64). Defaults to `active.json` in the state dir. */
  active?: ActiveStore;
  /** Registers a shutdown handler. Defaults to `process.once`. */
  onSignal?: (signal: "SIGTERM" | "SIGINT", handler: () => void) => void;
  /** Defaults to `process.exit`. */
  exit?: (code: number) => void;
  shutdownMs?: number;
  /** The build this is (#129). Defaults to the `version.json` beside the compiled files. */
  version?: Version;
}

export function buildConcrete(context: BuildContext): Parts {
  const { projects, config, env, log } = context;
  const tokens = new GhCliTokenProvider(undefined, env);
  const client = createGitHubClient({ tokens });
  const triggerLabel = projects[0]?.triggerLabel;
  const sources = config.sources.map((name): EventSource => {
    switch (name) {
      case "polling":
        return createPollingSource({
          client,
          repos: projects.map((project) => project.repo),
          ...(triggerLabel === undefined ? {} : { triggerLabel }),
          cursorFile: cursorPath(env),
          awaitingApproval: async (repo) => awaitingApproval(await context.ledger.load(), repo),
          onError: context.onSourceError,
        });
    }
  });
  let runner: Runner;
  switch (config.runner) {
    case "local":
      runner = new LocalRunner({ tokens, env, log: (message) => log.warn(`runner: ${message}`) });
      break;
  }
  // Only a launcher with a project that has a `preview` block needs one (#96). Its Expo token comes from the OS keyring.
  const previewer = projects.some((project) => project.preview !== undefined)
    ? new LocalPreviewer({
        tokens: (projectId) => new KeyringExpoTokenProvider(projectId, { env }),
        images: createImageHost(client),
        env,
        log: (message) => log.warn(`preview: ${message}`),
      })
    : undefined;
  const notifier = config.notify === undefined ? undefined : new CommandNotifier({ command: config.notify, env, log });
  return {
    tracker: new GitHubTracker(client),
    runner,
    sources,
    ...(previewer === undefined ? {} : { previewer }),
    ...(notifier === undefined ? {} : { notifier }),
  };
}

/**
 * The concrete parts `pnpm check-project` (#117) tries a project's settings against, so only this file names them: the
 * token the launcher reads, the environment its commands get and the local runner's checks on `allowedTools`.
 */
export function checkParts(env: NodeJS.ProcessEnv): {
  tokens: TokenProvider;
  scrubbedEnv: typeof scrubbedEnv;
  validateAllowedTools: (tools: readonly string[]) => void;
  allowsSyncMerge: (tools: readonly string[]) => boolean;
  syncMergeRule: string;
  allowsChecksLog: (tools: readonly string[]) => boolean;
  checksLogRule: string;
} {
  return {
    tokens: new GhCliTokenProvider(undefined, env),
    scrubbedEnv,
    validateAllowedTools,
    allowsSyncMerge,
    syncMergeRule: SYNC_MERGE_RULE,
    allowsChecksLog,
    checksLogRule: CHECKS_LOG_RULE,
  };
}

/** The concrete part `pnpm velocity` (#184) reads GitHub with, on the token the launcher reads. */
export function velocityParts(env: NodeJS.ProcessEnv): { activity: RepoActivity } {
  const client = createGitHubClient({ tokens: new GhCliTokenProvider(undefined, env) });
  return { activity: new GitHubActivity(client) };
}

/**
 * A project config that predates the conflict fix (#66) has no rule for merging the default branch, and it lives outside
 * this repo, so nothing can add the line for it. A conflicting PR of such a project would get a `sync` that fails to start.
 * Say so once per project at startup, naming the project and the line, so it is found before a conflict is. The launcher
 * still starts: every other step works.
 */
export function warnAboutSyncRule(projects: readonly Project[], config: LauncherConfig, log: Logger): void {
  if (config.runner !== "local") return;
  for (const project of projects) {
    if (allowsSyncMerge(project.allowedTools)) continue;
    log.warn(
      `project ${project.id} has no rule for merging the default branch, so a PR of it that conflicts can't be fixed by the launcher. ` +
        `Add "${SYNC_MERGE_RULE}" to allowedTools in its config and restart`,
      { project: project.id },
    );
  }
}

/**
 * The same for the fix of failing checks (#112): a project config without the rule for reading a workflow run's log would
 * get a `fix` that fails to start, on the first approved PR whose checks fail. Say so once per project at startup.
 */
export function warnAboutChecksRule(projects: readonly Project[], config: LauncherConfig, log: Logger): void {
  if (config.runner !== "local") return;
  for (const project of projects) {
    if (allowsChecksLog(project.allowedTools)) continue;
    log.warn(
      `project ${project.id} has no rule for reading a workflow run's log, so a PR of it that is approved with failing checks can't be fixed by the launcher. ` +
        `Add "${CHECKS_LOG_RULE}" to allowedTools in its config and restart`,
      { project: project.id },
    );
  }
}

/** Loads the config, builds the launcher, starts it and arranges a clean exit on SIGTERM or SIGINT. */
export async function main(deps: MainDeps = {}): Promise<Launcher> {
  const env = deps.env ?? process.env;
  const log = deps.log ?? createLogger();
  const exit = deps.exit ?? ((code: number): void => process.exit(code));
  const onSignal = deps.onSignal ?? ((signal, handler): void => void process.once(signal, handler));
  // Read now, not after the first poll: a rebuild in between must not change what this process says it is.
  const version = deps.version ?? readVersion();

  const projects = loadProjects(configDir(env));
  const config = loadLauncherConfig(launcherConfigPath(env));
  checkLauncherConfig(config, projects);
  warnAboutSyncRule(projects, config, log);
  warnAboutChecksRule(projects, config, log);

  // The sources need a callback into the launcher they feed, and the launcher needs the sources.
  const late: { launcher?: Launcher } = {};
  const ledger = deps.ledger ?? createLedger(ledgerPath(env));
  const { tracker, runner, sources, previewer, notifier } = (deps.build ?? buildConcrete)({
    projects,
    config,
    env,
    log,
    onSourceError: (repo, error) => late.launcher?.reportSourceError(repo, error),
    ledger,
  });
  const active = deps.active ?? createActiveStore(activePath(env));
  const launcher = createLauncher({
    sources,
    tracker,
    runner,
    ...(previewer === undefined ? {} : { previewer }),
    ...(notifier === undefined ? {} : { notifier }),
    ...(config.notifyOnMerge === undefined ? {} : { notifyOnMerge: config.notifyOnMerge }),
    ledger,
    active,
    projects,
    log,
    sweepMs: config.sweepMinutes * 60_000,
    readSlots: config.readSlots,
  });
  late.launcher = launcher;

  // Registered before `start()`: it waits for recovery and the first full poll, and runs can begin during it. A signal in
  // that window must still stop the run and write its ledger entry, not take Node's default action.
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`${signal} received: stopping`, { mark: "stop" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        log.warn("shutdown took too long; exiting without waiting for the run to be recorded");
        resolve();
      }, deps.shutdownMs ?? SHUTDOWN_MS);
    });
    try {
      await Promise.race([launcher.stop(), tooLong]);
    } catch (error) {
      log.error("error while stopping", { error });
    } finally {
      clearTimeout(timer);
    }
    exit(0);
  };
  onSignal("SIGTERM", () => void shutdown("SIGTERM"));
  onSignal("SIGINT", () => void shutdown("SIGINT"));

  await launcher.start();
  if (!shuttingDown) {
    log.info("launcher started", {
      mark: "start",
      commit: version.commit,
      ...(version.dirty ? { dirty: true } : {}),
      projects: projects.map((project) => project.id),
      sources: config.sources,
      runner: config.runner,
    });
  }
  return launcher;
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch((error: unknown) => {
    // Config errors list paths and schema messages only, never values; the logger redacts either way.
    createLogger().error("could not start", { error });
    process.exit(1);
  });
}
