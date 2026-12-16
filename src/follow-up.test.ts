import { describe, expect, it } from "vitest";
import { followUpBody, followUpMarker, followUpTitle, threadReply } from "./follow-up.js";
import { checkTicket, parseTicket } from "./ticket.js";

const REPO = "acme/widgets";
const threads = [
  { id: "PRRT_a", commentId: 501, url: `https://github.com/${REPO}/pull/30#discussion_r501` },
  { id: "PRRT_b", commentId: 502, url: `https://github.com/${REPO}/pull/30#discussion_r502` },
];

describe("the follow-up ticket (#85)", () => {
  it("passes the ticket check, with one Acceptance item per thread and no blockers", async () => {
    const ticket = parseTicket(followUpBody(REPO, 30, threads));
    expect(ticket.acceptance).toHaveLength(2);
    expect(ticket.acceptance.map((item) => item.checked)).toEqual([false, false]);
    expect(ticket.blockers).toEqual([]);
    expect(await checkTicket(ticket, async () => true)).toEqual({ ok: true });
  });

  it("opens with the plain-words section, and links the PR and every thread", () => {
    const body = followUpBody(REPO, 30, threads);
    expect(body.startsWith("## 👀 Read this first")).toBe(true);
    expect(body).toContain(`https://github.com/${REPO}/pull/30`);
    for (const thread of threads) expect(body).toContain(thread.url);
  });

  it("ends with the marker the search looks for, and carries no trigger label text", () => {
    const body = followUpBody(REPO, 30, threads);
    expect(body.trimEnd().split("\n").at(-1)).toBe(followUpMarker(30));
    expect(followUpMarker(30)).toBe("<!-- krispy:followup pr=30 -->");
    expect(body).not.toContain("agent:build");
  });

  it("says one finding in the singular", () => {
    expect(followUpBody(REPO, 30, [threads[0]!])).toContain("one finding");
  });

  it("names the PR in the title, and the ticket in the reply", () => {
    expect(followUpTitle(30)).toContain("#30");
    expect(threadReply(901)).toMatch(/^🎫 Moved to #901\./);
  });
});
