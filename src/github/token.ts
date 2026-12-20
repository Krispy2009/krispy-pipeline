import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { FailureCode } from "../state.js";

/** Supplies the token for each GitHub request. Injected so tests never need a real one. */
export interface TokenProvider {
  getToken(): Promise<string>;
}

export const GH_TOKEN_MESSAGE = "could not get a GitHub token from `gh auth token`; run `gh auth login`";
/** What the client reports when a custom provider fails: fixed, so a provider's own error text never reaches a caller. */
export const PROVIDER_TOKEN_MESSAGE = "could not get a GitHub token from the token provider";

/**
 * Thrown when no token could be obtained. The message comes from code, never from a caught error, so it can't echo
 * command output or a provider's own error text. No `cause` is ever attached.
 */
export class TokenUnavailableError extends Error {
  override name = "TokenUnavailableError";
  /** Read by the launcher through `failureCodeOf`, so it can say why a step couldn't start without this class (#74). */
  readonly failureCode: FailureCode = "no-token";

  constructor(message: string = GH_TOKEN_MESSAGE) {
    super(message);
  }
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => Promise<{ stdout: string }>;

/**
 * Variables that would make `gh auth token` answer from somewhere other than its keyring entry for github.com:
 * a token in the environment, another host, or another config directory. `XDG_CONFIG_HOME` is on the list because
 * gh uses `$XDG_CONFIG_HOME/gh` when `GH_CONFIG_DIR` is unset. (`AppData` is left alone: removing it breaks gh on
 * Windows, and it is a per-user OS location rather than a free-form override.)
 */
const OVERRIDE_VARS = new Set([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GH_HOST",
  "GH_CONFIG_DIR",
  "XDG_CONFIG_HOME",
]);

/** A copy of `env` without anything that lets `gh` take its token from the environment (CLAUDE.md, ADR 0002). */
export function scrubbedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    // `EXPO_TOKEN` (#96) is the preview step's own secret: no agent or `setup` command gets one the launcher happens to hold.
    if (OVERRIDE_VARS.has(upper) || /^(GH|GITHUB|EXPO)_.*TOKEN$/.test(upper)) continue;
    out[key] = value;
  }
  return out;
}

const execFileAsync = promisify(execFile);

const defaultRunner: CommandRunner = async (command, args, env) => {
  // No shell, and the token only ever travels on stdout.
  const { stdout } = await execFileAsync(command, [...args], { timeout: 10_000, encoding: "utf8", env });
  return { stdout };
};

/**
 * Reads the token the signed-in `gh` CLI keeps in the OS keyring. Asked on every call, so a `gh auth refresh` is
 * picked up without a restart.
 *
 * Assumption: gh was logged in normally, so it stores the token in the keyring. After `gh auth login
 * --insecure-storage`, gh keeps it in plain text in its `hosts.yml` instead, and this provider cannot tell the
 * difference. That setup is not supported (ADR 0002); log in again without the flag.
 */
export class GhCliTokenProvider implements TokenProvider {
  readonly #run: CommandRunner;
  readonly #env: NodeJS.ProcessEnv;

  constructor(run: CommandRunner = defaultRunner, env: NodeJS.ProcessEnv = process.env) {
    this.#run = run;
    this.#env = env;
  }

  async getToken(): Promise<string> {
    let stdout: string;
    try {
      ({ stdout } = await this.#run("gh", ["auth", "token"], scrubbedEnv(this.#env)));
    } catch {
      // The child error can include stdout and stderr, so it is dropped rather than wrapped.
      throw new TokenUnavailableError();
    }
    const token = stdout.trim();
    if (token === "" || /\s/.test(token)) throw new TokenUnavailableError();
    return token;
  }
}
