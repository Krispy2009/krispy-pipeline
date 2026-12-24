import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configDir, loadProjects, projectSchema } from "./config.js";

const ids = "commandUserIds: [1001]\nreviewerBotUserId: 2002\n";
const widgets = `id: widgets\nrepo: acme/widgets\nworkdir: /srv/widgets\n${ids}`;
const gadgets = `id: gadgets\nrepo: acme/gadgets\nworkdir: /srv/gadgets\n${ids}`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "krispy-config-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(name: string, content: string): void {
  writeFileSync(join(dir, name), content);
}

function thrown(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("expected to throw");
}

const base = {
  id: "widgets",
  repo: "acme/widgets",
  workdir: "/srv/widgets",
  commandUserIds: [1001],
  reviewerBotUserId: 2002,
};

describe("projectSchema", () => {
  it("applies defaults for optional fields", () => {
    expect(projectSchema.parse(base)).toEqual({
      ...base,
      tracker: "github",
      auth: "app",
      allowedTools: [],
      setup: [],
      checks: [],
      mergeMethod: "merge",
      triggerLabel: "agent:build",
      limits: { maxPlanRounds: 3, maxPrRounds: 5, runMinutes: 60 },
    });
  });

  it("keeps a project's own maxPrRounds: 3 until it is edited (#85)", () => {
    expect(projectSchema.parse({ ...base, limits: { maxPrRounds: 3 } }).limits.maxPrRounds).toBe(3);
  });

  it.each([["squash"], ["merge"], ["rebase"]])("accepts the merge method %s", (mergeMethod) => {
    expect(projectSchema.parse({ ...base, mergeMethod }).mergeMethod).toBe(mergeMethod);
  });

  it.each([["fast-forward"], ["SQUASH"], [""], [1]])("rejects the merge method %j", (mergeMethod) => {
    expect(projectSchema.safeParse({ ...base, mergeMethod }).success).toBe(false);
  });

  it("fills in missing limits individually", () => {
    expect(projectSchema.parse({ ...base, limits: { runMinutes: 5 } }).limits).toEqual({
      maxPlanRounds: 3,
      maxPrRounds: 5,
      runMinutes: 5,
    });
  });

  it("rejects an unknown top-level key", () => {
    expect(projectSchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
  });

  it("requires a non-empty allowlist of numeric command user IDs", () => {
    const without: Record<string, unknown> = { ...base };
    delete without.commandUserIds;
    expect(projectSchema.safeParse(without).success).toBe(false);
    expect(projectSchema.safeParse({ ...base, commandUserIds: [] }).success).toBe(false);
  });

  it.each([["octocat"], [0], [-1], [1.5], ["1001"]])("rejects the command user ID %j", (id) => {
    expect(projectSchema.safeParse({ ...base, commandUserIds: [id] }).success).toBe(false);
  });

  it("requires the reviewer bot user ID in app mode, and only there", () => {
    const without: Record<string, unknown> = { ...base };
    delete without.reviewerBotUserId;
    const result = projectSchema.safeParse(without);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join("."))).toContain("reviewerBotUserId");
    expect(projectSchema.safeParse({ ...without, auth: "byo-token" }).success).toBe(true);
  });

  it("rejects a reviewer bot user ID that is a login", () => {
    expect(projectSchema.safeParse({ ...base, reviewerBotUserId: "reviewer-bot" }).success).toBe(false);
  });

  it("reads allowedTools from the example, and defaults it to empty so a runner can refuse it", () => {
    expect(projectSchema.parse(base).allowedTools).toEqual([]);
    expect(projectSchema.parse({ ...base, allowedTools: ["Read", "Bash(git status:*)"] }).allowedTools).toEqual(["Read", "Bash(git status:*)"]);
    expect(projectSchema.safeParse({ ...base, allowedTools: "Read" }).success).toBe(false);
  });

  it("rejects an unknown key in limits", () => {
    expect(projectSchema.safeParse({ ...base, limits: { extra: 1 } }).success).toBe(false);
  });

  it.each(["acme", "acme/", "/widgets", "a/b/c", "acme widgets/x", ""])(
    "rejects bad repo %j",
    (repo) => {
      expect(projectSchema.safeParse({ ...base, repo }).success).toBe(false);
    },
  );

  it.each(["linear", "jira", "GitHub", ""])("rejects the tracker %j", (tracker) => {
    expect(projectSchema.safeParse({ ...base, tracker }).success).toBe(false);
  });

  it.each(["token", "App", ""])("rejects unknown auth %j", (auth) => {
    expect(projectSchema.safeParse({ ...base, auth }).success).toBe(false);
  });

  it("accepts the other allowed enum values", () => {
    const parsed = projectSchema.parse({ ...base, tracker: "github", auth: "byo-token" });
    expect([parsed.tracker, parsed.auth]).toEqual(["github", "byo-token"]);
  });

  it("expands ~ in workdir", () => {
    expect(projectSchema.parse({ ...base, workdir: "~/krispy/widgets" }).workdir).toBe(
      join(homedir(), "krispy/widgets"),
    );
    expect(projectSchema.parse({ ...base, workdir: "~" }).workdir).toBe(homedir());
  });

  it("leaves absolute paths and other tilde forms alone", () => {
    expect(projectSchema.parse(base).workdir).toBe("/srv/widgets");
    expect(projectSchema.parse({ ...base, workdir: "~other/x" }).workdir).toBe("~other/x");
  });

  it("example config passes the schema", () => {
    const exampleDir = join(dir, "example");
    mkdirSync(exampleDir);
    const example = new URL("../config/project.example.yaml", import.meta.url);
    writeFileSync(join(exampleDir, "example.yaml"), readFileSync(example, "utf8"));
    const [project] = loadProjects(exampleDir);
    expect(project).toMatchObject({
      id: "widgets",
      repo: "acme/widgets",
      tracker: "github",
      auth: "app",
      commandUserIds: [1001],
      reviewerBotUserId: 2002,
      triggerLabel: "agent:build",
      workdir: join(homedir(), "krispy/widgets"),
      mergeMethod: "merge",
      checks: ["pnpm typecheck", "pnpm lint", "pnpm test"],
      limits: { maxPlanRounds: 3, maxPrRounds: 5, runMinutes: 60 },
    });
    expect(project?.setup).toHaveLength(3);
    expect(project?.preview?.web.screens).toHaveLength(2);
    expect(project?.preview?.phone?.platforms.map((entry) => entry.platform)).toEqual(["ios", "android"]);
    // The example documents today's defaults (#119), so copying it changes no step's model.
    expect(project?.models).toEqual({ pickup: "opus", build: "sonnet", review: "opus", fix: "sonnet", sync: "sonnet" });
  });
});

