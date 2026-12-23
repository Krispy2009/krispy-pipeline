import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Exec } from "./exec.js";
import { resolveInside, startStaticServer, takeScreenshots } from "./screenshots.js";

let dir: string;
let root: string;
let outDir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "krispy-shots-"));
  root = join(dir, "dist");
  outDir = join(dir, "out");
  mkdirSync(join(root, "assets"), { recursive: true });
  mkdirSync(outDir);
  writeFileSync(join(root, "index.html"), "<h1>home</h1>");
  writeFileSync(join(root, "assets", "app.js"), "1");
  writeFileSync(join(dir, "secret.txt"), "outside");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("resolveInside", () => {
  it("finds a file under the root", async () => {
    expect(await resolveInside(root, "/assets/app.js")).toMatch(/assets\/app\.js$/);
  });

  it.each([["a .. path", "/../secret.txt"], ["an encoded one", "/%2e%2e/secret.txt"], ["a backslash", "/..\\secret.txt"], ["a null byte", "/a%00b"], ["a folder", "/assets"], ["a missing file", "/nope.js"]])(
    "refuses %s",
    async (_name, path) => {
      expect(await resolveInside(root, path)).toBeUndefined();
    },
  );

  it("refuses a link that leads out of the root", async () => {
    symlinkSync(join(dir, "secret.txt"), join(root, "link.txt"));
    expect(await resolveInside(root, "/link.txt")).toBeUndefined();
  });
});

