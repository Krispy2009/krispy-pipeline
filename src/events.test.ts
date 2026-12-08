import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bodyHash,
  checksCompletedEventId,
  commentEventId,
  headEventId,
  issueEditedEventId,
  LauncherEvent,
  labelledEventId,
  reactionEventId,
} from "./events.js";
import { createPollingSource } from "./sources/polling.js";
import { describeEventSourceContract } from "./testing/event-source-contract.js";
import {
  FakeGitHub,
  ghComment,
  ghIssue,
  ghPull,
  ghSuite,
  labeledEvent,
  SHA_A,
  SHA_B,
} from "./testing/fake-github.js";

const REPO = "acme/widgets";
const T1 = "2026-11-22T05:00:00Z";

const valid = {
  labelled: {
    type: "labelled",
    repo: REPO,
    id: labelledEventId(7, "agent:build", T1),
    issue: 7,
    label: "agent:build",
    actorId: 101,
    labelledAt: T1,
  },
  comment: {
    type: "comment",
    repo: REPO,
    id: commentEventId(900, T1),
    issue: 7,
    commentId: 900,
    authorId: 101,
    body: "/approve",
    updatedAt: T1,
  },
  "issue-edited": {
    type: "issue-edited",
    repo: REPO,
    id: issueEditedEventId(7, bodyHash("body")),
    issue: 7,
    authorId: 101,
    bodyHash: bodyHash("body"),
  },
  "pr-head-changed": { type: "pr-head-changed", repo: REPO, id: headEventId(12, SHA_A), pr: 12, sha: SHA_A, authorId: 101 },
  "checks-completed": {
    type: "checks-completed",
    repo: REPO,
    id: checksCompletedEventId(SHA_A, 55, T1),
    sha: SHA_A,
    checkSuiteId: 55,
    appId: 15368,
    conclusion: "success",
    updatedAt: T1,
  },
  reaction: {
    type: "reaction",
    repo: REPO,
    id: reactionEventId(900, 4001),
    issue: 7,
    commentId: 900,
    reactionId: 4001,
    userId: 101,
    content: "+1",
    createdAt: T1,
  },
} satisfies { [K in LauncherEvent["type"]]: Extract<LauncherEvent, { type: K }> };

describe("LauncherEvent", () => {
  it.each(Object.keys(valid))("accepts a %s event", (type) => {
    const event = valid[type as LauncherEvent["type"]];
    expect(LauncherEvent.parse(event)).toEqual(event);
  });

  it("rejects an unknown type", () => {
    expect(LauncherEvent.safeParse({ ...valid.comment, type: "pushed" }).success).toBe(false);
  });

  it("rejects a login in place of or beside the numeric user ID", () => {
    expect(LauncherEvent.safeParse({ ...valid.comment, authorId: "octocat" }).success).toBe(false);
    expect(LauncherEvent.safeParse({ ...valid.comment, login: "octocat" }).success).toBe(false);
    expect(LauncherEvent.safeParse({ ...valid.labelled, actorId: 0 }).success).toBe(false);
  });

  it("requires the repo on every event, lowercased", () => {
    const noRepo: Record<string, unknown> = { ...valid["pr-head-changed"] };
    delete noRepo.repo;
    expect(LauncherEvent.safeParse(noRepo).success).toBe(false);
    expect(LauncherEvent.safeParse({ ...valid["pr-head-changed"], repo: "Acme/Widgets" }).success).toBe(false);
  });

  it("requires the body on a comment", () => {
    const noBody: Record<string, unknown> = { ...valid.comment };
    delete noBody.body;
    expect(LauncherEvent.safeParse(noBody).success).toBe(false);
  });

  it("rejects an id that isn't derived from the event's fields", () => {
    expect(LauncherEvent.safeParse({ ...valid.comment, id: "delivery-1234" }).success).toBe(false);
    expect(LauncherEvent.safeParse({ ...valid.comment, id: commentEventId(900, "2026-11-22T06:00:00Z") }).success).toBe(
      false,
    );
  });
});

