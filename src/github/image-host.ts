import { z } from "zod";
import type { GitHubClient } from "./client.js";
import { GitHubApiError } from "./errors.js";

/**
 * Where a preview's screenshots live (#96). GitHub has no API for uploading images to a comment, so the launcher commits
 * them to a branch of the project's own repo that has no parent and no link to the code, and the comment links to them there.
 * Anyone who can see the repo can see them: in a public repo they are public. They stay until someone deletes the branch.
 *
 * The launcher's own write, with the token the launcher already holds; no run gets this. Behind an interface so a later
 * host (an outside one needs its own secret, so its own ADR) replaces it without touching the preview.
 */

export const PREVIEW_BRANCH = "krispy-previews";

export interface ImageFile {
  /** A path inside the branch: `pr-<number>/<sha>/<n>.png`, built by the launcher. */
  path: string;
  png: Uint8Array;
}

export interface ImageHost {
  /** Stores the files and returns one link per file, in order. Rejects if any can't be stored. */
  upload(repo: string, files: readonly ImageFile[]): Promise<string[]>;
}

const sha = z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/) });
const refSchema = z.object({ object: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/) }) });
const anything = z.unknown();

const SAFE_PATH = /^pr-[1-9]\d{0,9}\/[0-9a-f]{40}\/[1-9]\d{0,2}\.png$/;

export function imageLink(repo: string, path: string): string {
  return `https://github.com/${repo}/blob/${PREVIEW_BRANCH}/${path}?raw=1`;
}

export function createImageHost(client: GitHubClient): ImageHost {
  async function branchExists(repo: string): Promise<boolean> {
    try {
      await client.get(`/repos/${repo}/git/ref/heads/${PREVIEW_BRANCH}`, refSchema);
      return true;
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) return false;
      throw error;
    }
  }

  /** The blob sha of a file already on the previews branch, or `undefined` when there is none. */
  async function existingSha(repo: string, path: string): Promise<string | undefined> {
    try {
      return (await client.get(`/repos/${repo}/contents/${path}?ref=${PREVIEW_BRANCH}`, sha)).data.sha;
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) return undefined;
      throw error;
    }
  }

  /** The first upload: blobs, a tree, a commit with no parent, and the branch pointing at it. */
  async function createBranch(repo: string, files: readonly ImageFile[]): Promise<void> {
    const entries: { path: string; mode: "100644"; type: "blob"; sha: string }[] = [];
    for (const file of files) {
      const blob = await client.post(`/repos/${repo}/git/blobs`, { content: Buffer.from(file.png).toString("base64"), encoding: "base64" }, sha);
      entries.push({ path: file.path, mode: "100644", type: "blob", sha: blob.sha });
    }
    const tree = await client.post(`/repos/${repo}/git/trees`, { tree: entries }, sha);
    const commit = await client.post(`/repos/${repo}/git/commits`, { message: "Preview screenshots", tree: tree.sha, parents: [] }, sha);
    await client.post(`/repos/${repo}/git/refs`, { ref: `refs/heads/${PREVIEW_BRANCH}`, sha: commit.sha }, anything);
  }

  return {
    async upload(repo, files) {
      for (const file of files) {
        if (!SAFE_PATH.test(file.path)) throw new Error("not an image path the launcher builds");
      }
      if (files.length > 0) {
        if (await branchExists(repo)) {
          for (const file of files) {
            // A path is fixed per head, so a retried preview writes it again: GitHub replaces a file only when given its current sha.
            const existing = await existingSha(repo, file.path);
            await client.put(
              `/repos/${repo}/contents/${file.path}`,
              {
                message: "Preview screenshot",
                content: Buffer.from(file.png).toString("base64"),
                branch: PREVIEW_BRANCH,
                ...(existing === undefined ? {} : { sha: existing }),
              },
              anything,
            );
          }
        } else {
          await createBranch(repo, files);
        }
      }
      return files.map((file) => imageLink(repo, file.path));
    },
  };
}
