import { describe, expect, it } from "vitest";
import { previewComment, type PreviewReport } from "./comment.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const base: PreviewReport = {
  sha: SHA,
  screenshots: { kind: "shown", shots: [{ name: "Home", url: "https://github.com/acme/widgets/blob/krispy-previews/pr-7/x/Home.png?raw=1" }] },
  phone: { kind: "off" },
  areas: [],
};

describe("previewComment", () => {
  it("opens with the section for a person and says screenshots and tests are enough when no area is touched", () => {
    const text = previewComment(base);
    expect(text.startsWith("## 👀 Read this first")).toBe(true);
    expect(text).toContain("Screenshots and tests are enough");
    expect(text).not.toContain("check this on a phone");
  });

  it("never says screenshots are enough when there are none, or when a new build is needed", () => {
    const noShots = previewComment({ ...base, screenshots: { kind: "missing", why: "export" } });
    expect(noShots).not.toContain("Screenshots and tests are enough");
    expect(noShots).toContain("Not checked in full");
    expect(noShots).toContain("there are no screenshots");
    const newBuild = previewComment({ ...base, phone: { kind: "new-build", causes: ["react-native-maps"] } });
    expect(newBuild).not.toContain("Screenshots and tests are enough");
    expect(newBuild).toContain("a new build is needed");
    const notPublished = previewComment({ ...base, phone: { kind: "not-published", why: "failed" } });
    expect(notPublished).not.toContain("Screenshots and tests are enough");
  });

  it("says why a runtime-version policy publishes nothing", () => {
    expect(previewComment({ ...base, phone: { kind: "not-published", why: "runtime-policy" } })).toContain("runtime version is a policy");
  });

  it("asks for a phone check and names every touched area", () => {
    const text = previewComment({ ...base, areas: ["Maps", "Payments"] });
    expect(text).toContain("Please check this on a phone");
    expect(text).toContain("Maps, Payments");
    expect(text).not.toContain("Screenshots and tests are enough");
  });

  it("links one image per screen, with a plain link beside it", () => {
    const text = previewComment({ ...base, screenshots: { kind: "shown", shots: [{ name: "Home", url: "https://x.example/h.png" }, { name: "Settings", url: "https://x.example/s.png" }] } });
    expect(text).toContain("![Home](https://x.example/h.png)");
    expect(text).toContain("![Settings](https://x.example/s.png)");
    expect(text).toContain("([open](https://x.example/h.png))");
  });

  it("labels a screen the plan named, and leaves a comment without any as it was (#98)", () => {
    const shots = [{ name: "Profile", url: "https://x.example/p.png", fromPlan: true as const }];
    const text = previewComment({ ...base, screenshots: { kind: "shown", shots, extraFailed: false } });
    expect(text).toContain("![Profile (named by the plan)](https://x.example/p.png)");
    expect(text).toContain("Screenshots and tests are enough");
    expect(previewComment({ ...base, plan: { malformed: false, overLimit: false } })).toBe(previewComment(base));
  });

  it.each([
    ["weren't in the right form", { ...base, plan: { malformed: true, overLimit: false } }],
    ["more than 5 extra screens", { ...base, plan: { malformed: false, overLimit: true } }],
    ["couldn't be taken", { ...base, screenshots: { kind: "shown" as const, shots: [], extraFailed: true } }],
  ])("says that screens %s, and doesn't call the screenshots enough", (words, report) => {
    const text = previewComment(report);
    expect(text).toContain(words);
    expect(text).toContain("Not checked in full");
    expect(text).not.toContain("Screenshots and tests are enough");
  });

  it("says which stage failed when there are no screenshots", () => {
    expect(previewComment({ ...base, screenshots: { kind: "missing", why: "export" } })).toContain("No screenshots: the web build couldn't be made.");
  });

  it("gives the update's branch and link when one was published", () => {
    const text = previewComment({ ...base, phone: { kind: "published", branch: "pr-7", link: "https://expo.dev/accounts/acme/projects/widgets/updates/g" } });
    expect(text).toContain("`pr-7`");
    expect(text).toContain("https://expo.dev/accounts/acme/projects/widgets/updates/g");
  });

  it("says a new build is needed, names the cause, and that nothing was published or started", () => {
    const text = previewComment({ ...base, phone: { kind: "new-build", causes: ["react-native-maps"] } });
    expect(text).toContain("A new build is needed");
    expect(text).toContain("react-native-maps");
    expect(text).toContain("Nothing was published and no build was started");
    expect(text).not.toContain("Open it in the dev app");
  });

  it("says nothing was published when the fingerprints couldn't be compared", () => {
    const text = previewComment({ ...base, phone: { kind: "not-published", why: "no-fingerprint" } });
    expect(text).toContain("Nothing was published");
    expect(text).toContain("couldn't compare");
  });
});
