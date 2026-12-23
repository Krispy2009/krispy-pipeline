import { describe, expect, it } from "vitest";
import {
  FINDINGS_MARKER,
  findingsListBody,
  followUpMarker,
  isFindingsList,
  movedComment,
  movedMarker,
  threadReply,
} from "./follow-up.js";

const REPO = "acme/widgets";
const threads = [
  { id: "PRRT_a", commentId: 501, url: `https://github.com/${REPO}/pull/30#discussion_r501` },
  { id: "PRRT_b", commentId: 502, url: `https://github.com/${REPO}/pull/30#discussion_r502` },
];

describe("the rolling list of findings (#176)", () => {
  it("opens with the plain-words section, ends with its marker, and carries no trigger label text", () => {
    const body = findingsListBody();
    expect(body.startsWith("## 👀 Read this first")).toBe(true);
    expect(body.trimEnd().split("\n").at(-1)).toBe(FINDINGS_MARKER);
    expect(body).not.toContain("agent:build");
  });

  it("is told apart by the marker as its last line, not by a mention of it", () => {
    expect(isFindingsList(findingsListBody())).toBe(true);
    expect(isFindingsList(`page\r\n${FINDINGS_MARKER}\r\n\r\n`)).toBe(true);
    expect(isFindingsList(`${FINDINGS_MARKER}\n\n## Acceptance`)).toBe(false);
    expect(isFindingsList(`see ${FINDINGS_MARKER}`)).toBe(false);
    expect(isFindingsList(undefined)).toBe(false);
  });

  it("links the PR and every thread in a PR's comment, in fixed words, and ends with the PR's marker", () => {
    const body = movedComment(REPO, 30, threads);
    expect(body).toContain(`https://github.com/${REPO}/pull/30`);
    for (const thread of threads) expect(body).toContain(`- ${thread.url}`);
    expect(body).toContain("2 findings");
    expect(body.split("\n").at(-1)).toBe(movedMarker(30));
    expect(movedComment(REPO, 30, [threads[0]!])).toContain("one finding");
  });

  it("keeps the old per-PR marker, and names the issue in the reply", () => {
    expect(followUpMarker(30)).toBe("<!-- krispy:followup pr=30 -->");
    expect(threadReply(901)).toMatch(/^🎫 Moved to #901\./);
  });
});
