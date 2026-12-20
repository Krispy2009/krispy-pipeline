import { z } from "zod";

/**
 * Comparing native fingerprints (#96). A fingerprint is a hash of everything that goes into a native build, as
 * `@expo/fingerprint` computes it. The one saved for the dev build on the phone is compared with the one for the PR's head:
 * the same hash means an update can run on that build; a different one means a new build is needed.
 *
 * The file shape is read leniently and fails closed: a file that can't be read is "unknown", which publishes nothing. The
 * fields used (`hash`, and each source's `hash`, `id` and `filePath`) are from `@expo/fingerprint`'s JSON output; they are
 * checked by the manual trial in the PR, not against Expo's documentation.
 */

const sourceSchema = z.looseObject({
  hash: z.string().nullish(),
  id: z.string().optional(),
  filePath: z.string().optional(),
});

const fingerprintSchema = z.looseObject({
  hash: z.string().regex(/^[0-9a-f]{40}$/, "not a fingerprint hash"),
  sources: z.array(sourceSchema).default([]),
});

export type Fingerprint = z.output<typeof fingerprintSchema>;

/** Parses a fingerprint file's text, or `undefined` when it isn't one. */
export function parseFingerprint(text: string): Fingerprint | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = fingerprintSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export type FingerprintComparison =
  | { kind: "match" }
  /** `causes` are package names, or the one fixed phrase `the native configuration`. Never text from a file as it is. */
  | { kind: "differs"; causes: string[] };

export const GENERIC_CAUSE = "the native configuration";
const MAX_CAUSES = 5;
const PACKAGE_NAME = /^(?:@[a-z0-9~][a-z0-9._~-]{0,213}\/)?[a-z0-9~][a-z0-9._~-]{0,213}$/;
const PACKAGE_AFTER = /^((?:@[^/]+\/)?[^/]+)/;

/** The package right after the LAST `node_modules/` in a path: pnpm's real paths are `node_modules/.pnpm/<name>@<v>/node_modules/<name>`. */
function packageInPath(text: string): string | undefined {
  const marker = /(?:^|\/)node_modules\//g;
  let end = -1;
  for (const match of text.matchAll(marker)) end = match.index + match[0].length;
  return end < 0 ? undefined : PACKAGE_AFTER.exec(text.slice(end))?.[1];
}

/** A package name found in a source's path or id, if it is a valid one; a path or id is never shown as it is. */
function packageOf(source: z.output<typeof sourceSchema>): string | undefined {
  for (const text of [source.filePath, source.id]) {
    if (text === undefined) continue;
    const name = packageInPath(text) ?? (PACKAGE_NAME.test(text) ? text : undefined);
    if (name !== undefined && PACKAGE_NAME.test(name)) return name;
  }
  return undefined;
}

const keyOf = (source: z.output<typeof sourceSchema>): string => source.id ?? source.filePath ?? "";

/** Compares what the phone's build was made from with the PR's head. Equal hashes match; otherwise the sources that differ are named. */
export function compareFingerprints(installed: Fingerprint, current: Fingerprint): FingerprintComparison {
  if (installed.hash === current.hash) return { kind: "match" };
  const before = new Map(installed.sources.map((source) => [keyOf(source), source.hash ?? ""]));
  const causes = new Set<string>();
  let anonymous = false;
  for (const source of current.sources) {
    const key = keyOf(source);
    if (before.get(key) === (source.hash ?? "") && key !== "") continue;
    const name = packageOf(source);
    if (name === undefined) anonymous = true;
    else causes.add(name);
  }
  // A source that was in the old fingerprint and is gone now changed the build too.
  const now = new Set(current.sources.map(keyOf));
  for (const source of installed.sources) {
    if (now.has(keyOf(source))) continue;
    const name = packageOf(source);
    if (name === undefined) anonymous = true;
    else causes.add(name);
  }
  const named = [...causes].sort().slice(0, MAX_CAUSES);
  return { kind: "differs", causes: named.length === 0 || anonymous ? [...named, GENERIC_CAUSE] : named };
}
