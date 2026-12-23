import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createGitHubClient, GITHUB_API, MAX_ETAG_ENTRIES } from "./client.js";
import { GitHubApiError, GitHubGraphQLError, GitHubResponseError, RateLimitedError, redact } from "./errors.js";
import { GH_TOKEN_MESSAGE, PROVIDER_TOKEN_MESSAGE, TokenUnavailableError, type TokenProvider } from "./token.js";

const TOKEN = "ghp_FAKEtoken1111111111111111111111111111";
const tokens: TokenProvider = { getToken: async () => TOKEN };
const NOW = Date.UTC(2026, 10, 21, 5, 0, 0);

const issueSchema = z.object({ number: z.number(), title: z.string() });
const issue = { number: 7, title: "Add widgets" };
const PATH = "/repos/acme/widgets/issues/7";

interface Call {
  url: string;
  init: RequestInit;
}

function stub(...responses: (Response | (() => Response) | Error)[]): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    const next = responses.shift();
    if (next === undefined) throw new Error("unexpected request");
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next() : next;
  }) as typeof fetch;
  return { fetch: fetchStub, calls };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function header(call: Call | undefined, name: string): string | null {
  return new Headers(call?.init.headers).get(name);
}

async function caught(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected to throw");
}

function expectNoToken(err: Error): void {
  const text = [err.message, err.stack ?? "", String(err.cause ?? ""), JSON.stringify(err)].join("\n");
  expect(text).not.toContain(TOKEN);
}

