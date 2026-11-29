import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/", "coverage/"] },
  eslint.configs.recommended,
  tseslint.configs.recommended,
  {
    // The decision core is pure (ADR 0008): it takes state as arguments and never reads anything itself. Types may be
    // imported, because they vanish at compile time; values from I/O modules may not.
    files: ["src/decide.ts", "src/markers.ts", "src/commands.ts", "src/state.ts", "src/dedupe.ts"],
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
              group: ["**/config.js", "**/events.js"],
              allowTypeImports: true,
              message: "These modules read files or hash; import their types only.",
            },
          ],
        },
      ],
    },
  },
);
