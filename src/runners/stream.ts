import { z } from "zod";

/**
 * Reads the `--output-format stream-json` output of a headless Claude Code run, one line at a time. Pure: no I/O.
 *
 * Everything in the stream is untrusted data. The run may be reading text an attacker wrote, so nothing here believes
 * a claim in it: a comment ID counts only when the command that printed it is a single `gh` command that posts, and it
 * printed the URL or JSON of a comment in the project's own repo.
 */

/** Longer lines are dropped, so one huge line can't use up memory. */
export const MAX_LINE_LENGTH = 16 * 1024 * 1024;

const toolUse = z.looseObject({
  type: z.literal("tool_use"),
  id: z.string(),
  name: z.string(),
  input: z.looseObject({ command: z.string().optional() }).optional(),
});

const toolResult = z.looseObject({
  type: z.literal("tool_result"),
  tool_use_id: z.string(),
  is_error: z.boolean().optional(),
  content: z.union([z.string(), z.array(z.looseObject({ type: z.string(), text: z.string().optional() }))]).optional(),
});

const message = z.looseObject({
  type: z.enum(["assistant", "user"]),
  message: z.looseObject({ content: z.array(z.unknown()) }),
});

const resultEvent = z.looseObject({
  type: z.literal("result"),
  is_error: z.boolean().optional(),
  result: z.string().optional(),
  session_id: z.string().optional(),
  // Read one by one below, so a bad value drops only itself.
  total_cost_usd: z.unknown().optional(),
  num_turns: z.unknown().optional(),
  usage: z.unknown().optional(),
  // Read one by one below, so a bad entry drops only itself.
  permission_denials: z.unknown().optional(),
});

/** More refusals than this in one run are not kept: the list only has to say that there were some, and which. */
export const MAX_REFUSALS = 50;
/** A refused command is cut to this many characters, so one huge command can't use up memory. */
export const MAX_REFUSED_COMMAND = 500;

/** A tool call the run was refused. The command is untrusted run text: for the log only, never a comment. */
export interface Refusal {
  tool: string;
  /** For a Bash call, its command. Absent for any other tool, or when the entry carried none. */
  command?: string;
}

const refusalEntry = z.looseObject({
  tool_name: z.string(),
  tool_use_id: z.string(),
  tool_input: z.looseObject({ command: z.unknown().optional() }).optional(),
});

/**
 * The refused calls in a `result` event's `permission_denials` array (#104). Each entry is read on its own, so a malformed one
 * drops only itself; one call counts once, whatever its `tool_use_id` is repeated for; the list is capped.
 */
function refusalsOf(denials: unknown): Refusal[] {
  if (!Array.isArray(denials)) return [];
  const seen = new Set<string>();
  const refusals: Refusal[] = [];
  for (const entry of denials) {
    if (refusals.length >= MAX_REFUSALS) break;
    const parsed = refusalEntry.safeParse(entry);
    if (!parsed.success || seen.has(parsed.data.tool_use_id)) continue;
    seen.add(parsed.data.tool_use_id);
    const command = parsed.data.tool_input?.command;
    refusals.push({
      tool: parsed.data.tool_name,
      ...(typeof command === "string" ? { command: command.slice(0, MAX_REFUSED_COMMAND) } : {}),
    });
  }
  return refusals;
}

