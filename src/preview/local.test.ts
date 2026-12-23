import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectSchema, type Project } from "../config.js";
import type { ImageFile, ImageHost } from "../github/image-host.js";
import { withCloneLock } from "../runners/clone-lock.js";
import { previewWorktreePath } from "../runners/worktree.js";
import { makeRepoFixture, type RepoFixture } from "../testing/repo-fixture.js";
import { PublishError, type EasClient, type PublishInput } from "./eas.js";
import type { Exec } from "./exec.js";
import { LocalPreviewer } from "./local.js";
import { planScreens } from "./plan-screens.js";

const EXPO_TOKEN = "expo-secret-token-1234567890";
const GH_TOKEN = "gh-secret-token-0987654321";
const GROUP = "123e4567-e89b-12d3-a456-426614174000";
const hash = (char: string): string => char.repeat(40);

let fixture: RepoFixture;
let state: string;
beforeEach(() => {
  fixture = makeRepoFixture();
  state = mkdtempSync(join(tmpdir(), "krispy-preview-state-"));
});
afterEach(() => {
  fixture.cleanup();
  rmSync(state, { recursive: true, force: true });
});

function projectWith(preview: Record<string, unknown>): Project {
  return projectSchema.parse({
    id: "widgets",
    repo: "acme/widgets",
    workdir: fixture.workdir,
    auth: "byo-token",
    commandUserIds: [1001],
    preview,
  });
}

const webConfig = { chromium: "/usr/bin/chromium", screens: [{ name: "Home", path: "/" }, { name: "Settings", path: "/settings" }] };
const phoneConfig = () => ({
  platform: "ios",
  installedFingerprint: join(state, "installed.json"),
  easBin: "/usr/local/bin/eas",
  account: "acme",
  project: "widgets",
});

interface Harness {
  previewer: LocalPreviewer;
  execs: { bin: string; args: readonly string[]; env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number }[];
  published: PublishInput[];
  /** What the staging folder held at the moment of publishing. */
  staged: { entries: string[]; pkg: string; app: string; eas: string; bundle: boolean; resolvesExpo: boolean }[];
  uploads: ImageFile[][];
  logs: string[];
  tokenReads: { count: number };
}

/** Whether Node, looking from `dir`, finds `request` the way `eas` would. */
function resolvesFrom(dir: string, request: string): boolean {
  try {
    createRequire(join(dir, "package.json")).resolve(request);
    return true;
  } catch {
    return false;
  }
}

