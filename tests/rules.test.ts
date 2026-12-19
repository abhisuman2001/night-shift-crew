import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadSafeRules, parseSafeRules } from "../src/rules.js";

const valid = {
  allowedRules: ["typescript:S1234"],
  allowedIssueTypes: ["CODE_SMELL"],
  allowedSeverities: ["MAJOR"],
  deniedPathPatterns: ["(^|/)auth/"],
  maxFilesPerDiff: 1,
  maxDiffLines: 200,
};

describe("safe rules", () => {
  it("loads the committed config/safe-rules.json", () => {
    const rules = loadSafeRules(readFileSync("config/safe-rules.json", "utf8"));
    expect(rules.maxFilesPerDiff).toBe(1);
    expect(rules.deniedPathPatterns.length).toBeGreaterThan(0);
  });

  it("compiles denied path patterns into regular expressions", () => {
    const rules = parseSafeRules(valid);
    expect(rules.deniedPathPatterns[0]?.test("src/auth/login.ts")).toBe(true);
  });

  it("rejects a non-object document", () => {
    expect(() => parseSafeRules([])).toThrow("must be an object");
    expect(() => parseSafeRules(null)).toThrow("must be an object");
  });

  it("names the field when an array field is malformed", () => {
    expect(() => parseSafeRules({ ...valid, allowedRules: [1] })).toThrow("allowedRules");
  });

  it("rejects a non-positive or fractional cap", () => {
    expect(() => parseSafeRules({ ...valid, maxDiffLines: 0 })).toThrow("maxDiffLines");
    expect(() => parseSafeRules({ ...valid, maxFilesPerDiff: 1.5 })).toThrow("maxFilesPerDiff");
  });

  it("rejects an invalid regular expression pattern", () => {
    expect(() => parseSafeRules({ ...valid, deniedPathPatterns: ["("] })).toThrow("invalid denied path pattern");
  });

  it("rejects text that is not JSON", () => {
    expect(() => loadSafeRules("{")).toThrow();
  });
});