/** Token counts a run reported. A count that is missing or isn't a non-negative integer is left out, never zeroed. */
export interface StreamTokens {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const cost = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/** The token counts in a `usage` object, or undefined when none of the four parse. */
function tokensOf(usage: unknown): StreamTokens | undefined {
  if (typeof usage !== "object" || usage === null) return undefined;
  const raw = usage as Record<string, unknown>;
  const tokens: StreamTokens = {};
  const input = count(raw.input_tokens);
  const output = count(raw.output_tokens);
  const cacheRead = count(raw.cache_read_input_tokens);
  const cacheWrite = count(raw.cache_creation_input_tokens);
  if (input !== undefined) tokens.input = input;
  if (output !== undefined) tokens.output = output;
  if (cacheRead !== undefined) tokens.cacheRead = cacheRead;
  if (cacheWrite !== undefined) tokens.cacheWrite = cacheWrite;
  return Object.keys(tokens).length === 0 ? undefined : tokens;
}

const initEvent = z.looseObject({ type: z.literal("system"), subtype: z.literal("init"), session_id: z.string().optional() });

export interface StreamSummary {
  sessionId: string | null;
  /** True once a final `result` event was seen. */
  finished: boolean;
  /** The final `result` event reported an error. */
  isError: boolean;
  /** The final message of the run. */
  resultText: string;
  /** Comments and reviews the run created in the project's repo, in the order they were posted. */
  commentIds: number[];
  /**
   * What the final `result` event reported. Each is present only when it was there and valid: a missing value means
   * unknown, never zero.
   */
  costUsd?: number;
  numTurns?: number;
  tokens?: StreamTokens;
  /**
   * The tool calls the final `result` event says were refused by permissions (#104), `[]` when none or when the run never
   * got to its `result` event. A run can end cleanly after a refusal, so this is the only place a refusal shows.
   */
  refusals: Refusal[];
}

export class StreamReader {
  readonly #repo: string;
  readonly #commands = new Map<string, string>();
  readonly #comments: number[] = [];
  #buffer = "";
  #dropping = false;
  #sessionId: string | null = null;
  #finished = false;
  #isError = false;
  #resultText = "";
  #costUsd: number | undefined;
  #numTurns: number | undefined;
  #tokens: StreamTokens | undefined;
  #refusals: Refusal[] = [];

  /** `repo` is `owner/name`; GitHub names are case-insensitive. */
  constructor(repo: string) {
    this.#repo = repo.toLowerCase();
  }

  /** Feeds a chunk of stdout. Lines are handled as they complete. */
  write(chunk: string): void {
    this.#buffer += chunk;
    let newline = this.#buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      if (this.#dropping) this.#dropping = false;
      else this.#line(line);
      newline = this.#buffer.indexOf("\n");
    }
    if (this.#buffer.length > MAX_LINE_LENGTH) {
      this.#buffer = "";
      this.#dropping = true;
    }
  }

