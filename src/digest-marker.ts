/**
 * What tells the digest issue (#175) apart from a ticket. Apart from `digest.ts` so `decide()` and the tracker can use it
 * without loading anything that builds the page. No imports.
 */

export const DIGEST_MARKER = "<!-- krispy:digest -->";

/**
 * True when the **last non-empty line** of `body` is the digest marker. A ticket that quotes the marker anywhere else is
 * still a ticket.
 */
export function isDigestBody(body: string | null | undefined): boolean {
  const last = (body ?? "").trimEnd().split("\n").at(-1) ?? "";
  return last.trim() === DIGEST_MARKER;
}