describe("digest (#175)", () => {
  it("is off unless a project turns it on", () => {
    expect(projectSchema.parse(base)).not.toHaveProperty("digest");
    expect(projectSchema.parse({ ...base, digest: true }).digest).toBe(true);
    expect(projectSchema.safeParse({ ...base, digest: "yes" }).success).toBe(false);
  });
});

describe("autoApprove (#177)", () => {
  const autoApprove = { label: "agent:auto", holdPaths: ["db/migrations/**", ".github/workflows/**"] };

  it("is off unless a project sets it", () => {
    expect(projectSchema.parse(base)).not.toHaveProperty("autoApprove");
    expect(projectSchema.parse({ ...base, autoApprove }).autoApprove).toEqual(autoApprove);
  });

  const bad: [string, unknown][] = [
    ["no holdPaths", { label: "agent:auto" }],
    ["an empty holdPaths", { label: "agent:auto", holdPaths: [] }],
    ["a bad glob", { label: "agent:auto", holdPaths: ["/etc/**"] }],
    ["a glob with a trailing slash", { label: "agent:auto", holdPaths: ["src/auth/"] }],
    ["a glob starting with ./", { label: "agent:auto", holdPaths: ["./src/auth/**"] }],
    ["a glob with an empty segment", { label: "agent:auto", holdPaths: ["src//auth/**"] }],
    ["no label", { holdPaths: ["db/**"] }],
    ["an empty label", { label: "", holdPaths: ["db/**"] }],
    ["an unknown key", { ...autoApprove, paths: [] }],
    ["the trigger label", { ...autoApprove, label: "agent:build" }],
    ["the trigger label in another case", { ...autoApprove, label: "Agent:Build" }],
  ];
  it.each(bad)("refuses %s", (_name, value) => {
    expect(projectSchema.safeParse({ ...base, autoApprove: value }).success).toBe(false);
  });

  it("names the setting when a project with no holdPaths is loaded", () => {
    write("widgets.yaml", `${widgets}autoApprove:\n  label: agent:auto\n`);
    expect(thrown(() => loadProjects(dir))).toContain("autoApprove.holdPaths");
  });
});

