import { describe, expect, it } from "vitest";
import { loadSafeRules } from "../src/rules.js";
import { deniedPathReason, scoutCandidates, type SonarIssue } from "../src/scout.js";

const rules = loadSafeRules(JSON.stringify({
  allowedRules: ["typescript:S1192", "typescript:S3776"],
  allowedIssueTypes: ["CODE_SMELL"],
  allowedSeverities: ["MINOR", "MAJOR", "CRITICAL"],
  deniedPathPatterns: ["(^|/)auth/", "(^|\\\\)\\.env(\\..*)?$"],
  maxFilesPerDiff: 1,
  maxDiffLines: 200,
}));

function issue(overrides: Partial<SonarIssue> & { key: string }): SonarIssue {
  return {
    rule: "typescript:S1192",
    severity: "MINOR",
    type: "CODE_SMELL",
    file: "src/app.ts",
    line: 10,
    message: "m",
    ...overrides,
  };
}

describe("deniedPathReason", () => {
  it("denies a matching path and normalizes Windows separators", () => {
    expect(deniedPathReason("src/auth/x.ts", rules)).toContain("src/auth/x.ts");
    expect(deniedPathReason("src\\auth\\x.ts", rules)).toContain("src/auth/x.ts");
  });

  it("returns undefined for an allowed path", () => {
    expect(deniedPathReason("src/app.ts", rules)).toBeUndefined();
  });
});

describe("scoutCandidates", () => {
  it("skips issues whose rule, type, severity or path is not allowed", () => {
    const result = scoutCandidates(
      [
        issue({ key: "a", rule: "x:unknown" }),
        issue({ key: "b", type: "BUG" }),
        issue({ key: "c", severity: "INFO" }),
        issue({ key: "d", file: "src/auth/token.ts" }),
      ],
      rules,
      5,
      new Set(),
    );
    expect(result.selected).toEqual([]);
    expect(result.skipped.map((s) => s.reason)).toEqual([
      "rule x:unknown not allowlisted",
      "type BUG not allowed",
      "severity INFO not allowed",
      expect.stringContaining("denied path"),
    ]);
  });

  it("orders by severity then key and applies the cap", () => {
    const result = scoutCandidates(
      [
        issue({ key: "z", severity: "MINOR" }),
        issue({ key: "y", severity: "CRITICAL" }),
        issue({ key: "x", severity: "MAJOR" }),
        issue({ key: "w", severity: "CRITICAL" }),
      ],
      rules,
      2,
      new Set(),
    );
    expect(result.selected.map((s) => s.key)).toEqual(["w", "y"]);
    expect(result.skipped).toEqual([
      { key: "x", reason: "over the nightly cap" },
      { key: "z", reason: "over the nightly cap" },
    ]);
  });

  it("skips issues already attempted in an earlier night", () => {
    const result = scoutCandidates([issue({ key: "a" })], rules, 5, new Set(["a"]));
    expect(result.selected).toEqual([]);
    expect(result.skipped).toEqual([{ key: "a", reason: "already attempted" }]);
  });

  it("selects nothing when the cap is zero", () => {
    const result = scoutCandidates([issue({ key: "a", severity: "MAJOR" })], rules, 0, new Set());
    expect(result.selected).toEqual([]);
    expect(result.skipped[0]?.reason).toBe("over the nightly cap");
  });
});
