import { z } from "zod";
import { GitHubApiError, GitHubGraphQLError, GitHubResponseError, RateLimitedError, redact, stripControl, type RequestInfo } from "./errors.js";
import { GH_TOKEN_MESSAGE, PROVIDER_TOKEN_MESSAGE, TokenUnavailableError, type TokenProvider } from "./token.js";

export const GITHUB_API = "https://api.github.com";
const API_VERSION = "2022-11-28";
const USER_AGENT = "krispy-pipeline";
/** Used when GitHub signals a rate limit without saying when it ends. */
const DEFAULT_BACKOFF_MS = 60_000;
const MAX_MESSAGE_LENGTH = 200;
/** e.g. `Sun, 06 Nov 1994 08:49:37 GMT` */
const IMF_FIXDATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
/** How long one request may take, from sending it to the last byte of the body. */
const DEFAULT_TIMEOUT_MS = 30_000;
/** Oldest entries are evicted past this, so the cache can't grow without bound once paths vary (e.g. pagination). */
export const MAX_ETAG_ENTRIES = 256;

export interface GetResult<T> {
  data: T;
  /** True when GitHub answered 304 and `data` is a copy of the cached body from the previous 200. */
  unchanged: boolean;
}

export interface GitHubClient {
  get<T>(path: string, schema: z.ZodType<T>): Promise<GetResult<T>>;
  post<T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T>;
  put<T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T>;
  patch<T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T>;
  /**
   * POSTs to `/graphql`. `schema` validates `data`. A response carrying `errors` throws `GitHubGraphQLError`, even with
   * HTTP 200 and some `data`: a partial answer is never returned as a whole one.
   */
  graphql<T>(query: string, variables: Record<string, unknown>, schema: z.ZodType<T>): Promise<T>;
}

const graphqlEnvelope = z.object({
  data: z.unknown().optional(),
  errors: z.array(z.object({ type: z.string().optional() }).loose()).optional(),
});

export interface GitHubClientOptions {
  tokens: TokenProvider;
  fetch?: typeof globalThis.fetch;
  /** Milliseconds since the epoch; injectable for tests. */
  now?: () => number;
  /** Per-request limit in milliseconds, covering the response body too. Default 30 s. */
  timeoutMs?: number;
}

interface CacheEntry {
  etag: string;
  body: unknown;
}

/**
 * A thin client for the GitHub REST API. `path` is relative to https://api.github.com and must start with a single
 * `/`; anything that would resolve to another host is rejected before a token is requested.
 */
