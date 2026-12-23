import { describe, expect, it } from "vitest";
import { stagedConfig } from "./stage-config.js";

const resolved = {
  name: "Widgets",
  slug: "widgets",
  version: "1.0.0",
  runtimeVersion: "1.0.0",
  plugins: ["expo-router", "./plugins/x", "/abs/dist/evil.js"],
  mods: { ios: {} },
  hooks: { postPublish: [{ file: "./x.js" }] },
  extra: { eas: { projectId: "p" } },
  updates: { url: "https://u.expo.dev/p" },
  ios: { bundleIdentifier: "com.acme.widgets", infoPlist: { A: 1 }, runtimeVersion: "1.0.0" },
};

describe("stagedConfig", () => {
  it("keeps what an update needs and drops plugins, mods and hooks", () => {
    const staged = stagedConfig(resolved, undefined);
    expect(staged.kind).toBe("ok");
    if (staged.kind !== "ok") return;
    expect(staged.app).toEqual({
      name: "Widgets",
      slug: "widgets",
      version: "1.0.0",
      runtimeVersion: "1.0.0",
      extra: { eas: { projectId: "p" } },
      updates: { url: "https://u.expo.dev/p" },
      ios: { bundleIdentifier: "com.acme.widgets", runtimeVersion: "1.0.0" },
    });
    for (const key of ["plugins", "mods", "hooks"]) expect(staged.app).not.toHaveProperty(key);
  });

  it("keeps only the app version source from eas.json", () => {
    const staged = stagedConfig(resolved, { cli: { appVersionSource: "remote", requireCommit: true }, build: { x: { env: { A: "1" } } } });
    expect(staged).toMatchObject({ kind: "ok", eas: { cli: { appVersionSource: "remote" } } });
    expect(JSON.stringify(staged)).not.toContain("build");
  });

  it.each([
    ["top level", { ...resolved, runtimeVersion: { policy: "fingerprint" } }],
    ["a platform", { ...resolved, ios: { runtimeVersion: { policy: "appVersion" } } }],
  ])("publishes nothing when the runtime version is a policy at the %s", (_where, config) => {
    expect(stagedConfig(config, undefined)).toEqual({ kind: "runtime-policy" });
  });

  const two = { ...resolved, android: { package: "com.acme.widgets", runtimeVersion: { policy: "appVersion" } } };

  it("ignores the other platform's policy and leaves its block out when given a platform (#99)", () => {
    const staged = stagedConfig(two, undefined, "ios");
    expect(staged.kind).toBe("ok");
    if (staged.kind !== "ok") return;
    expect(staged.app).toHaveProperty("ios");
    expect(staged.app).not.toHaveProperty("android");
    expect(stagedConfig(two, undefined, "android")).toEqual({ kind: "runtime-policy" });
    expect(stagedConfig(two, undefined)).toEqual({ kind: "runtime-policy" });
  });

  it("still refuses a top-level policy when given a platform (#99)", () => {
    expect(stagedConfig({ ...resolved, runtimeVersion: { policy: "fingerprint" } }, undefined, "ios")).toEqual({ kind: "runtime-policy" });
  });
});
