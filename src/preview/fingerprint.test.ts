import { describe, expect, it } from "vitest";
import { compareFingerprints, GENERIC_CAUSE, parseFingerprint } from "./fingerprint.js";

const hash = (char: string): string => char.repeat(40);
const make = (top: string, sources: { id?: string; filePath?: string; hash?: string }[]): string => JSON.stringify({ hash: hash(top), sources });
const read = (text: string) => {
  const parsed = parseFingerprint(text);
  if (parsed === undefined) throw new Error("did not parse");
  return parsed;
};

describe("parseFingerprint", () => {
  it.each([["not json", "{"], ["no hash", "{}"], ["short hash", '{"hash":"abc"}'], ["an array", "[]"], ["a number hash", '{"hash":1}']])(
    "rejects %s",
    (_name, text) => {
      expect(parseFingerprint(text)).toBeUndefined();
    },
  );

  it("accepts the shape @expo/fingerprint writes, with extra fields", () => {
    expect(parseFingerprint(make("a", [{ id: "x", hash: "1" }]))?.hash).toBe(hash("a"));
    expect(parseFingerprint(JSON.stringify({ hash: hash("a"), sources: [], extra: true }))).toBeDefined();
  });
});

describe("compareFingerprints", () => {
  it("matches on equal hashes", () => {
    expect(compareFingerprints(read(make("a", [])), read(make("a", [{ id: "other", hash: "9" }])))).toEqual({ kind: "match" });
  });

  it("names a package that was added", () => {
    const installed = read(make("a", [{ filePath: "node_modules/expo-camera", hash: "1" }]));
    const current = read(make("b", [{ filePath: "node_modules/expo-camera", hash: "1" }, { filePath: "node_modules/react-native-maps/package.json", hash: "2" }]));
    expect(compareFingerprints(installed, current)).toEqual({ kind: "differs", causes: ["react-native-maps"] });
  });

  it("names the package in a pnpm path, scoped or not, not `.pnpm`", () => {
    const installed = read(make("a", []));
    const current = read(
      make("b", [
        { filePath: "node_modules/.pnpm/react-native-maps@1.0.0/node_modules/react-native-maps", hash: "1" },
        { filePath: "node_modules/.pnpm/@stripe+stripe-react-native@0.1.0/node_modules/@stripe/stripe-react-native/package.json", hash: "1" },
      ]),
    );
    expect(compareFingerprints(installed, current)).toEqual({ kind: "differs", causes: ["@stripe/stripe-react-native", "react-native-maps"] });
  });

  it("names a scoped package whose version changed, and one that was removed", () => {
    const installed = read(make("a", [{ filePath: "node_modules/@stripe/stripe-react-native", hash: "1" }, { filePath: "node_modules/gone-pkg", hash: "1" }]));
    const current = read(make("b", [{ filePath: "node_modules/@stripe/stripe-react-native", hash: "2" }]));
    expect(compareFingerprints(installed, current)).toEqual({ kind: "differs", causes: ["@stripe/stripe-react-native", "gone-pkg"] });
  });

  it("says only the fixed phrase for a change that names no package", () => {
    const installed = read(make("a", [{ id: "expoConfig", hash: "1" }]));
    const current = read(make("b", [{ id: "expoConfig", hash: "2" }]));
    expect(compareFingerprints(installed, current)).toEqual({ kind: "differs", causes: [GENERIC_CAUSE] });
  });

  it("never shows a path or id that isn't a package name", () => {
    const installed = read(make("a", []));
    const current = read(make("b", [{ filePath: "node_modules/Bad Name\n<script>", hash: "1" }, { id: "![x](http://evil.example)", hash: "1" }]));
    const result = compareFingerprints(installed, current);
    expect(result).toEqual({ kind: "differs", causes: [GENERIC_CAUSE] });
  });

  it("differs even when the sources can't say why", () => {
    expect(compareFingerprints(read(make("a", [])), read(make("b", [])))).toEqual({ kind: "differs", causes: [GENERIC_CAUSE] });
  });
});
