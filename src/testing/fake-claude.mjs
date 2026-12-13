#!/usr/bin/env node
// A stand-in for the `claude` executable, for tests of LocalRunner. It makes no model calls and touches no network.
//
// FAKE_CLAUDE_SCENARIO: path to a JSON file describing what to do. A scenario with `byPrompt` is a table from the exact
// prompt (the `-p` argument, e.g. "/pickup 7") to a scenario of the shape below, so one file can script a whole ticket:
//   git:           git commands run first, in order, each a list of arguments (["switch", "-c", "x"])
//   events:        objects printed to stdout, one JSON line each (a stream-json run)
//   exitCode:      exit code (default 0)
//   hang:          keep running after the events, until killed
//   spawnChild:    start a grandchild in the same process group that outlives this process unless the group is killed
//   ignoreSigterm: ignore SIGTERM, so only SIGKILL stops it
//   stderr:        text for stderr
//   printToken:    write GH_TOKEN to stderr, to test that the runner redacts it
// FAKE_CLAUDE_RECORD: path the script writes what it saw to (argv, cwd, branch, head, a hash of GH_TOKEN, env names).
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const file = JSON.parse(readFileSync(process.env.FAKE_CLAUDE_SCENARIO, "utf8"));
const prompt = process.argv[process.argv.indexOf("-p") + 1];
const scenario = file.byPrompt ? (file.byPrompt[prompt] ?? { exitCode: 3, stderr: `no scenario for prompt ${prompt}` }) : file;
const recordPath = process.env.FAKE_CLAUDE_RECORD;

function git(...args) {
  try {
    return execFileSync("git", args, { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

const token = process.env.GH_TOKEN;
const record = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  branch: git("rev-parse", "--abbrev-ref", "HEAD"),
  head: git("rev-parse", "HEAD"),
  upstream: git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"),
  hasToken: token !== undefined,
  tokenSha256: token === undefined ? null : createHash("sha256").update(token).digest("hex"),
  tokenVars: Object.keys(process.env).filter((name) => /^(GH|GITHUB)_/.test(name)).sort(),
  pid: process.pid,
  childPid: null,
};
const save = () => recordPath && writeFileSync(recordPath, JSON.stringify(record));
save();

if (scenario.ignoreSigterm) process.on("SIGTERM", () => {});

if (scenario.spawnChild) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  record.childPid = child.pid;
  save();
}

for (const args of scenario.git ?? []) execFileSync("git", args, { stdio: "ignore" });
if (scenario.stderr) process.stderr.write(scenario.stderr);
if (scenario.printToken && token) process.stderr.write(`token is ${token}\n`);
for (const event of scenario.events ?? []) process.stdout.write(`${JSON.stringify(event)}\n`);

if (scenario.hang) {
  setInterval(() => {}, 1000);
} else {
  process.exit(scenario.exitCode ?? 0);
}
