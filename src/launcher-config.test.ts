import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectSchema, type Project } from "./config.js";
import { checkLauncherConfig, launcherConfigPath, loadLauncherConfig, type LauncherConfig } from "./launcher-config.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "krispy-launcher-config-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function load(yaml: string): Promise<ReturnType<typeof loadLauncherConfig>> {
  const file = join(dir, "launcher.yaml");
  await writeFile(file, yaml);
  return loadLauncherConfig(file);
}

const project = (over: object = {}): Project =>
  projectSchema.parse({
    id: "widgets",
    repo: "acme/widgets",
    auth: "byo-token",
    commandUserIds: [1001],
    workdir: "/tmp/widgets",
    ...over,
  });

describe("loadLauncherConfig", () => {
  it("defaults to polling and the local runner when there is no file", () => {
    expect(loadLauncherConfig(join(dir, "missing.yaml"))).toEqual({ sources: ["polling"], runner: "local", sweepMinutes: 5 });
  });

  it("defaults an empty file too", async () => {
    expect(await load("")).toEqual({ sources: ["polling"], runner: "local", sweepMinutes: 5 });
  });

  it("reads the lists", async () => {
    expect(await load("sources: [polling]\nrunner: local\n")).toEqual({ sources: ["polling"], runner: "local", sweepMinutes: 5 });
  });

  it("reads sweepMinutes, and 0 turns the sweep off (#65)", async () => {
    expect((await load("sweepMinutes: 10\n")).sweepMinutes).toBe(10);
    expect((await load("sweepMinutes: 0\n")).sweepMinutes).toBe(0);
    expect((await load("sweepMinutes: 1440\n")).sweepMinutes).toBe(1440);
  });

  it.each(["-1", "1.5", "1441", "five", "null", "true"])("rejects sweepMinutes: %s (#65)", async (value) => {
    await expect(load(`sweepMinutes: ${value}\n`)).rejects.toThrow(/sweepMinutes/);
  });

  it("reads notify and notifyOnMerge (#115)", async () => {
    expect(await load('notify: \'notify-send "$KRISPY_KIND"\'\n')).toEqual({
      sources: ["polling"],
      runner: "local",
      sweepMinutes: 5,
      notify: 'notify-send "$KRISPY_KIND"',
    });
    expect(await load("notify: tell-me\nnotifyOnMerge: true\n")).toMatchObject({ notify: "tell-me", notifyOnMerge: true });
    expect((await load("notifyOnMerge: false\n")).notifyOnMerge).toBe(false);
  });

  it.each(["7", "true", "null", "[tell-me]", "{ command: tell-me }", '""', '"   "', '"tell\\0me"'])("rejects notify: %s (#115)", async (value) => {
    await expect(load(`notify: ${value}\n`)).rejects.toThrow(/notify:/);
  });

  it("rejects a notifyOnMerge that isn't true or false, or has no command (#115)", async () => {
    await expect(load("notify: tell-me\nnotifyOnMerge: sometimes\n")).rejects.toThrow(/notifyOnMerge/);
    await expect(load("notifyOnMerge: true\n")).rejects.toThrow(/notifyOnMerge: needs notify/);
  });

  it("never echoes the command in an error (#115)", async () => {
    const error = await load('notify: "planted-secret\\0"\n').catch((caught: unknown) => caught);
    expect(String(error)).toMatch(/NUL/);
    expect(String(error)).not.toContain("planted-secret");
  });

  it("rejects an unknown source", async () => {
    await expect(load("sources: [carrier-pigeon]\n")).rejects.toThrow(/sources\.0/);
  });

  it("rejects an unknown runner", async () => {
    await expect(load("runner: quantum\n")).rejects.toThrow(/runner/);
  });

  it("rejects an empty list of sources", async () => {
    await expect(load("sources: []\n")).rejects.toThrow(/at least one source/);
  });

  it("rejects a repeated source and unknown keys", async () => {
    await expect(load("sources: [polling, polling]\n")).rejects.toThrow(/repeat/);
    await expect(load("extra: 1\n")).rejects.toThrow(/Invalid launcher config/);
  });

  it("rejects YAML that doesn't parse, without echoing it", async () => {
    await expect(load("sources: [\n")).rejects.toThrow("Invalid launcher config: could not parse YAML");
  });

  it("an unreadable path other than a missing file is an error", () => {
    expect(() => loadLauncherConfig(dir)).toThrow(/could not read/);
  });

  it("finds the file in the config dir, or where KRISPY_LAUNCHER_CONFIG says", () => {
    expect(launcherConfigPath({ KRISPY_LAUNCHER_CONFIG: "/etc/k.yaml" })).toBe("/etc/k.yaml");
    expect(launcherConfigPath({})).toMatch(/\.config\/krispy-pipeline\/launcher\.yaml$/);
  });
});

describe("checkLauncherConfig", () => {
  const config: LauncherConfig = { sources: ["polling"], runner: "local", sweepMinutes: 5 };

  it("accepts byo-token projects that share a label", () => {
    expect(() => checkLauncherConfig(config, [project(), project({ id: "gadgets", repo: "acme/gadgets" })])).not.toThrow();
  });

  it("rejects the local runner with an app project", () => {
    expect(() => checkLauncherConfig(config, [project({ auth: "app", reviewerBotUserId: 2002 })])).toThrow(/widgets: runner local needs auth: byo-token/);
  });

  it("rejects projects with different trigger labels", () => {
    expect(() => checkLauncherConfig(config, [project(), project({ id: "gadgets", repo: "acme/gadgets", triggerLabel: "other" })])).toThrow(/share one triggerLabel/);
  });

  it("compares labels without regard to case", () => {
    expect(() => checkLauncherConfig(config, [project(), project({ id: "gadgets", repo: "acme/gadgets", triggerLabel: "AGENT:BUILD" })])).not.toThrow();
  });

  it("rejects no projects", () => {
    expect(() => checkLauncherConfig(config, [])).toThrow(/no projects/);
  });
});
