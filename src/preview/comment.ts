/**
 * The one comment a preview posts on the PR (#96), in fixed words. The only values that come from outside the sentences are
 * names the private config validated (screen and area names), package names that passed the npm-name pattern, links the
 * launcher built itself, and a short SHA. Nothing a PR, a run or a tool printed is copied in (ADR 0003).
 */

export interface ScreenshotLink {
  name: string;
  /** A link the launcher built to the committed image. */
  url: string;
}

export type ScreenshotsResult =
  | { kind: "shown"; shots: ScreenshotLink[] }
  /** The web part didn't produce them, so the comment says so and which stage failed. */
  | { kind: "missing"; why: "export" | "browser" | "upload" | "time" };

export type PhoneResult =
  /** The project has no `phone` block: screenshots only. */
  | { kind: "off" }
  | { kind: "published"; branch: string; link: string }
  | { kind: "new-build"; causes: string[] }
  /** The fingerprints couldn't be compared, or publishing failed: nothing was published. */
  | { kind: "not-published"; why: "no-fingerprint" | "no-token" | "failed" | "time" };

export interface PreviewReport {
  sha: string;
  screenshots: ScreenshotsResult;
  phone: PhoneResult;
  /** Names of the configured native areas the PR touches. */
  areas: string[];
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
  failed: "publishing the update failed; the launcher's log has the details",
  time: "the preview ran out of time",
};

/** Words that are shown for a name; the config already limited names to letters, digits, space, `-` and `_`. */
const list = (names: readonly string[]): string => names.join(", ");

export function previewComment(report: PreviewReport): string {
  const { screenshots, phone, areas } = report;
  const lines: string[] = ["## 👀 Read this first", ""];

  // What a person needs first: is a phone check needed?
  if (areas.length > 0) {
    lines.push(`**📱 Please check this on a phone.** This PR touches ${areas.length === 1 ? "an area" : "areas"} that only a real phone can check: ${list(areas)}.`);
  } else {
    lines.push("**✅ Screenshots and tests are enough.** This PR touches no area that needs a real phone.");
  }
  lines.push("");

  switch (phone.kind) {
    case "off":
      break;
    case "published":
      lines.push(`**📲 Phone update.** One update was published to the branch \`${phone.branch}\`. Open it in the dev app: ${phone.link}`, "");
      break;
    case "new-build":
      lines.push(
        `**🔨 A new build is needed.** The native parts changed (${list(phone.causes)}), so the dev app on the phone can't run this PR as an update. Nothing was published and no build was started: you decide whether to make one.`,
        "",
      );
      break;
    case "not-published":
      lines.push(`**📲 No phone update.** Nothing was published: ${WHY_NOT_PUBLISHED[phone.why]}.`, "");
      break;
  }

  lines.push("---", "", `## 🖼️ Web screenshots (\`${report.sha.slice(0, 7)}\`)`, "");
  if (screenshots.kind === "missing") {
    lines.push(`No screenshots: ${WHY_SCREENSHOTS[screenshots.why]}.`);
  } else {
    for (const shot of screenshots.shots) lines.push(`**${shot.name}** ([open](${shot.url}))`, "", `![${shot.name}](${shot.url})`, "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