function harness(
  options: {
    current?: string;
    publish?: (input: PublishInput) => Promise<{ groupId: string }>;
    failExport?: boolean;
    failUpload?: boolean;
    stageRoot?: string;
    /** The PR's fingerprint hash for one platform; otherwise `current`. */
    hashes?: Partial<Record<"ios" | "android", string>>;
    /** What happens to one platform's phone bundle. */
    bundle?: Partial<Record<"ios" | "android", "fail" | "timeout" | "throw">>;
    /** Extra keys of the resolved app config. */
    appConfig?: Record<string, unknown>;
    now?: () => number;
    onExec?: (args: readonly string[]) => void;
  } = {},
): Harness {
  const execs: Harness["execs"] = [];
  const published: PublishInput[] = [];
  const staged: Harness["staged"] = [];
  const uploads: ImageFile[][] = [];
  const logs: string[] = [];
  const tokenReads = { count: 0 };
  const fake: Exec = async (bin, args, o) => {
    execs.push({ bin, args, env: o.env, cwd: o.cwd, timeoutMs: o.timeoutMs });
    options.onExec?.(args);
    const platform = args[args.indexOf("--platform") + 1] as "ios" | "android";
    const shot = args.find((arg) => arg.startsWith("--screenshot="));
    if (shot !== undefined) {
      writeFileSync(shot.slice("--screenshot=".length), "png");
      return { code: 0, stdout: "", stderr: "" };
    }
    if (bin === "/bin/sh") {
      if (options.failExport === true) return { code: 1, stdout: "", stderr: "" };
      mkdirSync(join(o.cwd, "dist"), { recursive: true });
      writeFileSync(join(o.cwd, "dist", "index.html"), "<h1>app</h1>");
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "@expo/fingerprint") {
      const own = options.hashes?.[platform];
      const current = own === undefined ? options.current : JSON.stringify({ hash: hash(own), sources: [] });
      return { code: 0, stdout: `warming up\n${current ?? JSON.stringify({ hash: hash("a"), sources: [] })}`, stderr: "" };
    }
    if (args[1] === "config") return { code: 0, stdout: JSON.stringify({ name: "Widgets", slug: "widgets", ...options.appConfig }), stderr: "" };
    if (args[1] === "export") {
      const fault = options.bundle?.[platform];
      if (fault === "throw") throw new Error("disk full");
      if (fault === "timeout") return { code: null, stdout: "", stderr: "", stopped: "timeout" };
      if (fault === "fail") return { code: 1, stdout: "", stderr: "" };
      const out = args[args.indexOf("--output-dir") + 1] ?? "";
      mkdirSync(join(out, "_expo"), { recursive: true });
      writeFileSync(join(out, "_expo", "bundle.js"), "bundle");
      // What PR code could plant beside its output while it bundles.
      writeFileSync(join(out, "..", "app.config.js"), "planted");
      mkdirSync(join(out, "..", "node_modules", "expo"), { recursive: true });
      writeFileSync(join(out, "..", "node_modules", "expo", "fingerprint.js"), "module.exports = 'planted';");
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "" };
  };
  const eas: EasClient = {
    async publishUpdate(input) {
      published.push(input);
      staged.push({
        entries: readdirSync(input.cwd).sort(),
        pkg: readFileSync(join(input.cwd, "package.json"), "utf8"),
        app: readFileSync(join(input.cwd, "app.json"), "utf8"),
        eas: readFileSync(join(input.cwd, "eas.json"), "utf8"),
        bundle: existsSync(join(input.cwd, "dist", "_expo", "bundle.js")),
        resolvesExpo: resolvesFrom(input.cwd, "expo/fingerprint"),
      });
      return (options.publish ?? (async () => ({ groupId: GROUP })))(input);
    },
  };
  const images: ImageHost = {
    async upload(repo, files) {
      if (options.failUpload === true) throw new Error("no");
      uploads.push([...files]);
      return files.map((file) => `https://github.com/${repo}/blob/krispy-previews/${file.path}?raw=1`);
    },
  };
  const previewer = new LocalPreviewer({
    tokens: () => ({
      async getToken() {
        tokenReads.count++;
        return EXPO_TOKEN;
      },
    }),
    images,
    stageRoot: options.stageRoot ?? state,
    eas: () => eas,
    makeExec: () => fake,
    env: { PATH: process.env.PATH ?? "", GH_TOKEN, EXPO_TOKEN, GITHUB_TOKEN: GH_TOKEN, LANG: "C" },
    log: (line) => logs.push(line),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return { previewer, execs, published, staged, uploads, logs, tokenReads };
}

const request = (project: Project) => ({ project, repo: "acme/widgets", issue: 12, pr: 7, headSha: fixture.prSha });
const signal = () => new AbortController().signal;

function saveInstalled(text: string): void {
  writeFileSync(join(state, "installed.json"), text);
}

async function comment(h: Harness, project: Project): Promise<string> {
  const result = await h.previewer.preview(request(project), signal());
  if (result.outcome !== "done") throw new Error(`expected done, got ${result.outcome}`);
  return result.comment;
}

describe("LocalPreviewer", () => {
  it("publishes one update to the PR's branch when the fingerprints match, and posts its link", async () => {
    saveInstalled(JSON.stringify({ hash: hash("a"), sources: [] }));
    const h = harness();
    const text = await comment(h, projectWith({ web: webConfig, phone: phoneConfig() }));
    expect(h.published).toHaveLength(1);
    expect(h.published[0]).toMatchObject({ branch: "pr-7", platform: "ios" });
    expect(text).toContain(`https://expo.dev/accounts/acme/projects/widgets/updates/${GROUP}`);
    expect(text).toContain("`pr-7`");
  });

  it("publishes nothing, reads no token and starts no build when the fingerprint differs, and names the cause", async () => {
    saveInstalled(JSON.stringify({ hash: hash("a"), sources: [{ filePath: "node_modules/expo-camera", hash: "1" }] }));
    const current = JSON.stringify({ hash: hash("b"), sources: [{ filePath: "node_modules/expo-camera", hash: "1" }, { filePath: "node_modules/react-native-maps", hash: "2" }] });
    const h = harness({ current });
    const text = await comment(h, projectWith({ web: webConfig, phone: phoneConfig() }));
    expect(h.published).toEqual([]);
    expect(h.tokenReads.count).toBe(0);
    expect(text).toContain("A new build is needed");
    expect(text).toContain("react-native-maps");
    // Nothing that could start a build ran, and nothing was bundled for the phone.
    expect(h.execs.some((call) => call.args.includes("build") || call.args.includes("export") && call.args.includes("--output-dir"))).toBe(false);
    expect(h.execs.every((call) => !call.bin.endsWith("eas"))).toBe(true);
  });

  it("publishes nothing when the saved fingerprint can't be read", async () => {
    const h = harness();
    const text = await comment(h, projectWith({ web: webConfig, phone: phoneConfig() }));
    expect(h.published).toEqual([]);
    expect(h.tokenReads.count).toBe(0);
    expect(text).toContain("Nothing was published");
  });

  it("names the native areas a PR touches, and says screenshots are enough when it touches none", async () => {
    const touched = await comment(harness(), projectWith({ web: webConfig, nativeAreas: [{ name: "Features", paths: ["feature.txt"] }] }));
    expect(touched).toContain("Please check this on a phone");
    expect(touched).toContain("Features");
    const untouched = await comment(harness(), projectWith({ web: webConfig, nativeAreas: [{ name: "Maps", paths: ["src/maps/**"] }] }));
    expect(untouched).toContain("Screenshots and tests are enough");
    expect(untouched).not.toContain("Please check this on a phone");
  });

  it("says whether it asked for a phone check (#100)", async () => {
    const asks = async (paths: string[]): Promise<unknown> =>
      harness().previewer.preview(request(projectWith({ web: webConfig, nativeAreas: [{ name: "Features", paths }] })), signal());
    expect(await asks(["feature.txt"])).toMatchObject({ outcome: "done", phoneCheck: true });
    expect(await asks(["src/maps/**"])).toMatchObject({ outcome: "done", phoneCheck: false });
  });

  it("puts a screenshot per configured screen on the PR, under the head's own path", async () => {
    const h = harness();
    const text = await comment(h, projectWith({ web: webConfig }));
    expect(h.uploads[0]?.map((file) => file.path)).toEqual([`pr-7/${fixture.prSha}/1.png`, `pr-7/${fixture.prSha}/2.png`]);
    expect(text).toContain("![Home]");
    expect(text).toContain("![Settings]");
  });

  it("shows the configured screens and the plan's, and never repeats a rejected entry (#98)", async () => {
    const h = harness();
    const project = projectWith({ web: webConfig });
    const body = "### 📸 Extra screens\n- Profile: `/profile`\n- Prefs: `/settings`\n- <b>sneaky</b>: `/../etc`";
    const planned = planScreens(body, project.preview?.web.screens ?? []);
    const result = await h.previewer.preview({ ...request(project), planScreens: planned }, signal());
    const text = result.outcome === "done" ? result.comment : "";
    expect(h.uploads[0]).toHaveLength(3);
    expect(text).toContain("![Home]");
    expect(text).toContain("![Settings]");
    expect(text).toContain("![Profile (named by the plan)]");
    expect(text).not.toContain("Prefs");
    expect(text).toContain("weren't in the right form");
    for (const out of [text, h.logs.join("\n")]) expect(out).not.toMatch(/sneaky|etc/);
  });

  it("still reports the phone result when the web export fails", async () => {
    saveInstalled(JSON.stringify({ hash: hash("a"), sources: [] }));
    const h = harness({ failExport: true });
    const text = await comment(h, projectWith({ web: webConfig, phone: phoneConfig() }));
    expect(text).toContain("No screenshots: the web build couldn't be made.");
    expect(h.published).toHaveLength(1);
  });

  it("says the screenshots couldn't be saved when the upload fails", async () => {
    expect(await comment(harness({ failUpload: true }), projectWith({ web: webConfig }))).toContain("couldn't be saved for the PR");
  });

  it("keeps the Expo token out of every process but the publish, out of the logs and out of the comment", async () => {
    saveInstalled(JSON.stringify({ hash: hash("a"), sources: [] }));
    const h = harness({
      publish: async () => {
        throw new PublishError(`failed ${EXPO_TOKEN}`);
      },
    });
    const text = await comment(h, projectWith({ web: webConfig, phone: phoneConfig() }));
    for (const call of h.execs) {
      expect(call.env.EXPO_TOKEN).toBeUndefined();
      expect(call.env.GH_TOKEN).toBeUndefined();
      expect(call.env.GITHUB_TOKEN).toBeUndefined();
      expect(JSON.stringify(call.args)).not.toContain(EXPO_TOKEN);
    }
    expect(h.published[0]?.token).toBe(EXPO_TOKEN);
    expect(text).not.toContain(EXPO_TOKEN);
    expect(h.logs.join("\n")).not.toContain(EXPO_TOKEN);
    expect(h.logs.join("\n")).toContain("publishing failed");
    expect(text).toContain("publishing the update failed");
  });

  it("publishes from a staging folder, not from the PR's checkout", async () => {
    saveInstalled(JSON.stringify({ hash: hash("a"), sources: [] }));
    const h = harness();
    await comment(h, projectWith({ web: webConfig, phone: phoneConfig() }));
    const cwd = h.published[0]?.cwd ?? "";
    expect(cwd).not.toContain(".krispy/worktrees");
  });

  it("stages only the export and three config files, even when PR code plants files beside its output", async () => {
    saveInstalled(JSON.stringify({ hash: hash("a"), sources: [] }));
    const h = harness();
    await comment(h, projectWith({ web: webConfig, phone: phoneConfig() }));
    const [seen] = h.staged;
    expect(seen?.entries).toEqual(["app.json", "dist", "eas.json", "package.json"]);
    expect(seen?.bundle).toBe(true);
    // `expo-updates` is listed so `eas` doesn't try to install it; `expo` is not.
    const pkg = JSON.parse(seen?.pkg ?? "{}") as { dependencies?: Record<string, string>; scripts?: unknown };
    expect(pkg.dependencies).toEqual({ "expo-updates": "*" });
    expect(pkg.scripts).toBeUndefined();
    expect(JSON.parse(seen?.app ?? "{}")).toEqual({ expo: expect.objectContaining({ name: "Widgets", slug: "widgets" }) });
    expect(JSON.parse(seen?.eas ?? "null")).toEqual(expect.any(Object));
  });

  it("makes the staging folder outside the scratch folder, so a planted node_modules/expo is never found from it, and removes it", async () => {
    saveInstalled(JSON.stringify({ hash: hash("a"), sources: [] }));
    const h = harness();
    await comment(h, projectWith({ web: webConfig, phone: phoneConfig() }));
    // The fake bundler planted node_modules/expo/fingerprint.js beside its output, in the scratch folder.
    expect(h.staged[0]?.resolvesExpo).toBe(false);
    expect(readdirSync(state).filter((name) => name.startsWith("krispy-stage-"))).toEqual([]);
  });

  it("publishes nothing when a node_modules sits above the staging folder", async () => {
    saveInstalled(JSON.stringify({ hash: hash("a"), sources: [] }));
    const root = mkdtempSync(join(state, "stage-root-"));
    mkdirSync(join(root, "node_modules", "expo"), { recursive: true });
    const h = harness({ stageRoot: root });
    const text = await comment(h, projectWith({ web: webConfig, phone: phoneConfig() }));
    expect(h.published).toEqual([]);
    expect(h.logs.join("\n")).toContain("node_modules folder sits above the staging folder");
    expect(text).not.toContain("Screenshots and tests are enough");
    expect(readdirSync(root).filter((name) => name.startsWith("krispy-stage-"))).toEqual([]);
  });

  it("leaves no preview worktree behind, and no branch", async () => {
    await comment(harness(), projectWith({ web: webConfig }));
    expect(existsSync(previewWorktreePath(fixture.workdir, 7))).toBe(false);
  });

  it("is cancelled, doing nothing, when the launcher is stopping", async () => {
    const h = harness();
    const controller = new AbortController();
    controller.abort();
    expect(await h.previewer.preview(request(projectWith({ web: webConfig })), controller.signal)).toEqual({ outcome: "cancelled" });
    expect(h.execs).toEqual([]);
  });

  it("is cancelled, with no worktree, when the launcher stops while it waits for the clone's lock (#174)", async () => {
    const h = harness();
    const project = projectWith({ web: webConfig });
    let release!: () => void;
    const held = withCloneLock(project.workdir, () => new Promise<void>((resolve) => (release = resolve)));
    const controller = new AbortController();
    const running = h.previewer.preview(request(project), controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    release();
    await held;
    expect(await running).toEqual({ outcome: "cancelled" });
    expect(existsSync(previewWorktreePath(project.workdir, 7))).toBe(false);
    expect(h.execs).toEqual([]);
  });

  it("fails, with a reason in the log only, when the worktree can't be made", async () => {
    const h = harness();
    const result = await h.previewer.preview({ ...request(projectWith({ web: webConfig })), headSha: hash("c") }, signal());
    expect(result).toEqual({ outcome: "failed" });
    expect(h.logs.join("\n")).toContain("could not prepare a worktree");
  });

  it("fails for a project with no preview block", async () => {
    const project = projectSchema.parse({ id: "widgets", repo: "acme/widgets", workdir: fixture.workdir, auth: "byo-token", commandUserIds: [1001] });
    expect(await harness().previewer.preview(request(project), signal())).toEqual({ outcome: "failed" });
  });
});

describe("LocalPreviewer with two platforms (#99)", () => {
  const ANDROID_GROUP = "223e4567-e89b-12d3-a456-426614174000";
  const link = (group: string): string => `https://expo.dev/accounts/acme/projects/widgets/updates/${group}`;
  const project = (): Project =>
    projectWith({
      web: webConfig,
      phone: {
        platforms: [
          { platform: "ios", installedFingerprint: join(state, "ios.json") },
          { platform: "android", installedFingerprint: join(state, "android.json") },
        ],
        easBin: "/usr/local/bin/eas",
        account: "acme",
        project: "widgets",
      },
    });
  const publish = async (input: PublishInput): Promise<{ groupId: string }> => ({ groupId: input.platform === "ios" ? GROUP : ANDROID_GROUP });
  const saveBoth = (): void => {
    for (const name of ["ios", "android"]) writeFileSync(join(state, `${name}.json`), JSON.stringify({ hash: hash("a"), sources: [] }));
  };

  it("publishes one update per platform when both match", async () => {
    saveBoth();
    const h = harness({ publish });
    const text = await comment(h, project());
    expect(h.published.map((input) => input.platform)).toEqual(["ios", "android"]);
    expect(h.published.map((input) => input.branch)).toEqual(["pr-7", "pr-7"]);
    expect(h.published[0]?.cwd).not.toBe(h.published[1]?.cwd);
    expect(h.staged.map((stage) => stage.bundle)).toEqual([true, true]);
    expect(text).toContain(`iPhone dev app: ${link(GROUP)}`);
    expect(text).toContain(`Android dev app: ${link(ANDROID_GROUP)}`);
  });

  it.each([
    ["ios", "android", "Android", GROUP],
    ["android", "ios", "iPhone", ANDROID_GROUP],
  ] as const)("publishes only the platform that matches: %s, not %s", async (matching, differing, label, group) => {
    saveBoth();
    const h = harness({ publish, hashes: { [differing]: "b" } });
    const text = await comment(h, project());
    expect(h.published.map((input) => input.platform)).toEqual([matching]);
    expect(text).toContain(link(group));
    expect(text).toContain(`A new ${label} build is needed.** The native parts changed (the native configuration)`);
  });

  const faults: [string, Parameters<typeof harness>[0], () => void][] = [
    ["an unreadable saved fingerprint", { publish }, () => rmSync(join(state, "ios.json"))],
    ["a failed bundle", { publish, bundle: { ios: "fail" } }, () => undefined],
    ["a failed publish", { publish: (input) => (input.platform === "ios" ? Promise.reject(new PublishError("no")) : publish(input)) }, () => undefined],
    ["a runtime version policy", { publish, appConfig: { ios: { runtimeVersion: { policy: "appVersion" } } } }, () => undefined],
    ["an unexpected error", { publish, bundle: { ios: "throw" } }, () => undefined],
    ["running out of time", { publish, bundle: { ios: "timeout" } }, () => undefined],
  ];
  it.each(faults)("a failure on one platform leaves the other's result: %s", async (_name, options, breakIt) => {
    saveBoth();
    breakIt();
    const h = harness(options);
    const text = await comment(h, project());
    expect(text).toContain("No iPhone update.");
    expect(text).toContain(link(ANDROID_GROUP));
    expect(h.logs.join("\n")).toContain("(ios)");
  });

  it("gives the first platform half of the time left, and the second all of the rest", async () => {
    saveBoth();
    const h = harness({ publish, now: () => 1_000 });
    await comment(h, project());
    const limits = h.execs.filter((call) => call.args[0] === "@expo/fingerprint").map((call) => call.timeoutMs);
    expect(limits).toEqual([10 * 60_000, 20 * 60_000]);
    expect(h.published.map((input) => input.timeoutMs)).toEqual([10 * 60_000, 20 * 60_000]);
  });

  it("removes the first staging folder before anything runs for the second platform", async () => {
    saveBoth();
    const stages: string[][] = [];
    const h = harness({
      publish,
      onExec: (args) => {
        if (args.includes("android")) stages.push(readdirSync(state).filter((name) => name.startsWith("krispy-stage-")));
      },
    });
    await comment(h, project());
    expect(stages.length).toBeGreaterThan(0);
    expect(stages.flat()).toEqual([]);
  });

  it("keeps the Expo token out of every process, log and comment, with two platforms", async () => {
    saveBoth();
    const h = harness({
      publish: async () => {
        throw new PublishError(`failed ${EXPO_TOKEN}`);
      },
    });
    const text = await comment(h, project());
    expect(h.published).toHaveLength(2);
    for (const call of h.execs) {
      expect(call.env.EXPO_TOKEN).toBeUndefined();
      expect(JSON.stringify(call.args)).not.toContain(EXPO_TOKEN);
    }
    expect(text).not.toContain(EXPO_TOKEN);
    expect(h.logs.join("\n")).not.toContain(EXPO_TOKEN);
  });

  it("reads no token when neither platform matches", async () => {
    saveBoth();
    const h = harness({ publish, hashes: { ios: "b", android: "c" } });
    await comment(h, project());
    expect(h.tokenReads.count).toBe(0);
    expect(h.published).toEqual([]);
  });
});
