import { describe, expect, it } from "vitest";
import { loadSafeRules } from "../src/rules.js";
import { committedDependenciesNote, deniedPathReason, needsYouSecurity, scoutCandidates, type SonarIssue } from "../src/scout.js";

const rules = loadSafeRules(JSON.stringify({
  allowedRules: ["typescript:S1192", "typescript:S3776"],
  allowedIssueTypes: ["CODE_SMELL"],
  allowedSeverities: ["MINOR", "MAJOR", "CRITICAL"],
  deniedPathPatterns: ["(^|/)auth/", "(^|\\\\)\\.env(\\..*)?$", "(^|/)node_modules/", "(^|/)dist/"],
  deniedRulePatterns: ["^jssecurity:", "(^|:)S2077$"],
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

describe("needsYouSecurity", () => {
  it("lists only BLOCKER and CRITICAL security issues", () => {
    const listed = needsYouSecurity([
      issue({ key: "b", rule: "jssecurity:S3649", type: "VULNERABILITY", severity: "BLOCKER" }),
      issue({ key: "c", rule: "jssecurity:S2083", type: "SECURITY_HOTSPOT", severity: "CRITICAL" }),
      issue({ key: "m", rule: "jssecurity:S5852", type: "VULNERABILITY", severity: "MAJOR" }),
      issue({ key: "n", rule: "typescript:S1192", type: "CODE_SMELL", severity: "BLOCKER" }),
    ]);
    expect(listed.map((s) => s.key)).toEqual(["b", "c"]);
  });

  it("leaves out third-party node_modules and dist findings", () => {
    const listed = needsYouSecurity([
      issue({ key: "a", rule: "python:S4790", type: "SECURITY_HOTSPOT", severity: "CRITICAL", file: "server/node_modules/x/a.py" }),
      issue({ key: "d", rule: "jssecurity:S3649", type: "VULNERABILITY", severity: "BLOCKER", file: "dist/app.js" }),
      issue({ key: "c", rule: "jssecurity:S3649", type: "VULNERABILITY", severity: "BLOCKER", file: "server/src/simple-server.js" }),
    ]);
    expect(listed.map((s) => s.key)).toEqual(["c"]);
  });

  it("writes one node_modules note counting all findings under it", () => {
    const note = committedDependenciesNote([
      issue({ key: "a", file: "server/node_modules/x/a.py" }),
      issue({ key: "y", file: "node_modules/y.js" }),
      issue({ key: "z", file: "src/app.ts" }),
    ]);
    expect(note).toBe("node_modules/ is committed to the repo (2 Sonar findings in third-party code) - remove it from git and rely on package-lock.json");
    expect(committedDependenciesNote([issue({ key: "z", file: "src/app.ts" })])).toBeUndefined();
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

  it("never attempts security issues, denied rules or node_modules and dist paths", () => {
    const result = scoutCandidates(
      [
        issue({ key: "s1", rule: "jssecurity:S3649", type: "VULNERABILITY", severity: "BLOCKER" }),
        issue({ key: "s2", rule: "typescript:S1192", type: "SECURITY_HOTSPOT" }),
        issue({ key: "r", rule: "typescript:S2077" }),
        issue({ key: "n", file: "node_modules/x/index.ts" }),
        issue({ key: "d", file: "dist/app.js" }),
      ],
      rules,
      5,
      new Set(),
    );
    expect(result.selected).toEqual([]);
    expect(result.skipped.map((s) => s.reason)).toEqual([
      "security issue, never auto-fixed",
      "security issue, never auto-fixed",
      "rule typescript:S2077 never auto-fixed",
      expect.stringContaining("denied path node_modules/x/index.ts"),
      expect.stringContaining("denied path dist/app.js"),
    ]);
  });

  it("selects nothing when the cap is zero", () => {
    const result = scoutCandidates([issue({ key: "a", severity: "MAJOR" })], rules, 0, new Set());
    expect(result.selected).toEqual([]);
    expect(result.skipped[0]?.reason).toBe("over the nightly cap");
  });
});
