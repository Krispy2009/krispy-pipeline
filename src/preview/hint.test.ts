import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RUNNER_COMMANDS } from "../runner.js";
import { GETS_PREVIEW_HINT, PREVIEW_HINT_FILE, previewHint, writePreviewHint } from "./hint.js";
import { previewSchema } from "./schema.js";

const preview = previewSchema.parse({
  web: { chromium: "/usr/bin/chromium", screens: [{ name: "Home", path: "/" }, { name: "Settings", path: "/settings" }] },
  phone: { platform: "ios", installedFingerprint: "/f.json", easBin: "/bin/eas", account: "acme", project: "widgets" },
  nativeAreas: [{ name: "Maps", paths: ["src/maps/**"] }],
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "krispy-hint-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("previewHint", () => {
  it("holds names and a yes or no, and nothing else: no path, command, binary or account", () => {
    const hint = previewHint(preview);
    expect(hint).toEqual({ screens: ["Home", "Settings"], nativeAreas: ["Maps"], phoneUpdate: true });
    const text = JSON.stringify(hint);
    for (const secret of ["/usr/bin/chromium", "/bin/eas", "/f.json", "acme", "src/maps", "expo export"]) expect(text).not.toContain(secret);
  });

  it("is the same for a project with two phone types (#99)", () => {
    const two = previewSchema.parse({
      web: { chromium: "/usr/bin/chromium", screens: preview.web.screens },
      phone: {
        platforms: [
          { platform: "ios", installedFingerprint: "/ios.json" },
          { platform: "android", installedFingerprint: "/android.json" },
        ],
        easBin: "/bin/eas",
        account: "acme",
        project: "widgets",
      },
      nativeAreas: preview.nativeAreas,
    });
    expect(previewHint(two)).toEqual(previewHint(preview));
  });

  it("says no phone update when the project has no phone block", () => {
    expect(previewHint({ ...preview, phone: undefined }).phoneUpdate).toBe(false);
  });
});

describe("writePreviewHint", () => {
  it("writes the file for a pickup and a build", async () => {
    for (const command of ["pickup", "build"] as const) {
      rmSync(join(dir, ".krispy"), { recursive: true, force: true });
      expect(await writePreviewHint(dir, command, preview)).toBe(true);
      expect(JSON.parse(readFileSync(join(dir, PREVIEW_HINT_FILE), "utf8"))).toEqual(previewHint(preview));
    }
  });

  it("writes nothing for a project without preview, so a run is exactly as before", async () => {
    for (const command of RUNNER_COMMANDS) expect(await writePreviewHint(dir, command, undefined)).toBe(false);
    expect(existsSync(join(dir, ".krispy"))).toBe(false);
  });

  it("writes nothing for the other steps", async () => {
    for (const command of ["review", "fix", "sync"] as const) expect(await writePreviewHint(dir, command, preview)).toBe(false);
    expect(existsSync(join(dir, ".krispy"))).toBe(false);
  });

  it("decides for every command, so one added later doesn't compile until someone chooses", () => {
    expect(Object.keys(GETS_PREVIEW_HINT).sort()).toEqual([...RUNNER_COMMANDS].sort());
  });
});
