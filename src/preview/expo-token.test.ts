import { describe, expect, it } from "vitest";
import type { CommandRunner } from "../github/token.js";
import { ExpoTokenUnavailableError, expoAccount, KeyringExpoTokenProvider } from "./expo-token.js";

const TOKEN = "expo-secret-token-1234567890";

describe("KeyringExpoTokenProvider", () => {
  it("asks secret-tool on Linux, by project, with no shell and a scrubbed environment", async () => {
    const calls: { command: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
    const run: CommandRunner = async (command, args, env) => {
      calls.push({ command, args, env });
      return { stdout: `${TOKEN}\n` };
    };
    const provider = new KeyringExpoTokenProvider("widgets", { run, platform: "linux", env: { GH_TOKEN: "x", EXPO_TOKEN: "y", LANG: "C" } });
    expect(await provider.getToken()).toBe(TOKEN);
    expect(calls).toEqual([
      { command: "secret-tool", args: ["lookup", "service", "krispy-pipeline", "account", expoAccount("widgets")], env: { LANG: "C" } },
    ]);
    // The token never rides in arguments.
    expect(JSON.stringify(calls[0]?.args)).not.toContain(TOKEN);
  });

  it("asks security on macOS", async () => {
    let seen: string[] = [];
    const run: CommandRunner = async (command, args) => {
      seen = [command, ...args];
      return { stdout: TOKEN };
    };
    await new KeyringExpoTokenProvider("widgets", { run, platform: "darwin", env: {} }).getToken();
    expect(seen).toEqual(["security", "find-generic-password", "-s", "krispy-pipeline", "-a", "expo:widgets", "-w"]);
  });

  it("never falls back to the environment: no keyring tool means no token", async () => {
    const run: CommandRunner = async () => {
      throw new Error("not called");
    };
    const provider = new KeyringExpoTokenProvider("widgets", { run, platform: "win32", env: { EXPO_TOKEN: TOKEN } });
    await expect(provider.getToken()).rejects.toBeInstanceOf(ExpoTokenUnavailableError);
  });

  it.each([["empty", ""], ["two words", "a b"]])("rejects a %s answer", async (_name, stdout) => {
    const provider = new KeyringExpoTokenProvider("widgets", { run: async () => ({ stdout }), platform: "linux", env: {} });
    await expect(provider.getToken()).rejects.toBeInstanceOf(ExpoTokenUnavailableError);
  });

  it("drops a failing command's output, so the error holds no secret and no cause", async () => {
    const run: CommandRunner = async () => {
      throw Object.assign(new Error(`failed with ${TOKEN}`), { stdout: TOKEN, stderr: TOKEN });
    };
    const err = await new KeyringExpoTokenProvider("widgets", { run, platform: "linux", env: {} }).getToken().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExpoTokenUnavailableError);
    const e = err as Error;
    expect(`${e.message} ${e.stack ?? ""} ${String(e.cause)}`).not.toContain(TOKEN);
    expect(e.cause).toBeUndefined();
  });
});
