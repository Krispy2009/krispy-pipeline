import { describe, expect, it } from "vitest";
import { matchesGlob, pathGlob } from "./path-glob.js";

describe("matchesGlob", () => {
  it.each([
    ["src/maps/**", "src/maps/a.ts", true],
    ["src/maps/**", "src/maps/deep/er/a.ts", true],
    ["src/maps/**", "src/maps", false],
    ["src/maps/**", "src/mapsx/a.ts", false],
    ["src/screens/Map*.tsx", "src/screens/MapView.tsx", true],
    ["src/screens/Map*.tsx", "src/screens/sub/MapView.tsx", false],
    ["**/*.native.ts", "a/b/c.native.ts", true],
    ["**/*.native.ts", "c.native.ts", true],
    ["ios/?.plist", "ios/a.plist", true],
    ["ios/?.plist", "ios/ab.plist", false],
    ["app.json", "app.json", true],
    ["app.json", "appxjson", false],
  ])("%s on %s is %s", (glob, path, expected) => {
    expect(matchesGlob([glob], path)).toBe(expected);
  });

  it("matches a file name with a newline in it, so it can't slip past a glob", () => {
    expect(matchesGlob(["src/auth/**"], "src/auth/a\nb.ts")).toBe(true);
    expect(matchesGlob(["**/*.sql"], "db\nx/1.sql")).toBe(true);
  });
});

describe("pathGlob", () => {
  it.each(["/abs/**", "../up", "a/../b", "back\\slash", "", "src/auth/", "./src/auth/**", "src/./auth", "src//auth", "."])("refuses %j", (glob) => {
    expect(pathGlob.safeParse(glob).success).toBe(false);
  });
});
