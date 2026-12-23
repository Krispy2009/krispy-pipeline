import { normalize } from "node:path";
import { z } from "zod";

/**
 * The optional `preview` block of a project config (#96). A project without it behaves exactly as before. Everything in it
 * comes from the project's private config, never from GitHub text.
 */

/** A path on the app's web build, such as `/` or `/settings`. One leading slash, no `..`, no query, fragment or space. */
const screenPath = z
  .string()
  .regex(/^\/(?!\/)[A-Za-z0-9._~/-]*$/, "must be a path such as /settings")
  .refine((path) => !path.split("/").includes(".."), "must not contain ..");

/** A screen's name: it becomes a file name and a word in a comment, so only plain characters. */
const screenName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/, "letters, digits, space, - and _ only");

/** A glob over repo paths. No absolute path, no `..`, no backslash. `*`, `**` and `?` are the only wildcards. */
const pathGlob = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9._@~/*?-]+$/, "unsupported character in glob")
  .refine((glob) => !glob.startsWith("/") && !glob.split("/").includes(".."), "must be relative and stay inside the repo");

const absolutePath = z.string().min(1).refine((path) => path.startsWith("/") && !path.split("/").includes(".."), "must be an absolute path");

/** One screen. A plan's extra screens (#98) are held to the same rules as the configured ones. */
export const screenSchema = z.strictObject({ name: screenName, path: screenPath });

const webSchema = z.strictObject({
  /** Exports the web build into `outputDir`. Run in the PR's worktree, without the Expo token. */
  command: z.string().min(1).default("npx expo export --platform web"),
  outputDir: pathGlob.refine((dir) => !dir.includes("*") && !dir.includes("?"), "must be a plain folder").default("dist"),
  screens: z.array(screenSchema).min(1),
  viewport: z.strictObject({ width: z.number().int().min(200).max(4000), height: z.number().int().min(200).max(4000) }).default({ width: 390, height: 844 }),
  /** The Chromium or Chrome binary. The launcher downloads none. */
  chromium: absolutePath,
});

const platformName = z.enum(["ios", "android"]);

export type PhonePlatform = z.output<typeof platformName>;

const phonePlatformSchema = z.strictObject({
  platform: platformName,
  /** A fingerprint file saved when the dev build on the phone was made. Outside the repo. */
  installedFingerprint: absolutePath,
});

/**
 * One phone type as `platform` + `installedFingerprint`, or one or both as `platforms` (#99). Both forms come out as
 * `platforms`. One object with a check, not a union, so an error names the key that is wrong.
 */
const phoneSchema = z
  .strictObject({
    platform: platformName.optional(),
    installedFingerprint: absolutePath.optional(),
    platforms: z.array(phonePlatformSchema).min(1).optional(),
    /** The `eas` executable. An absolute path, so a PR's own copy is never the one run. */
    easBin: absolutePath,
    /** The Expo account and project slug, only to build the link to an update on expo.dev. */
    account: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
    project: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
  })
  .superRefine((phone, context) => {
    const problem = (path: (string | number)[], message: string): void => context.addIssue({ code: "custom", path, message });
    if (phone.platforms === undefined) {
      if (phone.platform === undefined) problem(["platform"], "set platform and installedFingerprint, or platforms");
      else if (phone.installedFingerprint === undefined) problem(["installedFingerprint"], "is needed with platform");
      return;
    }
    if (phone.platform !== undefined) problem(["platform"], "can't be set beside platforms");
    if (phone.installedFingerprint !== undefined) problem(["installedFingerprint"], "can't be set beside platforms");
    const names = new Set<string>();
    const files = new Set<string>();
    for (const [index, entry] of phone.platforms.entries()) {
      if (names.has(entry.platform)) problem(["platforms", index, "platform"], "is listed twice");
      if (files.has(normalize(entry.installedFingerprint))) problem(["platforms", index, "installedFingerprint"], "each platform needs its own fingerprint file");
      names.add(entry.platform);
      files.add(normalize(entry.installedFingerprint));
    }
  })
  .transform(({ platform, installedFingerprint, platforms, easBin, account, project }) => ({
    easBin,
    account,
    project,
    // The check above leaves no other case: without `platforms`, both single keys are set.
    platforms: platforms ?? [{ platform: platform as PhonePlatform, installedFingerprint: installedFingerprint as string }],
  }));

const areaSchema = z.strictObject({ name: screenName, paths: z.array(pathGlob).min(1) });

export const previewSchema = z.strictObject({
  web: webSchema,
  phone: phoneSchema.optional(),
  /** Parts of the app that need a real phone to check. A PR that touches one asks for a phone check. */
  nativeAreas: z.array(areaSchema).default([]),
  /**
   * Hold the merge until a person comments `/checked` when the preview asked for a phone check, or when it failed and so
   * can't say whether one is needed (#100). Off by default.
   */
  holdForPhoneCheck: z.boolean().default(false),
  /** The limit for the whole preview, in minutes. */
  minutes: z.number().int().positive().max(240).default(20),
});

export type PreviewConfig = z.output<typeof previewSchema>;
