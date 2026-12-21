/**
 * What a model name may look like (#119): a model alias or ID with letters, digits, `.`, `-`, `[` and `]`, and not starting
 * with `-`, because it goes into argv right after `--model` and would be read as a flag. Pure, so the config schema, the
 * runner's prompt and the ledger all use the one pattern. A model name comes from private config only, never from GitHub text.
 */
export const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.[\]-]{0,99}$/;
