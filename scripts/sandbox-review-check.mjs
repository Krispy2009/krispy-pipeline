#!/usr/bin/env node
// Smoke check for headless reviews (#43). Run it by hand, never in CI (ADR 0006).
//
//   pnpm build && node scripts/sandbox-review-check.mjs <owner/repo> <pr> <clone dir>
//
// It runs `claude -p "/review-pr <pr>"` in <clone dir> with the flags the local runner passes: the deny list for a
// review run and the example config's allowedTools. Then it reports the verdict, whether a new verdict review landed
// on the PR, and every command the run was refused. Use a throwaway repo you own: the run posts a real review.
//
// The token comes from the `gh` keyring, as in the runner, and goes only into the child's environment. It is never an
// argument, never read from a file and never printed. The script writes nothing to disk. The output names the repo, so
// keep it out of the repo (ADR 0002).
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const load = (path) => import(`${root}/dist/${path}`).catch(() => {
  console.error("Run `pnpm build` first: dist/ is missing.");
  process.exit(2);
});

const [repo, prArg, cloneArg] = process.argv.slice(2);
if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "") || !/^\d+$/.test(prArg ?? "") || cloneArg === undefined) {
  console.error("Usage: node scripts/sandbox-review-check.mjs <owner/repo> <pr> <clone dir>");
  process.exit(2);
}
const pr = Number(prArg);
const clone = resolve(cloneArg);

const { deniedToolsFor, validateAllowedTools } = await load("runners/local.js");
const { originMatches } = await load("runners/worktree.js");
const { GhCliTokenProvider, scrubbedEnv } = await load("github/token.js");
const { redact, stripControl } = await load("github/errors.js");

const allowedTools = parse(readFileSync(`${root}/config/project.example.yaml`, "utf8")).allowedTools;
validateAllowedTools(allowedTools);

const git = (...args) => execFileSync("git", ["-C", clone, ...args], { encoding: "utf8" }).trim();
if (!originMatches(git("remote", "get-url", "origin"), repo)) {
  console.error(`The clone's origin isn't ${repo}. Refusing to run.`);
  process.exit(2);
}
try {
  git("check-ignore", "-q", ".krispy/review-0.json");
} catch {
  console.error("The clone doesn't ignore `.krispy/`, where the reviewer writes its payload. Add `.krispy/` to .git/info/exclude and run again.");
  process.exit(2);
}

const token = await new GhCliTokenProvider().getToken();
const clean = (text) => stripControl(redact(String(text), [token]));

async function github(path) {
  const res = await fetch(`https://api.github.com/${path}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "sandbox-review-check" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${path}`);
  return res.json();
}
const verdictsFor = async (sha) => {
  const reviews = await github(`repos/${repo}/pulls/${pr}/reviews?per_page=100`);
  return reviews.filter((r) => new RegExp(`^<!-- krispy:verdict=(approve|changes) sha=${sha} -->$`, "m").test(r.body ?? ""));
};

const head = (await github(`repos/${repo}/pulls/${pr}`)).head.sha;
const before = (await verdictsFor(head)).length;

const args = [
  "-p", `/review-pr ${pr}`,
  "--output-format", "stream-json", "--verbose",
  "--permission-mode", "dontAsk", "--permission-prompts", "none",
  "--disallowedTools", ...deniedToolsFor("review"),
  "--allowedTools", ...allowedTools.map((rule) => rule.trim()),
];
const child = spawn("claude", args, { cwd: clone, env: { ...scrubbedEnv(process.env), GH_TOKEN: token }, stdio: ["ignore", "pipe", "pipe"] });
let out = "";
child.stdout.on("data", (chunk) => (out += chunk));
child.stderr.on("data", () => undefined);
const code = await new Promise((done) => child.on("close", done));

let result;
for (const line of out.split("\n")) {
  try {
    const event = JSON.parse(line);
    if (event.type === "result") result = event;
  } catch {
    // Not a JSON line: ignore it.
  }
}

const after = (await verdictsFor(head)).length;
const denials = (result?.permission_denials ?? []).map((d) => clean(d.tool_input?.command ?? d.tool_name).slice(0, 200));
const verdict = /krispy:verdict=(approve|changes)/.exec(result?.result ?? "")?.[1] ?? "none";
const posted = after > before;

console.log(`claude exited ${code}; head ${head.slice(0, 7)}`);
console.log(`verdict (from the reply): ${verdict}`);
console.log(`verdict review posted on GitHub: ${posted ? "yes" : "NO"} (${before} -> ${after} for this head)`);
console.log(`refused commands: ${denials.length}`);
for (const d of denials) console.log(`  - ${d}`);
console.log(`cost: ${result?.total_cost_usd ?? "unknown"} USD`);
process.exit(posted && denials.length === 0 && code === 0 ? 0 : 1);
