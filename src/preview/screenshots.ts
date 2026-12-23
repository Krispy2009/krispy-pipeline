import { createServer, type Server } from "node:http";
import { realpath, readFile, stat } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import type { Exec } from "./exec.js";
import type { PreviewConfig } from "./schema.js";

/**
 * Web screenshots for a preview (#96): the exported web build is served from `127.0.0.1` on a free port and the installed
 * Chromium is asked for one screenshot per configured screen (`--headless --screenshot`). No browser is downloaded and no
 * browser library is used; the path of the binary comes from the private config.
 *
 * The page is the PR's own code, so it is treated as untrusted: the server only answers files under the export folder,
 * follows no link out of it, and listens on the loopback address only. The browser runs without the Expo token or any GitHub
 * token in its environment (the caller passes a scrubbed one).
 */

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

export interface StaticServer {
  /** `http://127.0.0.1:<port>` */
  origin: string;
  close(): Promise<void>;
}

/** A file under `root` that `urlPath` names, with no `..` and no link that leads out; else `undefined`. */
export async function resolveInside(root: string, urlPath: string): Promise<string | undefined> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return undefined;
  const base = await realpath(root);
  const candidate = resolve(base, `.${decoded.startsWith("/") ? decoded : `/${decoded}`}`);
  const real = await realpath(candidate).catch(() => undefined);
  if (real === undefined) return undefined;
  const rel = relative(base, real);
  if (rel.startsWith("..") || rel.split(sep).includes("..") || resolve(base, rel) !== real) return undefined;
  const info = await stat(real).catch(() => undefined);
  return info?.isFile() === true ? real : undefined;
}

/** Serves `root` on the loopback address. A path that isn't a file answers with `index.html`, as a single-page app expects. */
export async function startStaticServer(root: string): Promise<StaticServer> {
  const server: Server = createServer((request, response) => {
    void (async () => {
      const path = (request.url ?? "/").split(/[?#]/)[0] ?? "/";
      // Expo Router's static export writes one HTML file per route: `/settings` is `settings.html` or `settings/index.html`.
      const trimmed = path.replace(/\/+$/, "");
      const file =
        (await resolveInside(root, path)) ??
        (trimmed === "" ? undefined : await resolveInside(root, `${trimmed}.html`)) ??
        (await resolveInside(root, `${trimmed}/index.html`)) ??
        (await resolveInside(root, "/index.html"));
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405).end();
        return;
      }
      if (file === undefined) {
        response.writeHead(404).end();
        return;
      }
      const body = await readFile(file);
      response.writeHead(200, { "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream", "content-length": body.length });
      response.end(request.method === "HEAD" ? undefined : body);
    })().catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the preview server has no port");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

export interface Screenshot {
  name: string;
  /** The PNG's path in `outDir`: `<index>.png`, never named from config text. */
  file: string;
  /** The plan named this screen (#98), not the config. */
  fromPlan?: true;
}

/** The longest one of the plan's screens may take, so it can't use up the time the phone update needs. */
export const EXTRA_SCREEN_MS = 60_000;

export interface TakeOptions {
  exec: Exec;
  chromium: string;
  /** The export folder (`web.outputDir` in the PR's worktree). */
  root: string;
  /** Where the PNGs are written. */
  outDir: string;
  /** A fresh folder for the browser's profile, so it never uses the launcher user's own profile or one left by another PR. */
  profileDir: string;
  screens: PreviewConfig["web"]["screens"];
  /** The plan's extra screens (#98), taken after the configured ones. One that fails is left out, not the whole set. */
  extraScreens?: PreviewConfig["web"]["screens"];
  viewport: PreviewConfig["web"]["viewport"];
  /** A scrubbed environment: no token of any kind. */
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  /** Milliseconds left for all the screenshots together. */
  deadline: number;
  now: () => number;
}

export type TakeResult =
  /** `extraFailed`: a screen the plan named isn't among the shots. */
  { kind: "ok"; shots: Screenshot[]; extraFailed: boolean } | { kind: "failed"; why: "export" | "browser" | "time" };

/**
 * One screenshot per screen, or the stage that failed. A configured screen that can't be taken fails the whole set: a half
 * set misleads. One of the plan's extra screens (#98) is left out and reported instead, and after one has timed out the
 * rest of them are skipped.
 */
export async function takeScreenshots(options: TakeOptions): Promise<TakeResult> {
  // An export with no `index.html` would be answered with an error page, which the browser would photograph as the screen.
  if ((await resolveInside(options.root, "/index.html").catch(() => undefined)) === undefined) return { kind: "failed", why: "export" };
  const server = await startStaticServer(options.root);
  try {
    const shots: Screenshot[] = [];
    const take = async (screen: { name: string; path: string }, number: number, limit: number): Promise<Screenshot | "browser" | "time"> => {
      const left = options.deadline - options.now();
      if (left <= 0) return "time";
      const file = join(options.outDir, `${number}.png`);
      const result = await options.exec(
        options.chromium,
        [
          "--headless",
          "--disable-gpu",
          "--hide-scrollbars",
          "--no-first-run",
          `--user-data-dir=${options.profileDir}`,
          `--window-size=${options.viewport.width},${options.viewport.height}`,
          "--virtual-time-budget=8000",
          `--screenshot=${file}`,
          `${server.origin}${screen.path}`,
        ],
        { cwd: options.outDir, env: options.env, timeoutMs: Math.min(left, limit), signal: options.signal },
      );
      if (result.stopped === "timeout") return "time";
      if (result.stopped !== undefined || result.code !== 0) return "browser";
      if (!(await stat(file).then((info) => info.isFile() && info.size > 0, () => false))) return "browser";
      return { name: screen.name, file };
    };
    for (const [index, screen] of options.screens.entries()) {
      const shot = await take(screen, index + 1, Number.POSITIVE_INFINITY);
      if (typeof shot === "string") return { kind: "failed", why: shot };
      shots.push(shot);
    }
    let extraFailed = false;
    for (const [index, screen] of (options.extraScreens ?? []).entries()) {
      const shot = await take(screen, options.screens.length + index + 1, EXTRA_SCREEN_MS);
      if (typeof shot !== "string") {
        shots.push({ ...shot, fromPlan: true });
        continue;
      }
      extraFailed = true;
      if (shot === "time") break;
    }
    return { kind: "ok", shots, extraFailed };
  } finally {
    await server.close();
  }
}
