/**
 * Reading a state file written by a newer launcher (#116). The ledger and the active store keep every entry as it was
 * found on disk, and read a copy of it cut down to the keys this version knows. A key this version doesn't know is left
 * in the file and is not in what the rest of the launcher sees, so it can't change a decision.
 */

export type Raw = Record<string, unknown>;

export function isRaw(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pick(raw: Raw, keys: readonly string[]): Raw {
  const out: Raw = {};
  for (const key of keys) if (Object.hasOwn(raw, key)) out[key] = raw[key];
  return out;
}

/**
 * `raw` reduced to `keys`, and each object named in `nested` reduced to its own keys. A value that isn't an object is
 * returned as it is, for the schema to refuse. The result is for validating only; the file keeps `raw`.
 */
export function knownKeysOnly(raw: unknown, keys: readonly string[], nested: Readonly<Record<string, readonly string[]>> = {}): unknown {
  if (!isRaw(raw)) return raw;
  const out = pick(raw, keys);
  for (const [key, inner] of Object.entries(nested)) {
    const value = out[key];
    if (isRaw(value)) out[key] = pick(value, inner);
  }
  return out;
}