describe("startStaticServer", () => {
  it("answers a route with its own page: <route>.html, then <route>/index.html", async () => {
    writeFileSync(join(root, "settings.html"), "<h1>settings</h1>");
    mkdirSync(join(root, "profile"));
    writeFileSync(join(root, "profile", "index.html"), "<h1>profile</h1>");
    const server = await startStaticServer(root);
    try {
      expect(await (await fetch(`${server.origin}/settings`)).text()).toBe("<h1>settings</h1>");
      expect(await (await fetch(`${server.origin}/profile`)).text()).toBe("<h1>profile</h1>");
      expect(await (await fetch(`${server.origin}/profile/`)).text()).toBe("<h1>profile</h1>");
      expect(await (await fetch(`${server.origin}/other`)).text()).toBe("<h1>home</h1>");
    } finally {
      await server.close();
    }
  });

  it("serves files and falls back to index.html, on the loopback address only", async () => {
    const server = await startStaticServer(root);
    try {
      expect(server.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const js = await fetch(`${server.origin}/assets/app.js`);
      expect(js.headers.get("content-type")).toContain("javascript");
      expect(await (await fetch(`${server.origin}/settings`)).text()).toBe("<h1>home</h1>");
      // A path that leaves the root answers the app, never the file outside.
      expect(await (await fetch(`${server.origin}/%2e%2e/secret.txt`)).text()).toBe("<h1>home</h1>");
      expect((await fetch(server.origin, { method: "POST" })).status).toBe(405);
    } finally {
      await server.close();
    }
  });
});

describe("takeScreenshots", () => {
  const screens = [{ name: "Home", path: "/" }, { name: "Settings", path: "/settings" }];
  const viewport = { width: 390, height: 844 };
  const signal = new AbortController().signal;
  const base = { chromium: "/usr/bin/chromium", screens, viewport, env: { PATH: "/usr/bin" }, signal, now: () => 0, deadline: 60_000, profileDir: "/tmp/scratch/chromium-profile" };

  /** A browser that loads the page it is given, so the test shows the page was really served, and writes the PNG. */
  const browser = (calls: string[][]): Exec => async (_bin, args) => {
    calls.push([...args]);
    const url = args.at(-1) ?? "";
    const page = await (await fetch(url)).text();
    const file = (args.find((arg) => arg.startsWith("--screenshot=")) ?? "").slice("--screenshot=".length);
    writeFileSync(file, page.length > 0 ? "png" : "");
    return { code: 0, stdout: "", stderr: "" };
  };

  it("takes one screenshot per screen, in order, from the served export", async () => {
    const calls: string[][] = [];
    const result = await takeScreenshots({ ...base, exec: browser(calls), root, outDir });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.shots.map((shot) => shot.name)).toEqual(["Home", "Settings"]);
    expect(result.shots.map((shot) => shot.file)).toEqual([join(outDir, "1.png"), join(outDir, "2.png")]);
    expect(calls[0]).toContain("--window-size=390,844");
    expect(calls[1]?.at(-1)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/settings$/);
  });

  it("starts the browser with its own fresh profile folder, never the default one", async () => {
    const calls: string[][] = [];
    await takeScreenshots({ ...base, exec: browser(calls), root, outDir });
    for (const call of calls) expect(call).toContain("--user-data-dir=/tmp/scratch/chromium-profile");
  });

  it("fails as an export problem, without starting a browser, when the export has no index.html", async () => {
    const calls: string[][] = [];
    rmSync(join(root, "index.html"));
    expect(await takeScreenshots({ ...base, exec: browser(calls), root, outDir })).toEqual({ kind: "failed", why: "export" });
    expect(await takeScreenshots({ ...base, exec: browser(calls), root: join(dir, "missing"), outDir })).toEqual({ kind: "failed", why: "export" });
    expect(calls).toHaveLength(0);
  });

  it("fails the whole set when one screen can't be taken", async () => {
    let n = 0;
    const exec: Exec = async () => ({ code: ++n === 1 ? 0 : 1, stdout: "", stderr: "" });
    writeFileSync(join(outDir, "1.png"), "png");
    expect(await takeScreenshots({ ...base, exec, root, outDir })).toEqual({ kind: "failed", why: "browser" });
  });

  const extraScreens = [{ name: "Profile", path: "/profile" }, { name: "About", path: "/about" }];

  it("takes the plan's screens after the configured ones, numbered on", async () => {
    const result = await takeScreenshots({ ...base, exec: browser([]), root, outDir, extraScreens });
    expect(result).toMatchObject({ kind: "ok", extraFailed: false });
    if (result.kind !== "ok") return;
    expect(result.shots.map((shot) => [shot.name, shot.fromPlan ?? false])).toEqual([["Home", false], ["Settings", false], ["Profile", true], ["About", true]]);
    expect(result.shots.at(-1)?.file).toBe(join(outDir, "4.png"));
  });

  it("leaves out an extra screen that fails and takes the rest", async () => {
    const ok = browser([]);
    const exec: Exec = async (bin, args, o) => (args.at(-1)?.endsWith("/profile") === true ? { code: 1, stdout: "", stderr: "" } : ok(bin, args, o));
    const result = await takeScreenshots({ ...base, exec, root, outDir, extraScreens });
    expect(result).toMatchObject({ kind: "ok", extraFailed: true });
    if (result.kind === "ok") expect(result.shots.map((shot) => shot.name)).toEqual(["Home", "Settings", "About"]);
  });

  it("gives an extra screen at most a minute, and skips the others after a timeout", async () => {
    const ok = browser([]);
    const limits: number[] = [];
    const exec: Exec = async (bin, args, o) => {
      limits.push(o.timeoutMs);
      return args.at(-1)?.endsWith("/profile") === true ? { code: null, stdout: "", stderr: "", stopped: "timeout" } : ok(bin, args, o);
    };
    const result = await takeScreenshots({ ...base, deadline: 600_000, exec, root, outDir, extraScreens });
    expect(result).toMatchObject({ kind: "ok", extraFailed: true });
    expect(limits).toEqual([600_000, 600_000, 60_000]);
  });

  it("fails when the browser exits cleanly but wrote no image", async () => {
    const exec: Exec = async () => ({ code: 0, stdout: "", stderr: "" });
    expect(await takeScreenshots({ ...base, exec, root, outDir })).toEqual({ kind: "failed", why: "browser" });
  });

  it("fails on time, before and during", async () => {
    const calls: string[][] = [];
    expect(await takeScreenshots({ ...base, exec: browser(calls), root, outDir, deadline: 0 })).toEqual({ kind: "failed", why: "time" });
    expect(calls).toHaveLength(0);
    const exec: Exec = async () => ({ code: null, stdout: "", stderr: "", stopped: "timeout" });
    expect(await takeScreenshots({ ...base, exec, root, outDir })).toEqual({ kind: "failed", why: "time" });
  });
});