describe("models (#119)", () => {
  it("is absent without the block, so each step takes its default", () => {
    expect(projectSchema.parse(base)).not.toHaveProperty("models");
  });

  it("accepts an alias or an ID for each step, and leaves a key out unset", () => {
    const { models } = projectSchema.parse({ ...base, models: { pickup: "opus", build: "claude-opus-5-5", fix: "opus[1m]", sync: "claude-sonnet-5.5" } });
    expect(models).toEqual({ pickup: "opus", build: "claude-opus-5-5", fix: "opus[1m]", sync: "claude-sonnet-5.5" });
    expect(models).not.toHaveProperty("review");
  });

  const bad: [string, unknown][] = [
    ["a value that looks like a flag", { build: "-p" }],
    ["a value with a space", { build: "opus sonnet" }],
    ["a value with a semicolon", { build: "opus;x" }],
    ["a value with a slash", { build: "a/b" }],
    ["a value with a newline", { build: "opus\nsonnet" }],
    ["an empty value", { build: "" }],
    ["a value that isn't text", { build: 5 }],
    ["a value over 100 characters", { build: "a".repeat(101) }],
    ["a bad review value", { review: "opus --x" }],
    ["an unknown step", { buld: "opus" }],
  ];
  it.each(bad)("rejects %s", (_name, models) => {
    expect(projectSchema.safeParse({ ...base, models }).success).toBe(false);
  });

  it("accepts a value of exactly 100 characters", () => {
    expect(projectSchema.safeParse({ ...base, models: { build: "a".repeat(100) } }).success).toBe(true);
  });
});

