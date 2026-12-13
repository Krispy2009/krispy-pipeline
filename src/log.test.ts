import { describe, expect, it } from "vitest";
import { createLogger, redactSecrets } from "./log.js";

// Built at run time, so no token-shaped literal sits in the repo for gitleaks to flag.
const body = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
const SHAPES = [`ghp_${body}`, `gho_${body}`, `ghu_${body}`, `ghs_${body}`, `ghr_${body}`, `github_pat_${body}_${body}`];

function lines(): { out: string[]; write: (line: string) => void } {
  const out: string[] = [];
  return { out, write: (line) => void out.push(line) };
}

describe("redactSecrets", () => {
  it.each(SHAPES)("masks %s", (token) => {
    const text = redactSecrets(`using ${token} now`);
    expect(text).toBe("using [redacted] now");
  });

  it("masks a bearer header", () => {
    expect(redactSecrets("Authorization: Bearer abc.def-123=")).toBe("Authorization: Bearer [redacted]");
    expect(redactSecrets("authorization: bearer abc123")).toBe("authorization: Bearer [redacted]");
  });

  it("masks exact secrets that have no recognisable shape", () => {
    expect(redactSecrets("key is hunter2-hunter2", ["hunter2-hunter2"])).toBe("key is [redacted]");
  });

  it("strips control characters, so an escape sequence or a newline can't forge a log line", () => {
    expect(redactSecrets("a\nb\u001b[31mc")).toBe("a b [31mc");
  });

  it("leaves ordinary text alone", () => {
    expect(redactSecrets("run #7 finished: done")).toBe("run #7 finished: done");
  });
});

describe("the terminal format", () => {
  const ESC = "\u001b";
  const now = (): Date => new Date(2026, 0, 2, 9, 5, 7);

  it("writes a time, the mark's icon and key=value fields, without printing the mark or absent values", () => {
    const { out, write } = lines();
    createLogger({ write, now, format: "terminal", colour: false }).info("run started: build", {
      mark: "build",
      repo: "acme/widgets",
      issue: 7,
      pr: undefined,
    });
    expect(out).toEqual(["09:05:07 🔨 run started: build  repo=acme/widgets issue=7"]);
  });

  it("colours by mark, and a warning or an error by its level", () => {
    const { out, write } = lines();
    const log = createLogger({ write, now, format: "terminal", colour: true });
    log.info("run finished", { mark: "done" });
    log.error("lost", { mark: "alarm" });
    log.warn("refused", { mark: "handback" });
    expect(out[0]).toContain(`✅ ${ESC}[32mrun finished${ESC}[0m`);
    expect(out[1]).toContain(`🚨 ${ESC}[31merror: lost${ESC}[0m`);
    expect(out[2]).toContain(`🙋 ${ESC}[33mwarn: refused${ESC}[0m`);
  });

  it("masks tokens and strips escape sequences in the message and the fields", () => {
    const { out, write } = lines();
    createLogger({ write, now, format: "terminal", colour: false, secrets: ["s3cret-value"] }).warn(`a ${SHAPES[0]}\n${ESC}[31mb`, {
      detail: `Bearer ${body}`,
      nested: { token: SHAPES[5] },
      error: new Error("bad s3cret-value"),
    });
    expect(out[0]).not.toContain(body);
    expect(out[0]).not.toContain("s3cret-value");
    expect(out[0]).not.toContain("\n");
    expect(out[0]).not.toContain(ESC);
    expect(out[0]).toContain("error=bad [redacted]");
  });

  it("survives a field that can't be serialised", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const { out, write } = lines();
    createLogger({ write, now, format: "terminal", colour: false }).info("x", { cyclic, issue: 7 });
    expect(out).toEqual(["09:05:07 🔹 x  cyclic=? issue=7"]);
  });
});

describe("createLogger", () => {
  it("leaves the mark and any colour out of the journal format", () => {
    const { out, write } = lines();
    createLogger({ write, colour: true }).info("run started", { mark: "build", issue: 7 });
    expect(out).toEqual(['<6>info: run started {"issue":7}']);
  });

  it("masks a token-shaped string in the message and in fields", () => {
    const { out, write } = lines();
    const log = createLogger({ write });
    log.error(`failed with ${SHAPES[0]}`, { detail: `Bearer ${body}`, nested: { token: SHAPES[5] } });
    expect(out).toHaveLength(1);
    expect(out[0]).not.toContain(body);
    expect(out[0]).toContain("[redacted]");
  });

  it("masks configured secrets", () => {
    const { out, write } = lines();
    createLogger({ write, secrets: ["s3cret-value"] }).info("x s3cret-value y");
    expect(out[0]).toBe("<6>info: x [redacted] y");
  });

  it("prefixes the syslog priority for journald", () => {
    const { out, write } = lines();
    const log = createLogger({ write });
    log.info("a");
    log.warn("b");
    log.error("c");
    expect(out).toEqual(["<6>info: a", "<4>warn: b", "<3>error: c"]);
  });

  it("writes an error field as its message only, without a stack", () => {
    const { out, write } = lines();
    createLogger({ write }).warn("oops", { error: new Error("bad thing") });
    expect(out[0]).toBe('<4>warn: oops {"error":"bad thing"}');
  });

  it("survives fields that can't be serialised and a sink that throws", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const { out, write } = lines();
    createLogger({ write }).info("x", cyclic);
    expect(out[0]).toBe("<6>info: x {}");
    expect(() =>
      createLogger({
        write: () => {
          throw new Error("sink down");
        },
      }).info("x"),
    ).not.toThrow();
  });
});
