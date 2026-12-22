// Run by `pnpm build`: writes dist/version.json with the commit that was built (#129), so the launcher can log it
// without calling git at run time. Outside a git clone the commit is null and the build still works.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

let version = { commit: null, dirty: false };
try {
  version = { commit: git("rev-parse", "HEAD"), dirty: git("status", "--porcelain") !== "" };
} catch {
  // Not a clone, or git isn't there.
}

mkdirSync(new URL("../dist/", import.meta.url), { recursive: true });
writeFileSync(new URL("../dist/version.json", import.meta.url), `${JSON.stringify(version)}\n`);