export function createGitHubClient(options: GitHubClientOptions): GitHubClient {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("timeoutMs must be a positive number");
  const etags = new Map<string, CacheEntry>();

  async function send(
    request: RequestInfo,
    headers: Record<string, string>,
    body?: string,
  ): Promise<{ response: Response; token: string; signal: AbortSignal }> {
    const url = resolve(request);
    const token = await getToken(options.tokens);
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const response = await withSignal(signal, () => timeoutError(request, timeoutMs), fetchImpl(url, {
        signal,
        method: request.method,
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": API_VERSION,
          "User-Agent": USER_AGENT,
          ...headers,
          Authorization: `Bearer ${token}`,
        },
        // Never follow a redirect: the token must not be re-sent anywhere but the URL checked by resolve().
        // "manual" (not "error") so a 3xx arrives as a response and can be reported as what it is.
        redirect: "manual",
        ...(body !== undefined ? { body } : {}),
      }));
      if (isRedirect(response)) {
        await discard(response);
        throw new GitHubApiError(
          `HTTP ${response.status} redirect refused (the repository may have been renamed or transferred)`,
          request,
          response.status,
        );
      }
      return { response, token, signal };
    } catch (err) {
      if (err instanceof GitHubApiError) throw err;
      const message = err instanceof Error ? err.message : "unknown error";
      throw new GitHubApiError(`request failed (${stripControl(redact(message, [token]))})`, request);
    }
  }

  async function fail(request: RequestInfo, response: Response, token: string, signal: AbortSignal): Promise<never> {
    const resetAt = rateLimitReset(response, now());
    if (resetAt !== undefined) {
      await discard(response);
      throw new RateLimitedError(request, response.status, resetAt);
    }
    const message = await errorMessage(response, token, signal);
    if (response.status === 403 && /secondary rate limit/i.test(message)) {
      // GitHub: a secondary limit with neither header means "wait at least one minute".
      throw new RateLimitedError(request, 403, new Date(now() + DEFAULT_BACKOFF_MS));
    }
    const detail = message === "" ? "" : ` (${message})`;
    throw new GitHubApiError(`HTTP ${response.status}${detail}`, request, response.status);
  }

  async function write<T>(method: "POST" | "PUT" | "PATCH",path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
    const request = { method, path };
    const { response, token, signal } = await send(request, { "Content-Type": "application/json" }, JSON.stringify(body));
    if (!response.ok) return fail(request, response, token, signal);
    const parsed = await withSignal(signal, () => timeoutError(request, timeoutMs), readJson(response, request));
    return validate(parsed, schema, request, response.status);
  }

  return {
    async get<T>(path: string, schema: z.ZodType<T>): Promise<GetResult<T>> {
      const request = { method: "GET", path };
      const cached = etags.get(path);
      const { response, token, signal } = await send(
        request,
        cached !== undefined ? { "If-None-Match": cached.etag } : {},
      );
      if (response.status === 304) {
        await discard(response);
        // Fail closed: a 304 we never asked for has no body to return.
        if (cached === undefined) throw new GitHubApiError("HTTP 304 without a cached response", request, 304);
        const data = validate(structuredClone(cached.body), schema, request, 304);
        // Re-inserted so eviction drops the least recently used path, not the one unchanged longest.
        etags.delete(path);
        etags.set(path, cached);
        return { data, unchanged: true };
      }
      if (!response.ok) return fail(request, response, token, signal);
      const body = await withSignal(signal, () => timeoutError(request, timeoutMs), readJson(response, request));
      const data = validate(body, schema, request, response.status);
      const etag = response.headers.get("etag");
      // Stored only once the body has passed validation, so a bad response is never replayed as "unchanged".
      etags.delete(path);
      if (etag !== null && etag !== "") {
        // A copy, so a schema that passes values through can't hand the caller the object the cache holds.
        etags.set(path, { etag, body: structuredClone(body) });
        if (etags.size > MAX_ETAG_ENTRIES) {
          const oldest = etags.keys().next().value;
          if (oldest !== undefined) etags.delete(oldest);
        }
      }
      return { data, unchanged: false };
    },

    post<T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
      return write("POST", path, body, schema);
    },

    put<T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
      return write("PUT", path, body, schema);
    },

    patch<T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
      return write("PATCH", path, body, schema);
    },

    async graphql<T>(query: string, variables: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> {
      const request = { method: "POST", path: "/graphql" };
      const envelope = await write("POST", "/graphql", { query, variables }, graphqlEnvelope);
      if (envelope.errors !== undefined && envelope.errors.length > 0) {
        throw new GitHubGraphQLError(request, envelope.errors.map((error) => error.type ?? "unknown"));
      }
      return validate(envelope.data, schema, request, 200);
    },
  };
}

/**
 * Asks the provider for a token. Whatever it throws is dropped and a new error is built from fixed text: a provider's
 * error (even a `TokenUnavailableError`, which takes any message) could hold a secret or carry a `cause`. The only text
 * kept is the `gh` hint, and only when the message is exactly the one `GhCliTokenProvider` uses.
 */
async function getToken(tokens: TokenProvider): Promise<string> {
  try {
    return await tokens.getToken();
  } catch (err) {
    const fromGh = err instanceof TokenUnavailableError && err.message === GH_TOKEN_MESSAGE;
    throw new TokenUnavailableError(fromGh ? GH_TOKEN_MESSAGE : PROVIDER_TOKEN_MESSAGE);
  }
}

function timeoutError(request: RequestInfo, timeoutMs: number): GitHubApiError {
  return new GitHubApiError(`request timed out after ${timeoutMs} ms`, request);
}

