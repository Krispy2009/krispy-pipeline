import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/", "coverage/"] },
  eslint.configs.recommended,
  tseslint.configs.recommended,
  {
    // The decision core is pure (ADR 0008): it takes state as arguments and never reads anything itself. Types may be
    // imported, because they vanish at compile time; values from I/O modules may not.
    files: [
      "src/decide.ts",
      "src/markers.ts",
      "src/commands.ts",
      "src/state.ts",
      "src/dedupe.ts",
      "src/runner.ts",
      "src/runners/stream.ts",
    ],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["node:*", "fs", "fs/*", "path", "os", "child_process", "crypto", "http", "https", "net"],
              message: "The decision core does no I/O.",
            },
            {
              group: ["**/github/*", "**/sources/*", "**/testing/*"],
              message: "The decision core knows nothing about GitHub or any source.",
            },
            {
              group: ["**/runners/local.js", "**/runners/worktree.js"],
              message: "The runner interface knows nothing about the local implementation.",
            },
            {
              group: ["**/config.js", "**/events.js"],
              allowTypeImports: true,
              message: "These modules read files or hash; import their types only.",
            },
          ],
        },
      ],
    },
  },
  {
    // Only `src/main.ts` builds concrete sources, runners, trackers and clients (ADR 0008). The launcher and its parts
    // take them as interfaces. Types may be imported.
    files: [
      "src/launcher.ts",
      "src/tracker.ts",
      "src/ledger.ts",
      "src/log.ts",
      "src/queue.ts",
      "src/launcher-config.ts",
      "src/activity.ts",
      "src/velocity.ts",
      "src/velocity-metrics.ts",
      "src/velocity-render.ts",
      "src/velocity-digest.ts",
    ],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/sources/polling.js", "**/runners/local.js", "**/runners/notify.js", "**/trackers/github.js", "**/trackers/github-activity.js", "**/github/client.js", "**/github/token.js"],
              allowTypeImports: true,
              message: "Only src/main.ts imports a concrete implementation; use the interface.",
            },
          ],
        },
      ],
    },
  },
  {
    // The fake `claude` is a plain Node script, so it needs Node's globals declared.
    files: ["src/testing/*.mjs"],
    languageOptions: { globals: { process: "readonly", setInterval: "readonly" } },
  },
  {
    // The sandbox smoke check (#43) is a plain Node script run by hand.
    files: ["scripts/*.mjs"],
    languageOptions: { globals: { process: "readonly", console: "readonly", fetch: "readonly", AbortSignal: "readonly", URL: "readonly" } },
  },
);
