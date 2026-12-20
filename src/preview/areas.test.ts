import { describe, expect, it } from "vitest";
import { matchesGlob, touchedAreas } from "./areas.js";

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
});

describe("touchedAreas", () => {
  const areas = [
    { name: "Maps", paths: ["src/maps/**"] },
    { name: "Payments", paths: ["src/payments/**", "src/checkout.ts"] },
  ];

  it("names each area a changed file falls in, in config order", () => {
    expect(touchedAreas(areas, ["src/checkout.ts", "src/maps/pin.ts", "README.md"])).toEqual(["Maps", "Payments"]);
  });

  it("is empty when no area is touched", () => {
    expect(touchedAreas(areas, ["src/ui/button.tsx"])).toEqual([]);
  });
});
