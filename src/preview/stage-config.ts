/**
 * What goes into the staging folder's config files (#96). The PR's resolved app config and its `eas.json` are PR content, and
 * `eas` runs next to the Expo token, so each is rebuilt from an allowlist of what an update needs. `plugins`, `mods` and
 * `hooks` are never copied: `eas` would resolve and run them, and a plugin path can point at code the PR's own bundling wrote.
 */

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

const pick = (source: Json, keys: readonly string[]): Json => {
  const out: Json = {};
  for (const key of keys) if (source[key] !== undefined) out[key] = source[key];
  return out;
};

/** `runtimeVersion` as `eas` finds it for a platform: a plain string, or a policy object that needs the project folder. */
function runtimeVersionsAreStrings(config: Json): boolean {
  for (const holder of [config, config.ios, config.android]) {
    if (!isObject(holder) || holder.runtimeVersion === undefined) continue;
    if (typeof holder.runtimeVersion !== "string") return false;
  }
  return true;
}

export type StagedConfig = { kind: "ok"; app: Json; eas: Json } | { kind: "runtime-policy" };

/**
 * The config to write into the staging folder, from `expo config --type public`'s output and the PR's `eas.json` (or `undefined`).
 * A `runtimeVersion` given as a policy (such as `{ policy: "fingerprint" }`) can't be evaluated outside the project folder, so
 * it gives `runtime-policy` and nothing is published.
 */
export function stagedConfig(resolved: Json, easJson: unknown): StagedConfig {
  if (!runtimeVersionsAreStrings(resolved)) return { kind: "runtime-policy" };
  const app = pick(resolved, ["name", "slug", "owner", "version", "sdkVersion", "runtimeVersion", "platforms", "updates", "extra"]);
  for (const platform of ["ios", "android"] as const) {
    const value = resolved[platform];
    if (isObject(value)) app[platform] = pick(value, ["bundleIdentifier", "package", "runtimeVersion"]);
  }
  const cli = isObject(easJson) && isObject(easJson.cli) ? pick(easJson.cli, ["appVersionSource"]) : {};
  return { kind: "ok", app, eas: Object.keys(cli).length > 0 ? { cli } : {} };
}
