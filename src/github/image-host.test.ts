import { describe, expect, it } from "vitest";
import type { GitHubClient } from "./client.js";
import { GitHubApiError } from "./errors.js";
import { createImageHost, imageLink, PREVIEW_BRANCH } from "./image-host.js";

const SHA = "a".repeat(40);
const PATH = `pr-7/${SHA}/1.png`;
const png = new Uint8Array([137, 80, 78, 71]);

interface Call {
  method: string;
  path: string;
  body?: unknown;
}

function fake(branch: boolean) {
  const calls: Call[] = [];
  const client = {
    async get(path: string, schema: { parse(value: unknown): unknown }) {
      calls.push({ method: "GET", path });
      if (!branch) throw new GitHubApiError("Not Found", { method: "GET", path }, 404);
      return { data: schema.parse({ object: { sha: SHA } }), unchanged: false };
    },
    async post(path: string, body: unknown, schema: { parse(value: unknown): unknown }) {
      calls.push({ method: "POST", path, body });
      return schema.parse({ sha: SHA });
    },
    async put(path: string, body: unknown, schema: { parse(value: unknown): unknown }) {
      calls.push({ method: "PUT", path, body });
      return schema.parse({});
    },
    async graphql() {
      throw new Error("not used");
    },
  } as unknown as GitHubClient;
  return { calls, client };
}

describe("createImageHost", () => {
  it("creates a branch with no parent for the first upload, and returns a link per file", async () => {
    const { calls, client } = fake(false);
    const links = await createImageHost(client).upload("acme/widgets", [{ path: PATH, png }]);
    expect(links).toEqual([imageLink("acme/widgets", PATH)]);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      `GET /repos/acme/widgets/git/ref/heads/${PREVIEW_BRANCH}`,
      "POST /repos/acme/widgets/git/blobs",
      "POST /repos/acme/widgets/git/trees",
      "POST /repos/acme/widgets/git/commits",
      "POST /repos/acme/widgets/git/refs",
    ]);
    expect(calls[3]?.body).toMatchObject({ parents: [] });
    expect(calls[4]?.body).toEqual({ ref: `refs/heads/${PREVIEW_BRANCH}`, sha: SHA });
  });

  it("adds files to the branch when it exists, never touching another branch", async () => {
    const { calls, client } = fake(true);
    await createImageHost(client).upload("acme/widgets", [{ path: PATH, png }]);
    const put = calls.find((call) => call.method === "PUT");
    expect(put?.path).toBe(`/repos/acme/widgets/contents/${PATH}`);
    expect(put?.body).toMatchObject({ branch: PREVIEW_BRANCH, content: Buffer.from(png).toString("base64") });
    expect(calls.some((call) => call.path.includes("git/refs"))).toBe(false);
  });

  it("links the committed image on the previews branch", () => {
    expect(imageLink("acme/widgets", PATH)).toBe(`https://github.com/acme/widgets/blob/krispy-previews/${PATH}?raw=1`);
  });

  it.each([["a traversal", `pr-7/${SHA}/../../x.png`], ["a name from text", `pr-7/${SHA}/Home.png`], ["another folder", `x/${SHA}/1.png`]])(
    "refuses %s as a path",
    async (_name, path) => {
      const { calls, client } = fake(true);
      await expect(createImageHost(client).upload("acme/widgets", [{ path, png }])).rejects.toThrow();
      expect(calls).toEqual([]);
    },
  );

  it("passes on an error that isn't a missing branch", async () => {
    const client = {
      async get(path: string) {
        throw new GitHubApiError("boom", { method: "GET", path }, 500);
      },
    } as unknown as GitHubClient;
    await expect(createImageHost(client).upload("acme/widgets", [{ path: PATH, png }])).rejects.toThrow("boom");
  });
});