describe("createGitHubClient", () => {
  it("get validates and returns data", async () => {
    const { fetch, calls } = stub(json(issue));
    const client = createGitHubClient({ tokens, fetch });
    await expect(client.get(PATH, issueSchema)).resolves.toEqual({ data: issue, unchanged: false });
    expect(calls[0]?.url).toBe(`${GITHUB_API}${PATH}`);
    expect(calls[0]?.init.method).toBe("GET");
  });

  it("sends the bearer token from the provider and GitHub's headers", async () => {
    const { fetch, calls } = stub(json(issue));
    await createGitHubClient({ tokens, fetch }).get(PATH, issueSchema);
    expect(header(calls[0], "authorization")).toBe(`Bearer ${TOKEN}`);
    expect(header(calls[0], "accept")).toBe("application/vnd.github+json");
    expect(header(calls[0], "x-github-api-version")).toBe("2022-11-28");
    expect(header(calls[0], "user-agent")).toBe("krispy-pipeline");
  });

  it("post sends a JSON body and validates the response", async () => {
    const comment = { id: 1, body: "hello" };
    const { fetch, calls } = stub(json(comment, 201));
    const client = createGitHubClient({ tokens, fetch });
    const result = await client.post(`${PATH}/comments`, { body: "hello" }, z.object({ id: z.number(), body: z.string() }));
    expect(result).toEqual(comment);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBe(JSON.stringify({ body: "hello" }));
    expect(header(calls[0], "content-type")).toBe("application/json");
    expect(header(calls[0], "authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("put sends a JSON body with PUT and validates the response", async () => {
    const { fetch, calls } = stub(json({ merged: true, sha: "c".repeat(40) }));
    const client = createGitHubClient({ tokens, fetch });
    const body = { sha: "a".repeat(40), merge_method: "squash" };
    const result = await client.put("/repos/acme/widgets/pulls/30/merge", body, z.object({ merged: z.boolean(), sha: z.string() }));
    expect(result).toEqual({ merged: true, sha: "c".repeat(40) });
    expect(calls[0]?.url).toBe(`${GITHUB_API}/repos/acme/widgets/pulls/30/merge`);
    expect(calls[0]?.init.method).toBe("PUT");
    expect(calls[0]?.init.body).toBe(JSON.stringify(body));
    expect(header(calls[0], "authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("patch sends a JSON body with PATCH and reports a refusal with its status", async () => {
    const { fetch, calls } = stub(json(issue), json({ message: "Not Found" }, 404));
    const client = createGitHubClient({ tokens, fetch });
    await expect(client.patch(PATH, { body: "new" }, issueSchema)).resolves.toEqual(issue);
    expect(calls[0]?.init.method).toBe("PATCH");
    expect(calls[0]?.init.body).toBe(JSON.stringify({ body: "new" }));
    expect(calls[0]?.init.redirect).toBe("manual");
    const err = await caught(client.patch(PATH, {}, z.unknown()));
    expect((err as GitHubApiError).status).toBe(404);
  });

  it("put reports GitHub's refusal with its status", async () => {
    const { fetch } = stub(json({ message: "Head branch was modified. Review and try the merge again." }, 409));
    const err = await caught(createGitHubClient({ tokens, fetch }).put("/repos/acme/widgets/pulls/30/merge", {}, z.unknown()));
    expect(err).toBeInstanceOf(GitHubApiError);
    expect((err as GitHubApiError).status).toBe(409);
    expect(err.message).toBe("PUT /repos/acme/widgets/pulls/30/merge: HTTP 409 (Head branch was modified. Review and try the merge again.)");
  });

  it("graphql posts the query and variables to /graphql and returns the validated data", async () => {
    const { fetch, calls } = stub(json({ data: { viewer: { id: 1 } } }));
    const client = createGitHubClient({ tokens, fetch });
    const data = await client.graphql("query { viewer { id } }", { n: 1 }, z.object({ viewer: z.object({ id: z.number() }) }));
    expect(data).toEqual({ viewer: { id: 1 } });
    expect(calls[0]?.url).toBe(`${GITHUB_API}/graphql`);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBe(JSON.stringify({ query: "query { viewer { id } }", variables: { n: 1 } }));
  });

  it("graphql throws on a 200 that carries errors, even with partial data, and keeps only the error types", async () => {
    const { fetch } = stub(json({ data: { viewer: { id: 1 } }, errors: [{ type: "NOT_FOUND", message: `secret ${TOKEN}` }] }));
    const err = await caught(createGitHubClient({ tokens, fetch }).graphql("query { viewer { id } }", {}, z.unknown()));
    expect(err).toBeInstanceOf(GitHubGraphQLError);
    expect(err.message).toBe("POST /graphql: GraphQL errors (NOT_FOUND)");
    expectNoToken(err);
  });

  it("graphql treats an empty errors list as no errors", async () => {
    const { fetch } = stub(json({ data: { ok: true }, errors: [] }));
    await expect(createGitHubClient({ tokens, fetch }).graphql("query { ok }", {}, z.object({ ok: z.boolean() }))).resolves.toEqual({ ok: true });
  });

  it("graphql validates the data against the schema", async () => {
    const { fetch } = stub(json({ data: { viewer: null } }));
    const err = await caught(createGitHubClient({ tokens, fetch }).graphql("query { viewer { id } }", {}, z.object({ viewer: z.object({ id: z.number() }) })));
    expect(err).toBeInstanceOf(GitHubResponseError);
  });

  it.each([
    ["put", (client: ReturnType<typeof createGitHubClient>) => client.put(PATH, {}, z.unknown())],
    ["graphql", (client: ReturnType<typeof createGitHubClient>) => client.graphql("query { x }", {}, z.unknown())],
  ])("%s never leaks the token from an error message", async (_name, call) => {
    const { fetch } = stub(json({ message: `bad token ${TOKEN}` }, 401));
    const err = await caught(call(createGitHubClient({ tokens, fetch })));
    expect(err.message).toContain("[redacted]");
    expectNoToken(err);
  });

  it.each(["repos/acme/widgets", "//evil.example/x", "/\\evil.example", "https://evil.example/x", "/\t/evil.example/x"])(
    "rejects path %s before asking for a token",
    async (path) => {
      let asked = false;
      const { fetch, calls } = stub();
      const client = createGitHubClient({ tokens: { getToken: async () => ((asked = true), TOKEN) }, fetch });
      await expect(client.get(path, issueSchema)).rejects.toBeInstanceOf(GitHubApiError);
      expect(asked).toBe(false);
      expect(calls).toHaveLength(0);
    },
  );

  it("refuses to follow redirects, so the token is never re-sent to another host", async () => {
    const calls: Call[] = [];
    // Behaves like a fetch that would follow a 301 to another origin with the same headers, unless told not to.
    const following = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      if (init?.redirect === "manual") {
        return new Response(null, { status: 301, headers: { location: "https://evil.example/moved" } });
      }
      calls.push({ url: "https://evil.example/moved", init: init ?? {} });
      return json(issue);
    }) as typeof fetch;
    const client = createGitHubClient({ tokens, fetch: following });
    const err = await caught(client.get(PATH, issueSchema));
    expect(err).toBeInstanceOf(GitHubApiError);
    expect((err as GitHubApiError).status).toBe(301);
    expect(err.message).toBe(
      `GET ${PATH}: HTTP 301 redirect refused (the repository may have been renamed or transferred)`,
    );
    expect(calls.map((c) => c.url)).toEqual([`${GITHUB_API}${PATH}`]);
    await caught(client.post(PATH, {}, z.unknown()));
    expect(calls.every((c) => c.init.redirect === "manual")).toBe(true);
    expectNoToken(err);
  });

  it("treats an opaque redirect response as a refused redirect", async () => {
    const opaque = Object.defineProperty(new Response(null), "type", { value: "opaqueredirect" });
    const { fetch } = stub(opaque);
    const err = await caught(createGitHubClient({ tokens, fetch }).get(PATH, issueSchema));
    expect(err).toBeInstanceOf(GitHubApiError);
    expect(err.message).toContain("redirect refused");
  });

  it("strips control characters from GitHub's message and from schema paths", async () => {
    const { fetch } = stub(
      json({ message: "bad\u001b[31m red\u202e text" }, 422),
      json({ number: 7, title: "x", "\u001b[2Jkey": 1 }),
    );
    const client = createGitHubClient({ tokens, fetch });
    const err = await caught(client.get(PATH, issueSchema));
    expect(err.message).toBe(`GET ${PATH}: HTTP 422 (bad [31m red text)`);
    const strict = z.object({ number: z.number(), title: z.string() }).strict();
    const shape = await caught(client.get("/repos/acme/widgets/issues/9", strict));
    expect(shape).toBeInstanceOf(GitHubResponseError);
    // eslint-disable-next-line no-control-regex
    expect(shape.message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });

  describe("ETags", () => {
    it("second get sends If-None-Match with the stored ETag", async () => {
      const { fetch, calls } = stub(json(issue, 200, { etag: '"abc"' }), new Response(null, { status: 304 }));
      const client = createGitHubClient({ tokens, fetch });
      await client.get(PATH, issueSchema);
      await client.get(PATH, issueSchema);
      expect(header(calls[0], "if-none-match")).toBeNull();
      expect(header(calls[1], "if-none-match")).toBe('"abc"');
    });

    it("304 returns the cached data marked unchanged", async () => {
      const { fetch } = stub(json(issue, 200, { etag: '"abc"' }), new Response(null, { status: 304 }));
      const client = createGitHubClient({ tokens, fetch });
      await client.get(PATH, issueSchema);
      await expect(client.get(PATH, issueSchema)).resolves.toEqual({ data: issue, unchanged: true });
    });

    it("mutating the data of a 304 does not change what the next 304 returns", async () => {
      const { fetch } = stub(
        json({ nested: { n: 1 } }, 200, { etag: '"a"' }),
        new Response(null, { status: 304 }),
        new Response(null, { status: 304 }),
      );
      const client = createGitHubClient({ tokens, fetch });
      await client.get(PATH, z.unknown());
      const first = (await client.get(PATH, z.unknown())).data as { nested: { n: number } };
      first.nested.n = 99;
      const second = await client.get(PATH, z.unknown());
      expect(second.data).toEqual({ nested: { n: 1 } });
    });

    it("mutating the data of a 200 does not change what a later 304 returns", async () => {
      const { fetch } = stub(json({ nested: { n: 1 } }, 200, { etag: '"a"' }), new Response(null, { status: 304 }));
      const client = createGitHubClient({ tokens, fetch });
      const first = (await client.get(PATH, z.unknown())).data as { nested: { n: number } };
      first.nested.n = 99;
      expect((await client.get(PATH, z.unknown())).data).toEqual({ nested: { n: 1 } });
    });

    it("keeps ETags per path", async () => {
      const other = "/repos/acme/widgets/issues/8";
      const { fetch, calls } = stub(json(issue, 200, { etag: '"a"' }), json(issue, 200, { etag: '"b"' }), json(issue));
      const client = createGitHubClient({ tokens, fetch });
      await client.get(PATH, issueSchema);
      await client.get(other, issueSchema);
      await client.get(PATH, issueSchema);
      expect(header(calls[1], "if-none-match")).toBeNull();
      expect(header(calls[2], "if-none-match")).toBe('"a"');
    });

    it("304 with no cache entry fails closed", async () => {
      const { fetch } = stub(new Response(null, { status: 304 }));
      const err = await caught(createGitHubClient({ tokens, fetch }).get(PATH, issueSchema));
      expect(err).toBeInstanceOf(GitHubApiError);
      expect((err as GitHubApiError).status).toBe(304);
    });

    it("evicts the oldest entry past MAX_ETAG_ENTRIES", async () => {
      const paths = Array.from({ length: MAX_ETAG_ENTRIES + 1 }, (_, i) => `/repos/acme/widgets/issues/${i}`);
      const { fetch, calls } = stub(
        ...paths.map((_, i) => json(issue, 200, { etag: `"e${i}"` })),
        json(issue),
        json(issue),
      );
      const client = createGitHubClient({ tokens, fetch });
      for (const path of paths) await client.get(path, issueSchema);
      await client.get(paths[0] ?? "", issueSchema);
      await client.get(paths[MAX_ETAG_ENTRIES] ?? "", issueSchema);
      expect(header(calls[paths.length], "if-none-match")).toBeNull();
      expect(header(calls[paths.length + 1], "if-none-match")).toBe(`"e${MAX_ETAG_ENTRIES}"`);
    });

    it("a 304 hit counts as recent use for eviction", async () => {
      const paths = Array.from({ length: MAX_ETAG_ENTRIES + 1 }, (_, i) => `/repos/acme/widgets/issues/${i}`);
      const { fetch, calls } = stub(
        ...paths.slice(0, MAX_ETAG_ENTRIES).map((_, i) => json(issue, 200, { etag: `"e${i}"` })),
        new Response(null, { status: 304 }),
        json(issue, 200, { etag: `"e${MAX_ETAG_ENTRIES}"` }),
        new Response(null, { status: 304 }),
        json(issue),
      );
      const client = createGitHubClient({ tokens, fetch });
      for (const path of paths.slice(0, MAX_ETAG_ENTRIES)) await client.get(path, issueSchema);
      await client.get(paths[0] ?? "", issueSchema); // 304: path 0 is now the most recent
      await client.get(paths[MAX_ETAG_ENTRIES] ?? "", issueSchema); // evicts path 1, not path 0
      await expect(client.get(paths[0] ?? "", issueSchema)).resolves.toMatchObject({ unchanged: true });
      await client.get(paths[1] ?? "", issueSchema);
      expect(header(calls.at(-1), "if-none-match")).toBeNull();
    });

    it("cancels the body of a 304", async () => {
      let cancelled = false;
      const body = new ReadableStream({ cancel: () => void (cancelled = true) });
      // A real 304 can't carry a body in the Response constructor, so a 200 is relabelled.
      const notModified = Object.defineProperty(new Response(body), "status", { value: 304 });
      const { fetch } = stub(json(issue, 200, { etag: '"abc"' }), notModified);
      const client = createGitHubClient({ tokens, fetch });
      await client.get(PATH, issueSchema);
      await expect(client.get(PATH, issueSchema)).resolves.toEqual({ data: issue, unchanged: true });
      expect(cancelled).toBe(true);
    });

    it("does not cache a body that failed validation", async () => {
      const { fetch, calls } = stub(json({ number: "x" }, 200, { etag: '"bad"' }), json(issue));
      const client = createGitHubClient({ tokens, fetch });
      await expect(client.get(PATH, issueSchema)).rejects.toBeInstanceOf(GitHubResponseError);
      await client.get(PATH, issueSchema);
      expect(header(calls[1], "if-none-match")).toBeNull();
    });
  });

  describe("rate limits", () => {
    it("403 with x-ratelimit-remaining 0 throws RateLimitedError with the reset time", async () => {
      const reset = NOW / 1000 + 600;
      const { fetch } = stub(
        json({ message: "API rate limit exceeded" }, 403, {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(reset),
        }),
      );
      const err = await caught(createGitHubClient({ tokens, fetch, now: () => NOW }).get(PATH, issueSchema));
      expect(err).toBeInstanceOf(RateLimitedError);
      expect((err as RateLimitedError).resetAt).toEqual(new Date(reset * 1000));
      expect((err as RateLimitedError).status).toBe(403);
    });

    it("429 with retry-after throws RateLimitedError", async () => {
      const { fetch } = stub(json({ message: "slow down" }, 429, { "retry-after": "30" }));
      const err = await caught(createGitHubClient({ tokens, fetch, now: () => NOW }).post(PATH, {}, z.unknown()));
      expect(err).toBeInstanceOf(RateLimitedError);
      expect((err as RateLimitedError).resetAt).toEqual(new Date(NOW + 30_000));
    });

    it("403 with retry-after (secondary limit) throws RateLimitedError", async () => {
      const { fetch } = stub(json({ message: "secondary rate limit" }, 403, { "retry-after": "5" }));
      const err = await caught(createGitHubClient({ tokens, fetch, now: () => NOW }).get(PATH, issueSchema));
      expect(err).toBeInstanceOf(RateLimitedError);
      expect((err as RateLimitedError).resetAt).toEqual(new Date(NOW + 5_000));
    });

    it("429 with an HTTP-date retry-after uses that date", async () => {
      const date = new Date(NOW + 90_000);
      const { fetch } = stub(json({ message: "slow down" }, 429, { "retry-after": date.toUTCString() }));
      const err = await caught(createGitHubClient({ tokens, fetch, now: () => NOW }).get(PATH, issueSchema));
      expect(err).toBeInstanceOf(RateLimitedError);
      expect((err as RateLimitedError).resetAt).toEqual(date);
    });

    it("403 with an HTTP-date retry-after uses that date", async () => {
      const date = new Date(NOW + 30_000);
      const { fetch } = stub(json({ message: "limit" }, 403, { "retry-after": date.toUTCString() }));
      const err = await caught(createGitHubClient({ tokens, fetch, now: () => NOW }).get(PATH, issueSchema));
      expect((err as RateLimitedError).resetAt).toEqual(date);
    });

    it.each(["soon", "", "   ", "-5", "12abc"])("unusable retry-after %j backs off 60 s", async (value) => {
      const { fetch } = stub(json({ message: "slow down" }, 429, { "retry-after": value }));
      const err = await caught(createGitHubClient({ tokens, fetch, now: () => NOW }).get(PATH, issueSchema));
      expect((err as RateLimitedError).resetAt).toEqual(new Date(NOW + 60_000));
    });

    it("403 secondary rate limit with neither header backs off 60 s", async () => {
      const { fetch } = stub(json({ message: "You have exceeded a secondary rate limit." }, 403));
      const err = await caught(createGitHubClient({ tokens, fetch, now: () => NOW }).get(PATH, issueSchema));
      expect(err).toBeInstanceOf(RateLimitedError);
      expect((err as RateLimitedError).resetAt).toEqual(new Date(NOW + 60_000));
    });

    it.each([
      ["x-ratelimit-reset", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1e300" }],
      ["retry-after", { "retry-after": "1e300" }],
    ])("a huge %s falls back to a 60 s back-off", async (_label, headers) => {
      const { fetch } = stub(json({}, 403, headers));
      const err = await caught(createGitHubClient({ tokens, fetch, now: () => NOW }).get(PATH, issueSchema));
      expect(err).toBeInstanceOf(RateLimitedError);
      expect((err as RateLimitedError).resetAt).toEqual(new Date(NOW + 60_000));
    });

    it("bare 429 with no headers backs off 60 s", async () => {
      const { fetch } = stub(json({}, 429));
      const err = await caught(createGitHubClient({ tokens, fetch, now: () => NOW }).get(PATH, issueSchema));
      expect(err).toBeInstanceOf(RateLimitedError);
      expect((err as RateLimitedError).resetAt).toEqual(new Date(NOW + 60_000));
    });

    it("403 with x-ratelimit-remaining 0 but no reset backs off 60 s", async () => {
      const { fetch } = stub(json({}, 403, { "x-ratelimit-remaining": "0" }));
      const err = await caught(createGitHubClient({ tokens, fetch, now: () => NOW }).get(PATH, issueSchema));
      expect(err).toBeInstanceOf(RateLimitedError);
      expect((err as RateLimitedError).resetAt).toEqual(new Date(NOW + 60_000));
    });

    it("cancels the body of a rate-limited response", async () => {
      let cancelled = false;
      const body = new ReadableStream({ cancel: () => void (cancelled = true) });
      const { fetch } = stub(new Response(body, { status: 429, headers: { "retry-after": "1" } }));
      await expect(createGitHubClient({ tokens, fetch }).get(PATH, issueSchema)).rejects.toBeInstanceOf(RateLimitedError);
      expect(cancelled).toBe(true);
    });

    it("403 without rate-limit headers is a plain GitHubApiError", async () => {
      const { fetch } = stub(json({ message: "Resource not accessible by integration" }, 403));
      const err = await caught(createGitHubClient({ tokens, fetch }).get(PATH, issueSchema));
      expect(err).toBeInstanceOf(GitHubApiError);
      expect(err).not.toBeInstanceOf(RateLimitedError);
      expect(err.message).toBe(`GET ${PATH}: HTTP 403 (Resource not accessible by integration)`);
    });
  });

  describe("token never leaks", () => {
    it("from a network error that echoes the token", async () => {
      const { fetch } = stub(new Error(`connect failed, Authorization: Bearer ${TOKEN}`));
      const err = await caught(createGitHubClient({ tokens, fetch }).get(PATH, issueSchema));
      expect(err).toBeInstanceOf(GitHubApiError);
      expect(err.message).toContain("[redacted]");
      expectNoToken(err);
    });

    it.each([
      ["an HTTP error", () => json({ message: "Bad credentials" }, 401)],
      ["a rate limit", () => json({}, 429)],
      ["a non-JSON body", () => new Response("<html>", { status: 200 })],
      ["a schema mismatch", () => json({ number: TOKEN, title: 1 })],
      ["a 304 with no cache", () => new Response(null, { status: 304 })],
    ])("from %s", async (_label, response) => {
      const { fetch } = stub(response);
      const err = await caught(createGitHubClient({ tokens, fetch }).get(PATH, issueSchema));
      expect(err).toBeInstanceOf(GitHubApiError);
      expectNoToken(err);
    });

    it("from a GitHub error message that echoes the token", async () => {
      const { fetch } = stub(json({ message: `bad token ${TOKEN}` }, 401));
      const err = await caught(createGitHubClient({ tokens, fetch }).get(PATH, issueSchema));
      expect(err.message).toBe(`GET ${PATH}: HTTP 401 (bad token [redacted])`);
      expectNoToken(err);
    });

    it("from a long GitHub message where the token straddles the 200-character cut", async () => {
      const { fetch } = stub(json({ message: `${"x".repeat(190)}${TOKEN}` }, 401));
      const err = await caught(createGitHubClient({ tokens, fetch }).get(PATH, issueSchema));
      expect(err.message).toContain("[redacted]");
      expect(err.message).not.toContain(TOKEN.slice(0, 10));
    });

    it("from a body stream that fails mid-read", async () => {
      const body = new ReadableStream({
        pull: (controller) => controller.error(new Error(`socket reset, Authorization: Bearer ${TOKEN}`)),
      });
      const { fetch } = stub(new Response(body, { status: 200 }));
      const err = await caught(createGitHubClient({ tokens, fetch }).get(PATH, issueSchema));
      expect(err).toBeInstanceOf(GitHubApiError);
      expect(err.message).toBe(`GET ${PATH}: could not read the response body`);
      expect(err.cause).toBeUndefined();
      expectNoToken(err);
    });

    it("from a failing token provider, whatever its error says", async () => {
      const { fetch, calls } = stub();
      const failing: TokenProvider = { getToken: async () => Promise.reject(new Error(`boom ${TOKEN}`)) };
      const err = await caught(createGitHubClient({ tokens: failing, fetch }).get(PATH, issueSchema));
      expect(err).toBeInstanceOf(TokenUnavailableError);
      expect(err.message).toBe(PROVIDER_TOKEN_MESSAGE);
      expect(err.cause).toBeUndefined();
      expectNoToken(err);
      expect(calls).toHaveLength(0);
    });

    it("keeps the gh hint when the provider's error carries exactly that message", async () => {
      const failing: TokenProvider = { getToken: async () => Promise.reject(new TokenUnavailableError()) };
      const err = await caught(createGitHubClient({ tokens: failing, fetch: stub().fetch }).get(PATH, issueSchema));
      expect(err).toBeInstanceOf(TokenUnavailableError);
      expect(err.message).toBe(GH_TOKEN_MESSAGE);
    });

    it("builds a new error when a provider throws a TokenUnavailableError with its own text and a cause", async () => {
      const original = new TokenUnavailableError(`boom ${TOKEN}`);
      original.cause = new Error(TOKEN);
      const failing: TokenProvider = { getToken: async () => Promise.reject(original) };
      const err = await caught(createGitHubClient({ tokens: failing, fetch: stub().fetch }).get(PATH, issueSchema));
      expect(err).not.toBe(original);
      expect(err).toBeInstanceOf(TokenUnavailableError);
      expect(err.message).toBe(PROVIDER_TOKEN_MESSAGE);
      expect(err.cause).toBeUndefined();
      expectNoToken(err);
    });
  });
});

describe("timeouts", () => {
  const never = (): Promise<Response> => new Promise(() => undefined);

  it("rejects a request that never answers, even if fetch ignores the signal", async () => {
    const hanging = (async () => never()) as typeof fetch;
    const err = await caught(createGitHubClient({ tokens, fetch: hanging, timeoutMs: 20 }).get(PATH, issueSchema));
    expect(err).toBeInstanceOf(GitHubApiError);
    expect(err.message).toBe(`GET ${PATH}: request timed out after 20 ms`);
    expect((err as GitHubApiError).status).toBeUndefined();
    expectNoToken(err);
  });

  it("applies to post as well", async () => {
    const hanging = (async () => never()) as typeof fetch;
    const err = await caught(createGitHubClient({ tokens, fetch: hanging, timeoutMs: 20 }).post(PATH, {}, z.unknown()));
    expect(err).toBeInstanceOf(GitHubApiError);
    expect(err.message).toContain("timed out");
  });

  it("passes an abort signal to fetch", async () => {
    const { fetch, calls } = stub(json(issue));
    await createGitHubClient({ tokens, fetch }).get(PATH, issueSchema);
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("times out a body that never finishes", async () => {
    const stalled = new Response(new ReadableStream({ start: () => undefined }), { status: 200 });
    const { fetch } = stub(stalled);
    const err = await caught(createGitHubClient({ tokens, fetch, timeoutMs: 20 }).get(PATH, issueSchema));
    expect(err).toBeInstanceOf(GitHubApiError);
    expect(err.message).toContain("timed out");
  });

  it("still gives the status when an error body never finishes", async () => {
    const stalled = new Response(new ReadableStream({ start: () => undefined }), { status: 500 });
    const { fetch } = stub(stalled);
    const err = await caught(createGitHubClient({ tokens, fetch, timeoutMs: 20 }).get(PATH, issueSchema));
    expect((err as GitHubApiError).status).toBe(500);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("rejects timeoutMs %s at creation", (timeoutMs) => {
    expect(() => createGitHubClient({ tokens, fetch: stub().fetch, timeoutMs })).toThrow(RangeError);
  });
});

describe("redact", () => {
  it("replaces every occurrence of each secret", () => {
    expect(redact(`a ${TOKEN} b ${TOKEN}`, [TOKEN])).toBe("a [redacted] b [redacted]");
  });

  it("ignores empty secrets", () => {
    expect(redact("unchanged", [""])).toBe("unchanged");
  });
});