describe("event IDs", () => {
  it("follow the formats in ADR 0008", () => {
    expect(commentEventId(900, T1)).toBe(`comment:900:${T1}`);
    expect(headEventId(12, SHA_A)).toBe(`head:12:${SHA_A}`);
    expect(labelledEventId(7, "agent:build", T1)).toBe(`labelled:7:agent:build:${T1}`);
    expect(issueEditedEventId(7, "0123456789ab")).toBe("issue-edited:7:0123456789ab");
    expect(checksCompletedEventId(SHA_A, 55, T1)).toBe(`checks-completed:${SHA_A}:55:${T1}`);
    expect(reactionEventId(900, 4001)).toBe("reaction:900:4001");
  });

  it("gives a removed and re-added 👍 a new reaction ID, so it is a different event", () => {
    expect(reactionEventId(900, 4002)).not.toBe(reactionEventId(900, 4001));
  });

  it("rejects a reaction event with a login, a zero user ID or an ID not derived from its fields", () => {
    expect(LauncherEvent.safeParse({ ...valid.reaction, login: "octocat" }).success).toBe(false);
    expect(LauncherEvent.safeParse({ ...valid.reaction, userId: 0 }).success).toBe(false);
    expect(LauncherEvent.safeParse({ ...valid.reaction, id: reactionEventId(900, 4002) }).success).toBe(false);
  });

  it("gives an edited comment a new id, and an unchanged one the same id", () => {
    expect(commentEventId(900, T1)).toBe(commentEventId(900, T1));
    expect(commentEventId(900, "2026-11-22T05:01:00Z")).not.toBe(commentEventId(900, T1));
  });

  it("hashes a body to the first 12 hex characters of its SHA-256", () => {
    // sha256("") = e3b0c44298fc1c149afbf4c8996fb924...
    expect(bodyHash("")).toBe("e3b0c44298fc");
    expect(bodyHash(null)).toBe(bodyHash(""));
    expect(bodyHash("a")).not.toBe(bodyHash("b"));
  });
});

describe("event IDs across sources (ADR 0008)", () => {
  // Invented payloads, trimmed to the fields a source reads. Each pair is the same change seen by the REST API (what
  // PollingSource reads) and by a webhook (what a push source reads).
  const rest = {
    comment: { id: 900, user: { id: 101 }, body: "/approve", updated_at: T1 },
    pull: { number: 12, head: { sha: SHA_A }, user: { id: 101 } },
    issue: { number: 7, body: "the body", user: { id: 101 } },
    labelEvent: { id: 501, event: "labeled", created_at: T1, label: { name: "agent:build" } },
    suite: { id: 55, head_sha: SHA_A, updated_at: T1 },
  };
  const webhook = {
    issueComment: { action: "edited", comment: { id: 900, updated_at: T1 }, issue: { number: 7 } },
    pullRequest: { action: "synchronize", pull_request: { number: 12, head: { sha: SHA_A } } },
    issues: { action: "edited", issue: { number: 7, body: "the body" } },
    labeled: { action: "labeled", issue: { number: 7 }, label: { name: "agent:build" }, sender: { id: 101 } },
    checkSuite: { action: "completed", check_suite: { id: 55, head_sha: SHA_A, updated_at: T1 } },
  };

  it("agree for a comment, a head, a body edit and a check suite", () => {
    expect(commentEventId(webhook.issueComment.comment.id, webhook.issueComment.comment.updated_at)).toBe(
      commentEventId(rest.comment.id, rest.comment.updated_at),
    );
    expect(headEventId(webhook.pullRequest.pull_request.number, webhook.pullRequest.pull_request.head.sha)).toBe(
      headEventId(rest.pull.number, rest.pull.head.sha),
    );
    expect(issueEditedEventId(7, bodyHash(webhook.issues.issue.body))).toBe(issueEditedEventId(7, bodyHash(rest.issue.body)));
    expect(
      checksCompletedEventId(webhook.checkSuite.check_suite.head_sha, webhook.checkSuite.check_suite.id, webhook.checkSuite.check_suite.updated_at),
    ).toBe(checksCompletedEventId(rest.suite.head_sha, rest.suite.id, rest.suite.updated_at));
  });

  it("can't be derived for a label from a webhook alone: it has no labelled-at time", () => {
    expect(Object.keys(webhook.labeled)).not.toContain("labelled_at");
    expect(JSON.stringify(webhook.labeled)).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    // A push source reads the matching `labeled` entry from the issue events API, which polling already uses, and so
    // derives the same ID from the same `created_at`.
    expect(labelledEventId(webhook.labeled.issue.number, webhook.labeled.label.name, rest.labelEvent.created_at)).toBe(
      labelledEventId(7, rest.labelEvent.label.name, rest.labelEvent.created_at),
    );
  });

  it("repeat when an object returns to an earlier value, so no ID alone tells A, B, A apart from A, A", () => {
    // That's why dedupe (`src/dedupe.ts`) compares with the last ID seen for the object, not with every ID seen.
    expect(issueEditedEventId(7, bodyHash("one"))).toBe(issueEditedEventId(7, bodyHash("one")));
    expect(issueEditedEventId(7, bodyHash("two"))).not.toBe(issueEditedEventId(7, bodyHash("one")));
    expect(headEventId(12, SHA_A)).toBe(headEventId(12, SHA_A));
    expect(headEventId(12, SHA_B)).not.toBe(headEventId(12, SHA_A));
  });

  it("a label removed and added again gets a new ID, because its labelled-at time differs", () => {
    expect(labelledEventId(7, "agent:build", "2026-11-22T06:00:00Z")).not.toBe(labelledEventId(7, "agent:build", T1));
  });
});

