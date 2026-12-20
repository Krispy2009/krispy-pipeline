import { describe, expect, it } from "vitest";
import { createEasClient, parsePublished, PublishError, updateLink, type PublishInput } from "./eas.js";
import type { Exec, ExecResult } from "./exec.js";

const GROUP = "123e4567-e89b-12d3-a456-426614174000";
const TOKEN = "expo-secret-token-1234567890";

function input(overrides: Partial<PublishInput> = {}): PublishInput {
  return { branch: "pr-7", platform: "ios", cwd: "/tmp/stage", message: "PR 7 at abc1234", token: TOKEN, signal: new AbortController().signal, timeoutMs: 1000, ...overrides };
}

function clientWith(result: Partial<ExecResult>) {
  const calls: { bin: string; args: readonly string[]; env: NodeJS.ProcessEnv; cwd: string }[] = [];
  const exec: Exec = async (bin, args, options) => {
    calls.push({ bin, args, env: options.env, cwd: options.cwd });
    return { code: 0, stdout: "", stderr: "", ...result };
  };
  return { calls, client: createEasClient("/usr/local/bin/eas", exec, { PATH: "/usr/bin", GH_TOKEN: "gh-never" }) };
}

describe("parsePublished", () => {
  it("reads the group from an array, with progress lines before it", () => {
    expect(parsePublished(`Publishing...\n${JSON.stringify([{ group: GROUP, platform: "ios" }, { group: GROUP, platform: "android" }])}`)).toEqual({ groupId: GROUP });
  });
  it("reads the group from an object", () => {
    expect(parsePublished(JSON.stringify({ group: GROUP }))).toEqual({ groupId: GROUP });
  });
  it.each([["nothing", ""], ["not json", "[oops"], ["no group", "[{}]"], ["a group that isn't a UUID", '[{"group":"../../x"}]'], ["an empty array", "[]"]])("rejects %s", (_n, text) => {
    expect(parsePublished(text)).toBeUndefined();
  });
});

describe("updateLink", () => {
  it("is built from the config's account and project and the checked group", () => {
    expect(updateLink("acme", "widgets", GROUP)).toBe(`https://expo.dev/accounts/acme/projects/widgets/updates/${GROUP}`);
  });
});

describe("createEasClient", () => {
  it("publishes once to the PR's branch, with the token only in that process's environment", async () => {
    const { calls, client } = clientWith({ stdout: JSON.stringify([{ group: GROUP }]) });
    expect(await client.publishUpdate(input())).toEqual({ groupId: GROUP });
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.bin).toBe("/usr/local/bin/eas");
    expect(call?.args.slice(0, 3)).toEqual(["update", "--branch", "pr-7"]);
    expect(call?.args).toContain("--non-interactive");
    // It publishes the exported bundle and doesn't bundle again, and it needs no git repo in the staging folder.
    expect(call?.args).toContain("--skip-bundler");
    expect(call?.args.slice(call.args.indexOf("--input-dir"), call.args.indexOf("--input-dir") + 2)).toEqual(["--input-dir", "dist"]);
    expect(call?.env.EAS_NO_VCS).toBe("1");
    expect(call?.cwd).toBe("/tmp/stage");
    expect(call?.env.EXPO_TOKEN).toBe(TOKEN);
    expect(JSON.stringify(call?.args)).not.toContain(TOKEN);
  });

  it("can't start a build: the client has the one method", () => {
    expect(Object.keys(createEasClient("/eas", async () => ({ code: 0, stdout: "", stderr: "" }), {}))).toEqual(["publishUpdate"]);
  });

  const failures: [string, Partial<ExecResult>][] = [
    ["a failing exit", { code: 1 }],
    ["a timeout", { code: null, stopped: "timeout" }],
    ["output with no group", { stdout: `done ${TOKEN}` }],
  ];
  it.each(failures)("fails with fixed words on %s, never with what eas printed", async (_name, result) => {
    const { client } = clientWith({ stdout: `leaked ${TOKEN}`, stderr: `leaked ${TOKEN}`, ...result });
    const err = await client.publishUpdate(input()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PublishError);
    expect(`${(err as Error).message} ${(err as Error).stack ?? ""}`).not.toContain(TOKEN);
  });
});
