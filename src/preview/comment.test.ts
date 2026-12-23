import { describe, expect, it } from "vitest";
import { previewComment, type PhoneResult, type PreviewReport } from "./comment.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const base: PreviewReport = {
  sha: SHA,
  screenshots: { kind: "shown", shots: [{ name: "Home", url: "https://github.com/acme/widgets/blob/krispy-previews/pr-7/x/Home.png?raw=1" }] },
  phones: [],
  areas: [],
};

const ios = (result: PhoneResult): PreviewReport["phones"] => [{ platform: "ios", result }];
const published: PhoneResult = { kind: "published", branch: "pr-7", link: "https://expo.dev/ios" };
const newBuild: PhoneResult = { kind: "new-build", causes: ["react-native-maps"] };
const failed: PhoneResult = { kind: "not-published", why: "failed" };
const both = (first: PhoneResult, second: PhoneResult): PreviewReport["phones"] => [
  { platform: "ios", result: first },
  { platform: "android", result: second },
];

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
    const needsBuild = previewComment({ ...base, phones: ios(newBuild) });
    expect(needsBuild).not.toContain("Screenshots and tests are enough");
    expect(needsBuild).toContain("a new build is needed");
    const notPublished = previewComment({ ...base, phones: ios(failed) });
    expect(notPublished).not.toContain("Screenshots and tests are enough");
  });

  it("says why a runtime-version policy publishes nothing", () => {
    expect(previewComment({ ...base, phones: ios({ kind: "not-published", why: "runtime-policy" }) })).toContain("runtime version is a policy");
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
    const text = previewComment({ ...base, phones: ios({ kind: "published", branch: "pr-7", link: "https://expo.dev/accounts/acme/projects/widgets/updates/g" }) });
    expect(text).toContain("`pr-7`");
    expect(text).toContain("https://expo.dev/accounts/acme/projects/widgets/updates/g");
  });

  it("says a new build is needed, names the cause, and that nothing was published or started", () => {
    const text = previewComment({ ...base, phones: ios(newBuild) });
    expect(text).toContain("A new build is needed");
    expect(text).toContain("react-native-maps");
    expect(text).toContain("Nothing was published and no build was started");
    expect(text).not.toContain("Open it in the dev app");
  });

  it("says nothing was published when the fingerprints couldn't be compared", () => {
    const text = previewComment({ ...base, phones: ios({ kind: "not-published", why: "no-fingerprint" }) });
    expect(text).toContain("Nothing was published");
    expect(text).toContain("couldn't compare");
  });

  it.each([
    ["published", published, "**📲 Phone update.** One update was published to the branch `pr-7`. Open it in the dev app: https://expo.dev/ios"],
    [
      "new-build",
      newBuild,
      "**🔨 A new build is needed.** The native parts changed (react-native-maps), so the dev app on the phone can't run this PR as an update. Nothing was published and no build was started: you decide whether to make one.",
    ],
    ["not-published", failed, "**📲 No phone update.** Nothing was published: publishing the update failed; the launcher's log has the details."],
  ])("keeps the exact words for a single platform that is %s (#99)", (_name, result, line) => {
    const text = previewComment({ ...base, phones: ios(result) });
    expect(text.split("\n")).toContain(line);
    expect(text).not.toContain("iPhone");
  });

  it("gives a link for each platform when both were published (#99)", () => {
    const text = previewComment({ ...base, phones: both(published, { kind: "published", branch: "pr-7", link: "https://expo.dev/android" }) });
    expect(text).toContain("**📲 iPhone update.** One update was published to the branch `pr-7`. Open it in the iPhone dev app: https://expo.dev/ios");
    expect(text).toContain("**📲 Android update.** One update was published to the branch `pr-7`. Open it in the Android dev app: https://expo.dev/android");
    expect(text).toContain("Screenshots and tests are enough");
  });

  it("says which platform needs a new build and why, beside the other's link (#99)", () => {
    const text = previewComment({ ...base, phones: both(published, newBuild) });
    expect(text).toContain("https://expo.dev/ios");
    expect(text).toContain("**🔨 A new Android build is needed.** The native parts changed (react-native-maps)");
    expect(text).toContain("Nothing was published for Android and no build was started");
    expect(text).toContain("a new Android build is needed. See below.");
    expect(text).not.toContain("Screenshots and tests are enough");
  });

  it("names both platforms when neither was published (#99)", () => {
    const text = previewComment({ ...base, phones: both(newBuild, failed) });
    expect(text).toContain("a new iPhone build is needed and the Android phone update couldn't be checked or published");
    expect(text).toContain("**📲 No Android update.** Nothing was published for Android: publishing the update failed");
  });
});
