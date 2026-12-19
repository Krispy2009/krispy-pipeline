import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { scrubbedEnv, type CommandRunner, type TokenProvider } from "../github/token.js";

/**
 * The Expo token for the preview's publish step (#96, ADR 0008 rule 3). It comes from the OS keyring and nowhere else: not
 * from config, environment, arguments or a file. The launcher's own step uses it; an agent's environment never has it
 * (`scrubbedEnv` drops `EXPO_*TOKEN`). The keyring entry is service `krispy-pipeline`, account `expo:<project id>`.
 */

export const EXPO_TOKEN_MESSAGE = "could not read the Expo token from the OS keyring";
export const KEYRING_SERVICE = "krispy-pipeline";

/** Thrown when no token could be read. The message is fixed text, so no command output or secret can ride in it. */
export class ExpoTokenUnavailableError extends Error {
  override name = "ExpoTokenUnavailableError";
  constructor() {
    super(EXPO_TOKEN_MESSAGE);
  }
}

const execFileAsync = promisify(execFile);

const defaultRunner: CommandRunner = async (command, args, env) => {
  // No shell. The token only ever travels on stdout.
  const { stdout } = await execFileAsync(command, [...args], { timeout: 10_000, encoding: "utf8", env });
  return { stdout };
};

/** The keyring entry's account name for a project. The project id is the launcher's own config, never GitHub text. */
export function expoAccount(projectId: string): string {
  return `expo:${projectId}`;
}

/** Reads the token with `secret-tool` (Linux) or `security` (macOS). Asked on every call, so a changed token is picked up. */
export class KeyringExpoTokenProvider implements TokenProvider {
  readonly #account: string;
  readonly #run: CommandRunner;
  readonly #env: NodeJS.ProcessEnv;
  readonly #platform: NodeJS.Platform;

  constructor(projectId: string, options: { run?: CommandRunner; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}) {
    this.#account = expoAccount(projectId);
    this.#run = options.run ?? defaultRunner;
    this.#env = options.env ?? process.env;
    this.#platform = options.platform ?? process.platform;
  }

  async getToken(): Promise<string> {
    let stdout: string;
    try {
      if (this.#platform === "darwin") {
        ({ stdout } = await this.#run("security", ["find-generic-password", "-s", KEYRING_SERVICE, "-a", this.#account, "-w"], scrubbedEnv(this.#env)));
      } else if (this.#platform === "linux") {
        ({ stdout } = await this.#run("secret-tool", ["lookup", "service", KEYRING_SERVICE, "account", this.#account], scrubbedEnv(this.#env)));
      } else {
        throw new Error("no keyring tool for this platform");
      }
    } catch {
      // The child error can carry stdout and stderr, so it is dropped rather than wrapped.
      throw new ExpoTokenUnavailableError();
    }
    const token = stdout.trim();
    if (token === "" || /\s/.test(token)) throw new ExpoTokenUnavailableError();
    return token;
  }
}
