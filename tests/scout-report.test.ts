import { describe, expect, it } from "vitest";
import { parseSafeRules } from "../src/rules.js";
import type { SonarIssue } from "../src/scout.js";
import { buildScoutReport, formatScoutReport, riskOf } from "../src/scout-report.js";

const rules = parseSafeRules({
  allowedRules: ["typescript:S7773"],
  allowedIssueTypes: ["CODE_SMELL", "BUG"],
  allowedSeverities: ["MINOR", "MAJOR", "CRITICAL", "BLOCKER"],
  deniedPathPatterns: ["(^|/)\\.env(\\..*)?$", "(^|/)node_modules/"],
  maxFilesPerDiff: 1,
  maxDiffLines: 200,
});

function issue(key: string, overrides: Partial<SonarIssue> = {}): SonarIssue {
  return {
    key,
    rule: "typescript:S7773",
    severity: "MAJOR",
    type: "CODE_SMELL",
    file: "server/src/app.ts",
    line: 12,
    message: "Use a modern API",
    ...overrides,
  };
}

describe("Scout report", () => {
  it("maps severity to a risk label", () => {
    expect(riskOf("BLOCKER")).toBe("high");
    expect(riskOf("MAJOR")).toBe("medium");
    expect(riskOf("MINOR")).toBe("low");
  });

  it("picks by severity under the cap and lists the security issues under Needs you", () => {
    const issues = [
      issue("AX1", { severity: "MINOR" }),
      issue("AX2", { severity: "CRITICAL" }),
      issue("AX3", { type: "VULNERABILITY", rule: "jssecurity:S2612", severity: "BLOCKER", file: "server/src/auth.ts", line: 4 }),
      issue("AX4", { file: "server/node_modules/x/index.js" }),
    ];
    const report = buildScoutReport(issues, rules, 1, new Set());
    expect(report.picks.map((pick) => pick.key)).toEqual(["AX2"]);
    expect(report.skipped.get("over the nightly cap")).toBe(1);
    expect(report.needsYou).toEqual([
      "AX3 jssecurity:S2612 server/src/auth.ts:4 (BLOCKER VULNERABILITY): security issue, reported only",
      "node_modules/ is committed to the repo (1 Sonar findings in third-party code) - remove it from git and rely on package-lock.json",
    ]);
  });

  it("leaves out issues already in the ledger", () => {
    const report = buildScoutReport([issue("AX1"), issue("AX2")], rules, 5, new Set(["AX1"]));
    expect(report.picks.map((pick) => pick.key)).toEqual(["AX2"]);
  });

  it("formats picks, skips and an empty Needs you list", () => {
    const text = formatScoutReport(buildScoutReport([issue("AX1")], rules, 5, new Set()));
    expect(text).toContain("Scout would pick 1 issue(s) tonight:");
    expect(text).toContain("AX1  typescript:S7773  server/src/app.ts:12  Use a modern API  risk=medium");
    expect(text).toContain("Needs you:\n  (none)");
  });
});