describe("preview block (#96)", () => {
  const web = { chromium: "/usr/bin/chromium", screens: [{ name: "Home", path: "/" }] };
  const phone = { platform: "ios", installedFingerprint: "/f.json", easBin: "/bin/eas", account: "acme", project: "widgets" };

  it("is absent without the block, so a project behaves as before", () => {
    expect(projectSchema.parse(base)).not.toHaveProperty("preview");
  });

  it("fills in defaults", () => {
    const { preview } = projectSchema.parse({ ...base, preview: { web } });
    expect(preview).toMatchObject({
      web: { command: "npx expo export --platform web", outputDir: "dist", viewport: { width: 390, height: 844 } },
      nativeAreas: [],
      minutes: 20,
    });
    expect(preview?.phone).toBeUndefined();
  });

  it("holds for a phone check only when told to (#100)", () => {
    expect(projectSchema.parse({ ...base, preview: { web } }).preview?.holdForPhoneCheck).toBe(false);
    expect(projectSchema.parse({ ...base, preview: { web, holdForPhoneCheck: true } }).preview?.holdForPhoneCheck).toBe(true);
    expect(projectSchema.safeParse({ ...base, preview: { web, holdForPhoneCheck: "yes" } }).success).toBe(false);
  });

  const shared = { easBin: "/bin/eas", account: "acme", project: "widgets" };
  const ios = { platform: "ios", installedFingerprint: "/ios.json" };
  const android = { platform: "android", installedFingerprint: "/android.json" };

  it("parses a single-platform phone block to one platform (#99)", () => {
    const { preview } = projectSchema.parse({ ...base, preview: { web, phone } });
    expect(preview?.phone).toEqual({ ...shared, platforms: [{ platform: "ios", installedFingerprint: "/f.json" }] });
  });

  it.each([[[ios]], [[android]], [[ios, android]]])("accepts the list %j (#99)", (platforms) => {
    const { preview } = projectSchema.parse({ ...base, preview: { web, phone: { ...shared, platforms } } });
    expect(preview?.phone).toEqual({ ...shared, platforms });
  });

  const badPhones: [string, unknown, string][] = [
    ["an empty list", { ...shared, platforms: [] }, "platforms"],
    ["a platform listed twice", { ...shared, platforms: [ios, { ...ios, installedFingerprint: "/other.json" }] }, "platforms.1.platform"],
    ["a list entry with no fingerprint", { ...shared, platforms: [ios, { platform: "android" }] }, "platforms.1.installedFingerprint"],
    ["a relative fingerprint path", { ...shared, platforms: [{ platform: "ios", installedFingerprint: "f.json" }] }, "platforms.0.installedFingerprint"],
    ["one fingerprint file for two platforms", { ...shared, platforms: [ios, { ...android, installedFingerprint: "//ios.json" }] }, "platforms.1.installedFingerprint"],
    ["both forms", { ...phone, platforms: [android] }, "platform"],
    ["a fingerprint beside the list", { ...shared, installedFingerprint: "/f.json", platforms: [ios] }, "installedFingerprint"],
    ["neither form", shared, "platform"],
    ["a platform with no fingerprint", { ...shared, platform: "ios" }, "installedFingerprint"],
  ];
  it.each(badPhones)("rejects %s (#99)", (_name, value, key) => {
    const result = projectSchema.safeParse({ ...base, preview: { web, phone: value } });
    expect(result.error?.issues.map((issue) => issue.path.join("."))).toContain(`preview.phone.${key}`);
  });

  const bad: [string, unknown][] = [
    ["an unknown key", { web, extra: 1 }],
    ["no screens", { web: { ...web, screens: [] } }],
    ["a screen path with ..", { web: { ...web, screens: [{ name: "A", path: "/a/../b" }] } }],
    ["a screen path to another host", { web: { ...web, screens: [{ name: "A", path: "//evil.example" }] } }],
    ["a screen path with a query", { web: { ...web, screens: [{ name: "A", path: "/a?x=1" }] } }],
    ["a screen name with markup", { web: { ...web, screens: [{ name: "<b>", path: "/" }] } }],
    ["a relative browser path", { web: { ...web, chromium: "chromium" } }],
    ["a relative eas path", { web, phone: { ...phone, easBin: "eas" } }],
    ["an unknown platform", { web, phone: { ...phone, platform: "web" } }],
    ["an account with a slash", { web, phone: { ...phone, account: "a/b" } }],
    ["a native area with no paths", { web, nativeAreas: [{ name: "Maps", paths: [] }] }],
    ["a native glob that leaves the repo", { web, nativeAreas: [{ name: "Maps", paths: ["../x/**"] }] }],
    ["an absolute native glob", { web, nativeAreas: [{ name: "Maps", paths: ["/etc/**"] }] }],
    ["a zero time limit", { web, minutes: 0 }],
  ];
  it.each(bad)("rejects %s", (_name, preview) => {
    expect(projectSchema.safeParse({ ...base, preview }).success).toBe(false);
  });
});

