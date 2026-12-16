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
//   files:         files written in the working directory after the record is saved, as { path: text } (a path whose
//                  value is null is deleted), for a run that leaves edits behind
//   binary:        files written as raw bytes, as { path: [byte, ...] }
//   read:          paths whose text goes into the record (`contents`, null when missing)
// FAKE_CLAUDE_RECORD: path the script writes what it saw to (argv, cwd, branch, head, a hash of GH_TOKEN, env names, the
// lines of `git status --porcelain -uall` as the run started, and the text of the files named by `read`).
import { execFileSync, spawn } from "node:child_process";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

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

/** Lines of `git status`, not trimmed: the first column of a line can be a space. */
function statusLines() {
  try {
    return execFileSync("git", ["status", "--porcelain", "-uall"], { encoding: "utf8" })
      .split("\n")
      .filter((line) => line !== "");
  } catch {
    return null;
  }
}

function textOf(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

const token = process.env.GH_TOKEN;
const record = {
  status: statusLines(),
  contents: Object.fromEntries((scenario.read ?? []).map((path) => [path, textOf(path)])),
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

for (const [path, text] of Object.entries(scenario.files ?? {})) {
  if (text === null) {
    rmSync(path, { force: true });
    continue;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
for (const [path, bytes] of Object.entries(scenario.binary ?? {})) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.from(bytes));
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
