import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { launcherConfigSchema } from "./launcher-config.js";
import { NOTIFY_KINDS } from "./notify.js";

const root = new URL("../", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), "utf8");

/** The unit's settings as `Section.Key` to the list of values, ignoring comments and blank lines. */
function unit(): Map<string, string[]> {
  const settings = new Map<string, string[]>();
  let section = "";
  for (const raw of read("deploy/krispy-launcher.service").split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const header = /^\[(\w+)\]$/.exec(line);
    if (header?.[1] !== undefined) {
      section = header[1];
      continue;
    }
    const eq = line.indexOf("=");
    const key = `${section}.${line.slice(0, eq)}`;
    settings.set(key, [...(settings.get(key) ?? []), line.slice(eq + 1)]);
  }
  return settings;
}

describe("deploy/krispy-launcher.service", () => {
  it("restarts always and stops on SIGTERM, giving the launcher more than its 30 s", () => {
    const settings = unit();
    expect(settings.get("Service.Restart")).toEqual(["always"]);
    expect(settings.get("Service.KillSignal")).toEqual(["SIGTERM"]);
    expect(Number(settings.get("Service.TimeoutStopSec")?.[0])).toBeGreaterThan(30);
  });

  it("runs the compiled launcher and starts with the user's session", () => {
    const settings = unit();
    expect(settings.get("Service.ExecStart")?.[0]).toMatch(/ \S*dist\/main\.js$/);
    expect(settings.get("Install.WantedBy")).toEqual(["default.target"]);
  });

  it("sets only PATH in the environment, and nothing that looks like a secret", () => {
    const settings = unit();
    const environment = settings.get("Service.Environment") ?? [];
    expect(environment.map((entry) => entry.split("=")[0])).toEqual(["PATH"]);
    for (const [key, values] of settings) {
      expect(values.join("\n"), key).not.toMatch(/gh[pousr]_|github_pat_|token|secret|password/i);
    }
    expect(settings.has("Service.EnvironmentFile")).toBe(false);
  });

  it("is started by `pnpm start`, which builds first", () => {
    const scripts = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts;
    expect(scripts.start).toBe("pnpm build && node dist/main.js");
  });

  it("is built with the version the launcher logs (#129)", () => {
    const scripts = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts;
    expect(scripts.build).toBe("tsc -p tsconfig.build.json && node scripts/write-version.mjs");
  });
});

describe("README", () => {
  const readme = read("README.md");

  it.each([
    "pnpm start",
    "systemctl --user enable --now krispy-launcher",
    "systemctl --user status krispy-launcher",
    "journalctl --user -u krispy-launcher -f",
    "loginctl enable-linger",
    "deploy/krispy-launcher.service",
    "scripts/install.sh",
    "scripts/update.sh",
    "--now",
    "--wait",
    "--dev",
  ])("documents %s", (text) => {
    expect(readme).toContain(text);
  });
});

describe("config/launcher.example.yaml", () => {
  it("is valid and says what the defaults are", () => {
    expect(launcherConfigSchema.parse(parse(read("config/launcher.example.yaml")))).toEqual({
      sources: ["polling"],
      runner: "local",
      sweepMinutes: 5,
      readSlots: 2,
    });
  });

  it("shows a notify example that is valid once uncommented (#115)", () => {
    const uncommented = read("config/launcher.example.yaml").replace(/^# (notify|notifyOnMerge):/gm, "$1:");
    const config = launcherConfigSchema.parse(parse(uncommented));
    expect(config.notify).toContain("$KRISPY_URL");
    expect(config.notifyOnMerge).toBe(true);
  });
});

describe("README on notify (#115)", () => {
  it.each(["`notify`", "notifyOnMerge", "KRISPY_KIND", "KRISPY_REPO", "KRISPY_NUMBER", "KRISPY_URL", "What leaves the machine"])("documents %s", (text) => {
    expect(read("README.md")).toContain(text);
  });

  it.each(NOTIFY_KINDS)("documents the kind %s in the README and the example config (#151)", (kind) => {
    const row = read("README.md").split("\n").find((line) => line.trim().startsWith("| `KRISPY_KIND` |"));
    expect(row).toContain(`\`${kind}\``);
    const list = /KRISPY_KIND \(([^)]*)\)/.exec(read("config/launcher.example.yaml"))?.[1]?.split(/, | or /);
    expect(list).toContain(kind);
  });
});