describe("loadProjects", () => {
  it("loads every project in the directory", () => {
    write("widgets.yaml", widgets);
    write("gadgets.yaml", gadgets);
    expect(loadProjects(dir).map((p) => p.id)).toEqual(["gadgets", "widgets"]);
  });

  it("ignores files that are not .yaml", () => {
    write("widgets.yaml", widgets);
    write("notes.txt", "not yaml: [");
    expect(loadProjects(dir)).toHaveLength(1);
  });

  it("reports .yml files instead of silently ignoring them", () => {
    write("widgets.yaml", widgets);
    write("gadgets.yml", gadgets);
    expect(thrown(() => loadProjects(dir))).toContain("gadgets.yml: unsupported extension, rename it to .yaml");
  });

  it("treats extensions case-insensitively", () => {
    write("widgets.YAML", widgets);
    write("gadgets.YML", gadgets);
    const message = thrown(() => loadProjects(dir));
    expect(message).toContain("gadgets.YML: unsupported extension, rename it to .yaml");
    expect(message).not.toContain("widgets.YAML");
  });

  it("loads upper- and mixed-case .yaml files", () => {
    write("widgets.YAML", widgets);
    write("gadgets.Yaml", gadgets);
    expect(loadProjects(dir).map((p) => p.id)).toEqual(["gadgets", "widgets"]);
  });

  it("does not report a duplicate for an invalid id", () => {
    write("a.yaml", "id: \"\"\nrepo: acme/widgets\nworkdir: /x\n");
    write("b.yaml", "id: \"\"\nrepo: acme/gadgets\nworkdir: /y\n");
    const message = thrown(() => loadProjects(dir));
    expect(message).toContain("a.yaml: id");
    expect(message).toContain("b.yaml: id");
    expect(message).not.toContain("duplicate");
  });

  it("does not report a duplicate for an invalid repo", () => {
    write("a.yaml", "id: a\nrepo: not-a-repo\nworkdir: /x\n");
    write("b.yaml", "id: b\nrepo: not-a-repo\nworkdir: /y\n");
    const message = thrown(() => loadProjects(dir));
    expect(message).toContain("a.yaml: repo");
    expect(message).toContain("b.yaml: repo");
    expect(message).not.toContain("duplicate");
  });

  it("follows symlinks: a linked file loads, a linked directory is skipped", () => {
    const outside = mkdtempSync(join(tmpdir(), "krispy-linked-"));
    try {
      writeFileSync(join(outside, "widgets.yaml"), widgets);
      mkdirSync(join(outside, "nested"));
      symlinkSync(join(outside, "widgets.yaml"), join(dir, "widgets.yaml"));
      symlinkSync(join(outside, "nested"), join(dir, "nested.yaml"));
      expect(loadProjects(dir)).toHaveLength(1);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("skips a FIFO named .yaml instead of blocking on it", () => {
    execFileSync("mkfifo", [join(dir, "pipe.yaml")]);
    write("widgets.yaml", widgets);
    expect(loadProjects(dir)).toHaveLength(1);
  });

  it("ignores directories, whatever their extension", () => {
    mkdirSync(join(dir, "nested.yaml"));
    mkdirSync(join(dir, "nested.yml"));
    write("widgets.yaml", widgets);
    expect(loadProjects(dir)).toHaveLength(1);
  });

  it("reports an entry that can't be stat'ed in the combined error", () => {
    symlinkSync("loop.yaml", join(dir, "loop.yaml"));
    write("widgets.yaml", widgets);
    const message = thrown(() => loadProjects(dir));
    expect(message).toContain("Invalid project config");
    expect(message).toContain("loop.yaml: could not read or parse YAML");
  });

  it("ignores hidden files named just .yaml or .yml", () => {
    write(".yaml", "not: a project\n");
    write(".yml", "not: a project\n");
    write("widgets.yaml", widgets);
    expect(loadProjects(dir)).toHaveLength(1);
  });

  it("reports duplicates alongside other validation errors", () => {
    write("a.yaml", widgets);
    write("b.yaml", "id: widgets\nrepo: acme/widgets\nworkdir: /y\ntracker: jira\n");
    const message = thrown(() => loadProjects(dir));
    expect(message).toContain("b.yaml: tracker");
    expect(message).toContain("b.yaml: id: duplicate of a.yaml");
    expect(message).toContain("b.yaml: repo: duplicate of a.yaml");
  });

  it("returns an empty list for an empty directory", () => {
    expect(loadProjects(dir)).toEqual([]);
  });

  it("throws when the directory is missing", () => {
    expect(() => loadProjects(join(dir, "nope"))).toThrow();
  });

  it.each([
    ["planApproval", "planApproval: human", "planApproval was removed because nothing read it, delete the line"],
    ["decisions", "decisions: docs/decisions/", "decisions was removed because nothing read it, delete the line"],
    ["tracker", "tracker: linear", "tracker: only github is supported"],
  ])("refuses a config that still sets %s, naming the file and the key (#121)", (_key, line, message) => {
    write("widgets.yaml", `${widgets}${line}\n`);
    const error = thrown(() => loadProjects(dir));
    expect(error).toContain("widgets.yaml: ");
    expect(error).toContain(message);
  });

  it("names a removed key and an unknown one together, without their values (#121)", () => {
    write("widgets.yaml", `${widgets}decisions: secret-folder\nplanApproval: human\nextra: secret-value\n`);
    const error = thrown(() => loadProjects(dir));
    expect(error).toContain("decisions was removed");
    expect(error).toContain("planApproval was removed");
    expect(error).toContain("unrecognized: extra");
    expect(error).not.toContain("secret-");
  });

  it("still names an unknown key when no removed one is set", () => {
    write("widgets.yaml", `${widgets}extra: 1\n`);
    expect(thrown(() => loadProjects(dir))).toContain('Unrecognized key: "extra"');
  });

  it("reports every bad file and field in one error", () => {
    write("a.yaml", "id: a\nrepo: not-a-repo\nworkdir: /x\ntracker: jira\n");
    write("b.yaml", "id: b\nrepo: acme/b\nworkdir: /y\nextra: 1\n");
    write("good.yaml", widgets);
    const message = thrown(() => loadProjects(dir));
    expect(message).toContain("a.yaml: repo");
    expect(message).toContain("a.yaml: tracker");
    expect(message).toContain("b.yaml");
    expect(message).not.toContain("good.yaml");
  });

  it("reports YAML syntax errors per file", () => {
    write("broken.yaml", "id: [unclosed\n");
    expect(thrown(() => loadProjects(dir))).toContain("broken.yaml: could not read or parse YAML");
  });

  it("rejects a file that is not a mapping", () => {
    write("list.yaml", "- a\n- b\n");
    expect(thrown(() => loadProjects(dir))).toContain("list.yaml");
  });

  it("does not echo field values in errors", () => {
    write("a.yaml", "id: a\nrepo: super-secret-value\nworkdir: /x\n");
    expect(thrown(() => loadProjects(dir))).not.toContain("super-secret-value");
  });

  it("rejects duplicate id, naming both files", () => {
    write("a.yaml", widgets);
    write("b.yaml", "id: widgets\nrepo: acme/other\nworkdir: /y\n");
    const message = thrown(() => loadProjects(dir));
    expect(message).toContain("b.yaml: id: duplicate of a.yaml");
  });

  it("rejects duplicate repo, including different case", () => {
    write("a.yaml", widgets);
    write("b.yaml", "id: other\nrepo: ACME/Widgets\nworkdir: /y\n");
    const message = thrown(() => loadProjects(dir));
    expect(message).toContain("b.yaml: repo: duplicate of a.yaml");
  });
});

describe("configDir", () => {
  it("uses KRISPY_CONFIG_DIR when set", () => {
    expect(configDir({ KRISPY_CONFIG_DIR: "/tmp/custom" })).toBe("/tmp/custom");
  });

  it("falls back to the default under ~/.config", () => {
    const expected = join(homedir(), ".config/krispy-pipeline/projects");
    expect(configDir({})).toBe(expected);
    expect(configDir({ KRISPY_CONFIG_DIR: "" })).toBe(expected);
  });
});
