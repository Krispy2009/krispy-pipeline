import { redact, stripControl } from "./github/errors.js";

/**
 * The launcher's one logger. Every line goes through `redactSecrets`, so no token reaches journald whatever a caller
 * puts in a message or a field.
 *
 * Two formats. `journal` (the default when stderr isn't a terminal) is plain and stable: a syslog level prefix (`<3>`),
 * which systemd turns into the journal priority, then the text. `terminal` is for a person watching `pnpm start`: a time,
 * an icon, colour, and dimmed `key=value` fields.
 */

export type LogLevel = "info" | "warn" | "error";

type Colour = "red" | "green" | "yellow" | "blue" | "magenta" | "cyan" | "dim";

/**
 * What a line is about, as an icon and a colour in the terminal format. The keys include every decision action and every
 * run outcome, so a caller can pass either. Icons are single code points that terminals draw two columns wide.
 */
const MARKS = {
  start: ["🚀", "green"],
  stop: ["🛑", "yellow"],
  pickup: ["📋", "blue"],
  build: ["🔨", "cyan"],
  review: ["🔍", "magenta"],
  fix: ["🔧", "yellow"],
  sync: ["🔄", "cyan"],
  preview: ["📸", "cyan"],
  merge: ["🔀", "green"],
  merged: ["🎉", "green"],
  followup: ["🎫", "cyan"],
  handback: ["🙋", "yellow"],
  remind: ["🔔", "yellow"],
  reply: ["💬", "yellow"],
  ignore: ["💤", "dim"],
  done: ["✅", "green"],
  question: ["❓", "yellow"],
  failed: ["❌", "red"],
  timeout: ["⏰", "red"],
  cancelled: ["🚫", "dim"],
  alarm: ["🚨", "red"],
} as const satisfies Record<string, readonly [string, Colour]>;

export type LogMark = keyof typeof MARKS;

/** `mark` picks the icon and colour in a terminal. It is never printed as a field, and the journal format drops it. */
export type LogFields = Record<string, unknown> & { mark?: LogMark };

export interface Logger {
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

const PRIORITY: Record<LogLevel, number> = { error: 3, warn: 4, info: 6 };

const TOKEN_SHAPES: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
];
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const MASK = "[redacted]";

/** Masks the given secrets and anything shaped like a GitHub token or a bearer header, then drops control characters. */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let out = redact(text, secrets);
  for (const shape of TOKEN_SHAPES) out = out.replace(shape, MASK);
  out = out.replace(BEARER, `Bearer ${MASK}`);
  return stripControl(out);
}

export interface LoggerOptions {
  /** Receives one finished line. Defaults to stderr. */
  write?: (line: string) => void;
  /** Exact secrets to mask on top of the token shapes. */
  secrets?: readonly string[];
  /** Defaults to `terminal` when writing to a stderr that is a terminal, otherwise `journal`. */
  format?: "journal" | "terminal";
  /** Colour in the terminal format. Defaults to on, unless `NO_COLOR` is set or `TERM` is `dumb`. */
  colour?: boolean;
  /** The clock for the terminal format (journald stamps its own lines). */
  now?: () => Date;
}

const SGR: Record<Colour, number> = { red: 31, green: 32, yellow: 33, blue: 34, magenta: 35, cyan: 36, dim: 2 };
const LEVEL_STYLE: Record<LogLevel, readonly [string, Colour | undefined]> = {
  info: ["🔹", undefined],
  warn: ["🟡", "yellow"],
  error: ["🔴", "red"],
};

const errorToMessage = (_key: string, value: unknown): unknown => (value instanceof Error ? value.message : value);

function fieldsText(fields: LogFields | undefined): string {
  if (fields === undefined) return "";
  try {
    return ` ${JSON.stringify(fields, errorToMessage)}`;
  } catch {
    return " {}";
  }
}

/** `key=value` pairs for the terminal: strings bare, everything else as JSON, absent values left out. */
function pairsText(fields: LogFields): string {
  const pairs: string[] = [];
  for (const [key, raw] of Object.entries(fields)) {
    const value = errorToMessage(key, raw);
    if (value === undefined) continue;
    try {
      pairs.push(`${key}=${typeof value === "string" ? value : JSON.stringify(value, errorToMessage)}`);
    } catch {
      pairs.push(`${key}=?`);
    }
  }
  return pairs.join(" ");
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const write = options.write ?? ((line: string): void => void process.stderr.write(`${line}\n`));
  const format = options.format ?? (options.write === undefined && process.stderr.isTTY ? "terminal" : "journal");
  const colour = options.colour ?? (!process.env.NO_COLOR && process.env.TERM !== "dumb");
  const now = options.now ?? ((): Date => new Date());
  const clean = (text: string): string => redactSecrets(text, options.secrets ?? []);
  const paint = (text: string, as: Colour | undefined): string =>
    !colour || as === undefined || text === "" ? text : `\u001b[${SGR[as]}m${text}\u001b[0m`;

  // Text is cleaned before it is painted, so the only escape sequences in a line are the ones added here.
  const terminalLine = (level: LogLevel, message: string, mark: LogMark | undefined, fields: LogFields): string => {
    const [levelIcon, levelColour] = LEVEL_STYLE[level];
    const [icon, markColour] = mark === undefined ? [levelIcon, levelColour] : MARKS[mark];
    // A warning or an error keeps its own colour and says its level, whatever it is about.
    const label = level === "info" ? "" : `${level}: `;
    const details = paint(clean(pairsText(fields)), "dim");
    const head = `${paint(now().toTimeString().slice(0, 8), "dim")} ${icon} ${paint(clean(`${label}${message}`), levelColour ?? markColour)}`;
    return details === "" ? head : `${head}  ${details}`;
  };

  const line = (level: LogLevel, message: string, given?: LogFields): void => {
    const { mark, ...fields } = given ?? {};
    try {
      write(
        format === "terminal"
          ? terminalLine(level, message, mark, fields)
          : `<${PRIORITY[level]}>${level}: ${clean(`${message}${fieldsText(given === undefined ? undefined : fields)}`)}`,
      );
    } catch {
      // A broken log sink must never stop the launcher.
    }
  };
  return {
    info: (message, fields) => line("info", message, fields),
    warn: (message, fields) => line("warn", message, fields),
    error: (message, fields) => line("error", message, fields),
  };
}
