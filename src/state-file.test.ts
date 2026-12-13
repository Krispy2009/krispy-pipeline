import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeStateFile } from "./state-file.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "krispy-state-file-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("writeStateFile", () => {
  it("writes the text, creating the directory, with no temp file left and owner-only permissions", async () => {
    const file = join(dir, "nested", "state.json");
    await writeStateFile(file, "one\n");
    expect(await readFile(file, "utf8")).toBe("one\n");
    expect(await readdir(join(dir, "nested"))).toEqual(["state.json"]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("replaces what was there, whole", async () => {
    const file = join(dir, "state.json");
    await writeStateFile(file, "a long first version of the file\n");
    await writeStateFile(file, "two\n");
    expect(await readFile(file, "utf8")).toBe("two\n");
  });

  it("creates the directory with the mode it is given", async () => {
    await writeStateFile(join(dir, "private", "state.json"), "x", { dirMode: 0o700 });
    expect((await stat(join(dir, "private"))).mode & 0o777).toBe(0o700);
  });

  it("a write that can't replace the file says so and leaves no temp file behind", async () => {
    const file = join(dir, "state.json");
    // A directory where the file goes: the rename can't replace it.
    await mkdir(file);
    await expect(writeStateFile(file, "x")).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["state.json"]);
  });

  it("a directory that can't be made is an error, and the other files are as they were", async () => {
    const kept = join(dir, "state.json");
    await writeStateFile(kept, "kept\n");
    await writeFile(join(dir, "marker"), "");
    await expect(writeStateFile(join(dir, "marker", "inside.json"), "x")).rejects.toThrow();
    expect(await readFile(kept, "utf8")).toBe("kept\n");
    expect((await readdir(dir)).sort()).toEqual(["marker", "state.json"]);
  });
});
