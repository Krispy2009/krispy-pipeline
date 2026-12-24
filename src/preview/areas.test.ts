import { describe, expect, it } from "vitest";
import { touchedAreas } from "./areas.js";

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