  /** Handles a last line with no newline, then returns what was read. */
  end(): StreamSummary {
    if (!this.#dropping && this.#buffer !== "") this.#line(this.#buffer);
    this.#buffer = "";
    return {
      sessionId: this.#sessionId,
      finished: this.#finished,
      isError: this.#isError,
      resultText: this.#resultText,
      commentIds: [...new Set(this.#comments)],
      refusals: [...this.#refusals],
      ...(this.#costUsd === undefined ? {} : { costUsd: this.#costUsd }),
      ...(this.#numTurns === undefined ? {} : { numTurns: this.#numTurns }),
      ...(this.#tokens === undefined ? {} : { tokens: this.#tokens }),
    };
  }

  #line(line: string): void {
    const trimmed = line.trim();
    if (trimmed === "") return;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      return;
    }
    const init = initEvent.safeParse(value);
    if (init.success) {
      if (init.data.session_id !== undefined && init.data.session_id !== "") this.#sessionId = init.data.session_id;
      return;
    }
    const result = resultEvent.safeParse(value);
    if (result.success) {
      this.#finished = true;
      this.#isError = result.data.is_error === true;
      this.#resultText = result.data.result ?? "";
      // A later result replaces an earlier one whole, so a value the new event lacks isn't kept from the old.
      this.#costUsd = cost(result.data.total_cost_usd);
      this.#numTurns = count(result.data.num_turns);
      this.#tokens = tokensOf(result.data.usage);
      this.#refusals = refusalsOf(result.data.permission_denials);
      if (result.data.session_id !== undefined && result.data.session_id !== "") this.#sessionId = result.data.session_id;
      return;
    }
    const parsed = message.safeParse(value);
    if (!parsed.success) return;
    for (const block of parsed.data.message.content) {
      const use = toolUse.safeParse(block);
      if (use.success) {
        const command = use.data.input?.command;
        if (use.data.name === "Bash" && command !== undefined) this.#commands.set(use.data.id, command);
        continue;
      }
      const output = toolResult.safeParse(block);
      if (!output.success) continue;
      const command = this.#commands.get(output.data.tool_use_id);
      this.#commands.delete(output.data.tool_use_id);
      if (command === undefined || output.data.is_error === true) continue;
      const id = postedCommentId(command, textOf(output.data.content), this.#repo);
      if (id !== undefined) this.#comments.push(id);
    }
  }
}

/** The limit message is one short line, so a long final message that merely mentions a limit isn't taken for one. */
const USAGE_LIMIT_MAX_LENGTH = 300;
const USAGE_LIMIT_MESSAGE = /\b(?:you['’]ve|you have) hit your (?:[a-z0-9-]+ ){0,2}limit\b|\busage limit\b/i;

/**
 * True when a run's final message says Claude Code hit a usage limit (`You've hit your weekly limit · resets 10pm`).
 * The text is untrusted run output: this only answers yes or no, so the launcher can pick fixed wording. Nothing else
 * of it is kept, and no decision rests on the answer.
 */
export function usageLimitHit(resultText: string): boolean {
  return resultText.length <= USAGE_LIMIT_MAX_LENGTH && USAGE_LIMIT_MESSAGE.test(resultText);
}

function textOf(content: z.output<typeof toolResult>["content"]): string {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content.map((part) => part.text ?? "").join("");
}

// ---- Which commands post a comment, and what ID they report ----

/** Drops quoted text, so a `;` or `|` inside a comment body doesn't look like a second command. */
function withoutQuotes(command: string): string {
  return command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");
}

/** True for one plain command: no chaining, piping, substitution, redirection or extra lines outside quotes. */
export function isSingleCommand(command: string): boolean {
  const bare = withoutQuotes(command.trim());
  return !/[;&|`<>\n\r]|\$\(|\$\{/.test(bare);
}

const ISSUE_COMMENT_URL = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/(?:issues|pull)\/\d+#issuecomment-(\d+)$/;
const API_URL_PREFIX = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\//;

/**
 * The ID of the comment or review `command` created, or undefined when it didn't create one, or can't be shown to.
 * Only these count:
 * - `gh issue comment …` and `gh pr comment …`, whose whole output is the new comment's URL;
 * - `gh api repos/<repo>/issues/<n>/comments`, `…/pulls/<n>/reviews`, `…/pulls/<n>/comments` and
 *   `…/pulls/<n>/comments/<id>/replies`, sent as a POST (with `-f`, `-F` or `--input`, or `-X POST`), whose output is
 *   the JSON of the new object in this repo.
 * Reads, edits and anything else give undefined.
 */
export function postedCommentId(command: string, output: string, repo: string): number | undefined {
  const wanted = repo.toLowerCase();
  const trimmed = command.trim();
  if (!isSingleCommand(trimmed)) return undefined;

  if (/^gh\s+(?:issue|pr)\s+comment\s/.test(trimmed)) {
    if (/\s--(?:edit-last|delete-last)\b/.test(trimmed)) return undefined;
    const match = ISSUE_COMMENT_URL.exec(output.trim());
    if (match?.[1] === undefined || match[2] === undefined) return undefined;
    return match[1].toLowerCase() === wanted ? positive(match[2]) : undefined;
  }

  if (!/^gh\s+api\s/.test(trimmed)) return undefined;
  const bare = withoutQuotes(trimmed);
  const path = /\srepos\/([^/\s]+\/[^/\s]+)\/(issues\/\d+\/comments|pulls\/\d+\/(?:reviews|comments|comments\/\d+\/replies))(?=\s|$)/.exec(bare);
  if (path?.[1] === undefined || path[1].toLowerCase() !== wanted) return undefined;
  const method = /\s(?:-X|--method)(?:\s+|=)(\w+)/i.exec(bare)?.[1]?.toUpperCase();
  const hasBody = /\s(?:-f|-F|--field|--raw-field|--input)(?=[\s=])/.test(bare);
  if (method === undefined ? !hasBody : method !== "POST") return undefined;
  let json: unknown;
  try {
    json = JSON.parse(output.trim());
  } catch {
    return undefined;
  }
  const created = z.looseObject({ id: z.number().int().positive(), html_url: z.string() }).safeParse(json);
  if (!created.success) return undefined;
  const owner = API_URL_PREFIX.exec(created.data.html_url)?.[1];
  return owner?.toLowerCase() === wanted ? created.data.id : undefined;
}

function positive(digits: string): number | undefined {
  const n = Number(digits);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}