/**
 * Settles with `work`, or rejects with a timeout error once `signal` aborts. Racing (rather than trusting `fetch` to
 * honour the signal) keeps the limit when a body or a stub never ends.
 */
function withSignal<T>(signal: AbortSignal, onTimeout: () => Error, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolvePromise, reject) => {
    const timedOut = (): void => reject(onTimeout());
    if (signal.aborted) return timedOut();
    signal.addEventListener("abort", timedOut, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", timedOut);
        resolvePromise(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", timedOut);
        reject(err);
      },
    );
  });
}

function resolve(request: RequestInfo): URL {
  const { path } = request;
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) {
    throw new GitHubApiError("path must start with a single /", request);
  }
  const url = new URL(path, GITHUB_API);
  if (url.origin !== GITHUB_API) throw new GitHubApiError("path must stay on api.github.com", request);
  return url;
}

/** Returns when the rate limit ends if the response is a rate limit (403 or 429 with GitHub's signals), else undefined. */
export function rateLimitReset(response: Response, nowMs: number): Date | undefined {
  if (response.status !== 403 && response.status !== 429) return undefined;
  const headers = response.headers;
  if (headers.get("x-ratelimit-remaining") === "0") {
    const reset = Number(headers.get("x-ratelimit-reset"));
    return validDate(reset > 0 ? reset * 1000 : NaN, nowMs);
  }
  const retryAfter = headers.get("retry-after");
  if (retryAfter !== null) {
    // RFC 9110: delta-seconds or an HTTP-date. Digits only for the first, so "" and " " don't read as 0. Only the
    // preferred date format (IMF-fixdate) is read: Date.parse alone accepts junk like "12abc".
    const trimmed = retryAfter.trim();
    const ms = /^\d+$/.test(trimmed)
      ? nowMs + Number(trimmed) * 1000
      : IMF_FIXDATE.test(trimmed)
        ? Date.parse(trimmed)
        : NaN;
    return validDate(ms, nowMs);
  }
  // 429 always means "slow down", even without headers. A bare 403 is a permission error.
  return response.status === 429 ? new Date(nowMs + DEFAULT_BACKOFF_MS) : undefined;
}

/** A 3xx other than 304, or the opaque response a browser-style fetch gives for a refused redirect. */
function isRedirect(response: Response): boolean {
  return response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400 && response.status !== 304);
}

/** `ms` as a Date, or now + the default back-off when it is not a usable time (NaN, infinite, or past year 275760). */
function validDate(ms: number, nowMs: number): Date {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date : new Date(nowMs + DEFAULT_BACKOFF_MS);
}

/** Releases the connection when the body is not needed. */
async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Nothing to release.
  }
}

async function readJson(response: Response, request: RequestInfo): Promise<unknown> {
  let text: string;
  try {
    text = await response.text();
  } catch {
    // The stream error is dropped, not wrapped: it is undici's and could carry anything.
    throw new GitHubApiError("could not read the response body", request, response.status);
  }
  if (text === "") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new GitHubResponseError("response was not JSON", request, response.status);
  }
}

function validate<T>(body: unknown, schema: z.ZodType<T>, request: RequestInfo, status: number): T {
  const result = schema.safeParse(body);
  if (!result.success) throw GitHubResponseError.fromZod(result.error, request, status);
  return result.data;
}

/**
 * GitHub's own `message` field, with the token redacted, control characters removed and shortened, or "" if there is
 * none. Never the raw body, which could hold anything. Redaction runs first, so a cut can't split the token.
 */
async function errorMessage(response: Response, token: string, signal: AbortSignal): Promise<string> {
  try {
    const body = (await withSignal(signal, () => new Error("timed out"), response.json())) as unknown;
    if (typeof body === "object" && body !== null && "message" in body && typeof body.message === "string") {
      return stripControl(redact(body.message, [token])).replace(/\s+/g, " ").trim().slice(0, MAX_MESSAGE_LENGTH);
    }
  } catch {
    // Not JSON: the status alone is enough.
  }
  return "";
}