/** Every module specifier a file pulls in: `import ... from`, `import "x"`, `export ... from` and `import("x")`. */
function moduleSpecifiers(source: string): string[] {
  const pattern =
    /(?:^|[\s;])(?:import|export)\b[^"';]*?\bfrom\s*["']([^"']+)["']|(?:^|[\s;])import\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;
  return [...source.matchAll(pattern)].map((m) => m[1] ?? m[2] ?? m[3]).filter((s): s is string => s !== undefined);
}

describe("src/events.ts", () => {
  it("imports nothing but zod and Node built-ins", async () => {
    const source = await readFile(fileURLToPath(new URL("./events.ts", import.meta.url)), "utf8");
    const imports = moduleSpecifiers(source);
    expect(imports.length).toBeGreaterThan(0);
    for (const specifier of imports) expect(specifier === "zod" || specifier.startsWith("node:")).toBe(true);
  });

  it("finds static imports, re-exports and dynamic imports", () => {
    const source = [
      'import { z } from "zod";',
      'import type { A } from "./a.js";',
      'export * from "./b.js";',
      'export { c } from "./c.js";',
      'const d = await import("./d.js");',
      'import "./e.js";',
    ].join("\n");
    expect(moduleSpecifiers(source)).toEqual(["zod", "./a.js", "./b.js", "./c.js", "./d.js", "./e.js"]);
  });
});

// ---- The contract, run against PollingSource ----

describe("PollingSource", () => {
  let dirs: string[] = [];
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse(T1) });
  });
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
    dirs = [];
  });

  describeEventSourceContract("PollingSource", async () => {
    // Each instance starts at the same moment, so its baseline sees the same changes as new.
    vi.setSystemTime(Date.parse(T1));
    const dir = await mkdtemp(join(tmpdir(), "krispy-contract-"));
    dirs.push(dir);
    const github = new FakeGitHub();
    const repo = github.repo(REPO);
    repo.issues.push(ghIssue(7, "first body"));
    repo.pulls.push(ghPull(12, REPO, "krispy/12-widgets", SHA_A));
    let polled: () => void = () => undefined;
    const source = createPollingSource({
      client: github,
      repos: [REPO],
      cursorFile: join(dir, "cursor.json"),
      onPollEnd: () => polled(),
    });
    let stopped = false;
    return {
      source: {
        start: (onEvent) => source.start(onEvent),
        stop: async () => {
          stopped = true;
          await source.stop();
        },
      },
      async change() {
        // One of each of the five event types, all after the first poll's baseline.
        repo.issueEvents.push(labeledEvent(501, 8, "agent:build", 101, "2026-11-22T05:00:10Z"));
        repo.issues.splice(0, 1, ghIssue(7, "edited body"));
        repo.comments.push(ghComment(900, REPO, 7, 101, "/approve", "2026-11-22T05:00:20Z"));
        repo.pulls.splice(0, 1, ghPull(12, REPO, "krispy/12-widgets", SHA_B));
        repo.checkSuites[SHA_B] = [ghSuite(55, 15368, "completed", "success", "2026-11-22T05:00:30Z")];
        const done = new Promise<void>((resolve) => {
          polled = resolve;
        });
        await vi.advanceTimersByTimeAsync(45_000);
        // A stopped source schedules no poll, so there is nothing to wait for.
        if (!stopped) await done;
      },
      async cleanup() {},
    };
  });
});
