import { describe, expect, it } from "vitest";
import { parseMarkers } from "../markers.js";
import { MAX_PLAN_SCREENS, planScreens } from "./plan-screens.js";

const configured = [{ name: "Home", path: "/" }, { name: "Settings", path: "/settings" }];
const plan = (...lines: string[]): string =>
  ["## Plan", "", "### 📸 Extra screens", "", ...lines, "", "### ⚖️ Risks", "- Later: `/later`", "", "<!-- krispy:plan id=p7-202612041906 -->"].join("\n");
const entry = (name: string, path: string): string => `- ${name}: \`${path}\``;
const none = { screens: [], malformed: false, overLimit: false };

describe("planScreens", () => {
  it("reads the entries of the section, and nothing past the next heading", () => {
    expect(planScreens(plan(entry("Profile", "/profile"), entry("Edit profile", "/profile/edit")), configured)).toEqual({
      ...none,
      screens: [{ name: "Profile", path: "/profile" }, { name: "Edit profile", path: "/profile/edit" }],
    });
  });

  it("reads a body with CRLF line ends", () => {
    expect(planScreens(plan(entry("Profile", "/profile")).replaceAll("\n", "\r\n"), configured).screens).toHaveLength(1);
  });

  it("finds nothing in a plan without the section, or with it only inside a code fence", () => {
    expect(planScreens("## Plan\n- Profile: `/profile`", configured)).toEqual(none);
    expect(planScreens("```\n### 📸 Extra screens\n- Profile: `/profile`\n```", configured)).toEqual(none);
  });

  it("drops duplicates of a configured screen or of each other, with or without a trailing slash", () => {
    const body = plan(entry("Root", "/"), entry("Prefs", "/settings/"), entry("Profile", "/profile"), entry("Again", "/profile/"));
    expect(planScreens(body, configured)).toEqual({ ...none, screens: [{ name: "Profile", path: "/profile" }] });
  });

  it("keeps the first five new screens and says there were more", () => {
    const lines = [1, 2, 3, 4, 5, 6].map((n) => entry(`S${n}`, `/s${n}`));
    const found = planScreens(plan(...lines), configured);
    expect(MAX_PLAN_SCREENS).toBe(5);
    expect(found.screens.map((screen) => screen.name)).toEqual(["S1", "S2", "S3", "S4", "S5"]);
    expect(found.overLimit).toBe(true);
  });

  it("doesn't count duplicates toward the limit", () => {
    const lines = [entry("Home", "/"), ...[1, 2, 3, 4, 5].map((n) => entry(`S${n}`, `/s${n}`)), entry("S1", "/s1")];
    const found = planScreens(plan(...lines), configured);
    expect(found.screens).toHaveLength(5);
    expect(found.overLimit).toBe(false);
  });

  it.each([
    ["a .. path", entry("Bad", "/a/../b")],
    ["a host", entry("Bad", "//evil.example")],
    ["a full URL", entry("Bad", "https://evil.example/x")],
    ["a query", entry("Bad", "/a?x=1")],
    ["an encoded dot", entry("Bad", "/%2e%2e")],
    ["HTML in the name", entry("<img src=x>", "/a")],
    ["a link in the name", entry("[x](https://evil.example)", "/a")],
    ["a name over 40 characters", entry("n".repeat(41), "/a")],
    ["a path without backticks", "- Bad: /a"],
    ["prose", "Also look at the profile."],
    ["a code fence", "```"],
  ])("skips %s and keeps the valid entry before it", (_what, bad) => {
    const found = planScreens(plan(entry("Profile", "/profile"), bad), configured);
    expect(found.screens).toEqual([{ name: "Profile", path: "/profile" }]);
    expect(found.malformed).toBe(true);
    expect(Object.keys(found)).toEqual(["screens", "malformed", "overLimit"]);
  });

  it("keeps a valid entry that follows a bad one", () => {
    expect(planScreens(plan("- nonsense", entry("Profile", "/profile")), configured).screens).toHaveLength(1);
  });

  it("leaves the plan marker readable", () => {
    expect(parseMarkers(plan(entry("Profile", "/profile")))).toEqual([{ kind: "plan", id: "p7-202612041906" }]);
  });
});
