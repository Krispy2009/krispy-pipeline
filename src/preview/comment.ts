/**
 * The one comment a preview posts on the PR (#96), in fixed words. The only values that come from outside the sentences are
 * names the private config validated (screen and area names), screen names from an approved plan that passed the same check
 * (#98), package names that passed the npm-name pattern, links the launcher built itself, and a short SHA. Nothing else a
 * PR, a run or a tool printed is copied in (ADR 0003).
 */

import { MAX_PLAN_SCREENS } from "./plan-screens.js";
import type { PhonePlatform } from "./schema.js";

export interface ScreenshotLink {
  name: string;
  /** A link the launcher built to the committed image. */
  url: string;
  /** The approved plan named this screen (#98). */
  fromPlan?: true;
}

export type ScreenshotsResult =
  /** `extraFailed`: a screen the plan named couldn't be taken (#98). */
  | { kind: "shown"; shots: ScreenshotLink[]; extraFailed?: boolean }
  /** The web part didn't produce them, so the comment says so and which stage failed. */
  | { kind: "missing"; why: "export" | "browser" | "upload" | "time" };

export type PhoneResult =
  | { kind: "published"; branch: string; link: string }
  | { kind: "new-build"; causes: string[] }
  /** The fingerprints couldn't be compared, or publishing failed: nothing was published. */
  | { kind: "not-published"; why: "no-fingerprint" | "no-token" | "runtime-policy" | "failed" | "time" };

export interface PhoneReport {
  platform: PhonePlatform;
  result: PhoneResult;
}

export interface PreviewReport {
  sha: string;
  screenshots: ScreenshotsResult;
  /** One per configured phone type (#99), in config order. Empty for a project with no `phone` block: screenshots only. */
  phones: PhoneReport[];
  /** Names of the configured native areas the PR touches. */
  areas: string[];
  /** What was wrong with the plan's list of extra screens (#98). */
  plan?: { malformed: boolean; overLimit: boolean };
}

const WHY_SCREENSHOTS: Record<Extract<ScreenshotsResult, { kind: "missing" }>["why"], string> = {
  export: "the web build couldn't be made",
  browser: "the browser couldn't take them",
  upload: "they couldn't be saved for the PR",
  time: "the preview ran out of time",
};

const WHY_NOT_PUBLISHED: Record<Extract<PhoneResult, { kind: "not-published" }>["why"], string> = {
  "no-fingerprint": "the launcher couldn't compare this PR's native fingerprint with the one saved for the dev build, so it can't tell whether an update would run",
  "no-token": "the launcher couldn't read the Expo token from the keyring",
  "runtime-policy": "the app's runtime version is a policy (such as a fingerprint), which the launcher can't work out outside the project, so it publishes nothing; set a plain runtime version to get updates",
  failed: "publishing the update failed; the launcher's log has the details",
  time: "the preview ran out of time",
};

/** Words that are shown for a name; the config already limited names to letters, digits, space, `-` and `_`. */
const list = (names: readonly string[]): string => names.join(", ");

const PLATFORM_LABEL: Record<PhonePlatform, string> = { ios: "iPhone", android: "Android" };

/** One phone type's lines. `label` is set only when there are two, so a single one reads as it always did. */
function phoneLine(phone: PhoneResult, label: string | undefined): string {
  const named = label === undefined ? "" : `${label} `;
  const forIt = label === undefined ? "" : ` for ${label}`;
  switch (phone.kind) {
    case "published":
      return `**📲 ${label ?? "Phone"} update.** One update was published to the branch \`${phone.branch}\`. Open it in the ${named}dev app: ${phone.link}`;
    case "new-build":
      return `**🔨 A new ${named}build is needed.** The native parts changed (${list(phone.causes)}), so the dev app on the ${label ?? "phone"} can't run this PR as an update. Nothing was published${forIt} and no build was started: you decide whether to make one.`;
    case "not-published":
      return `**📲 No ${label ?? "phone"} update.** Nothing was published${forIt}: ${WHY_NOT_PUBLISHED[phone.why]}.`;
  }
}

export function previewComment(report: PreviewReport): string {
  const { screenshots, phones, areas } = report;
  const labelOf = (platform: PhonePlatform): string | undefined => (phones.length > 1 ? PLATFORM_LABEL[platform] : undefined);
  const notes: string[] = [];
  if (report.plan?.malformed === true) notes.push("Some of the plan's extra screens weren't in the right form, so they were left out.");
  if (report.plan?.overLimit === true) notes.push(`The plan named more than ${MAX_PLAN_SCREENS} extra screens; only the first ${MAX_PLAN_SCREENS} were used.`);
  if (screenshots.kind === "shown" && screenshots.extraFailed === true) notes.push("A screen the plan named couldn't be taken.");
  const lines: string[] = ["## 👀 Read this first", ""];

  // What a person needs first: is a phone check needed?
  if (areas.length > 0) {
    lines.push(`**📱 Please check this on a phone.** This PR touches ${areas.length === 1 ? "an area" : "areas"} that only a real phone can check: ${list(areas)}.`);
  } else {
    // "Enough" only when the screenshots are shown and the phone part found no native change: a check that couldn't run isn't a pass.
    const missing: string[] = [];
    if (screenshots.kind === "missing") missing.push("there are no screenshots");
    if (notes.length > 0) missing.push("not every screen the plan named is shown");
    for (const { platform, result } of phones) {
      const label = labelOf(platform);
      if (result.kind === "new-build") missing.push(`a new ${label === undefined ? "" : `${label} `}build is needed`);
      if (result.kind === "not-published") missing.push(`the ${label === undefined ? "" : `${label} `}phone update couldn't be checked or published`);
    }
    if (missing.length === 0) {
      lines.push("**✅ Screenshots and tests are enough.** This PR touches no area that needs a real phone.");
    } else {
      lines.push(`**⚠️ Not checked in full.** This PR touches no configured area that needs a real phone, but ${missing.join(" and ")}. See below.`);
    }
  }
  lines.push("");

  for (const { platform, result } of phones) lines.push(phoneLine(result, labelOf(platform)), "");

  lines.push("---", "", `## 🖼️ Web screenshots (\`${report.sha.slice(0, 7)}\`)`, "");
  for (const note of notes) lines.push(note, "");
  if (screenshots.kind === "missing") {
    lines.push(`No screenshots: ${WHY_SCREENSHOTS[screenshots.why]}.`);
  } else {
    for (const shot of screenshots.shots) {
      const label = shot.fromPlan === true ? `${shot.name} (named by the plan)` : shot.name;
      lines.push(`**${label}** ([open](${shot.url}))`, "", `![${label}](${shot.url})`, "");
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
