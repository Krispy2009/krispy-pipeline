import { redact, stripControl } from "./github/errors.js";

/**
 * The launcher's one logger. Every line goes through `redactSecrets`, so no token reaches journald whatever a caller
 * puts in a message or a field. Lines carry a syslog level prefix (`<3>`), which systemd turns into the journal priority.
 */

export type LogLevel = "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;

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
}

function fieldsText(fields: LogFields | undefined): string {
  if (fields === undefined) return "";
  try {
    return ` ${JSON.stringify(fields, (_key, value: unknown) => (value instanceof Error ? value.message : value))}`;
  } catch {
    return " {}";
  }
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const write = options.write ?? ((line: string): void => void process.stderr.write(`${line}\n`));
  const line = (level: LogLevel, message: string, fields?: LogFields): void => {
    const text = redactSecrets(`${message}${fieldsText(fields)}`, options.secrets ?? []);
    try {
      write(`<${PRIORITY[level]}>${level}: ${text}`);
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
