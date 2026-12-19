import type { SafeRules } from "./rules.js";

/** One open Sonar issue, with its file path taken from the component key. */
export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly type: string;
  readonly file: string;
  readonly line: number | undefined;
  readonly message: string;
}

export interface ScoutSkip {
  readonly key: string;
  readonly reason: string;
}

export interface ScoutResult {
  readonly selected: readonly SonarIssue[];
  readonly skipped: readonly ScoutSkip[];
}

const SEVERITY_RANK: Readonly<Record<string, number>> = {
  BLOCKER: 5,
  CRITICAL: 4,
  MAJOR: 3,
  MINOR: 2,
  INFO: 1,
};

/** Returns the path (relative to the repo root) when it matches a denied pattern, else undefined. */
export function deniedPathReason(path: string, rules: SafeRules): string | undefined {
  const normalized = path.replaceAll("\\", "/");
  const hit = rules.deniedPathPatterns.find((pattern) => pattern.test(normalized));
  return hit === undefined ? undefined : `denied path ${normalized}`;
}

/**
 * The deterministic first pass. Filters by allowlisted rule, issue type and severity, the denied paths,
 * and the ledger of issues already attempted. Then it orders by severity and applies the cap.
 * The model rates only what this returns, and it cannot add an issue.
 */
export function scoutCandidates(
  issues: readonly SonarIssue[],
  rules: SafeRules,
  cap: number,
  attempted: ReadonlySet<string>,
): ScoutResult {
  const skipped: ScoutSkip[] = [];
  const eligible: SonarIssue[] = [];
  for (const issue of issues) {
    const reason = skipReason(issue, rules, attempted);
    if (reason === undefined) {
      eligible.push(issue);
    } else {
      skipped.push({ key: issue.key, reason });
    }
  }
  eligible.sort((a, b) => {
    const rank = (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0);
    return rank !== 0 ? rank : a.key.localeCompare(b.key);
  });
  const selected = eligible.slice(0, Math.max(0, cap));
  for (const issue of eligible.slice(selected.length)) {
    skipped.push({ key: issue.key, reason: "over the nightly cap" });
  }
  return { selected, skipped };
}

function skipReason(issue: SonarIssue, rules: SafeRules, attempted: ReadonlySet<string>): string | undefined {
  if (attempted.has(issue.key)) {
    return "already attempted";
  }
  if (isSecurityIssue(issue)) {
    return "security issue, never auto-fixed";
  }
  if (rules.deniedRulePatterns.some((pattern) => pattern.test(issue.rule))) {
    return `rule ${issue.rule} never auto-fixed`;
  }
  if (!rules.allowedRules.includes(issue.rule)) {
    return `rule ${issue.rule} not allowlisted`;
  }
  if (!rules.allowedIssueTypes.includes(issue.type)) {
    return `type ${issue.type} not allowed`;
  }
  if (!rules.allowedSeverities.includes(issue.severity)) {
    return `severity ${issue.severity} not allowed`;
  }
  return deniedPathReason(issue.file, rules);
}

/** Sonar security issues: vulnerabilities, security hotspots and the jssecurity rules. The crew never attempts them. */
export function isSecurityIssue(issue: SonarIssue): boolean {
  return issue.type === "VULNERABILITY" || issue.type === "SECURITY_HOTSPOT" || issue.rule.startsWith("jssecurity:");
}

/** Paths under committed dependencies or build output, at any depth. */
export function isThirdParty(path: string): boolean {
  return /(^|\/)(node_modules|dist)\//.test(path.replaceAll("\\", "/"));
}

/**
 * BLOCKER and CRITICAL security issues in Civic_Track's own code, listed under "Needs you" every morning.
 * Reported only, never attempted. Third-party paths are left to committedDependenciesNote.
 */
export function needsYouSecurity(issues: readonly SonarIssue[]): SonarIssue[] {
  return issues.filter(
    (issue) =>
      isSecurityIssue(issue) &&
      (issue.severity === "BLOCKER" || issue.severity === "CRITICAL") &&
      !isThirdParty(issue.file),
  );
}

/** One "Needs you" line for node_modules/ committed to the repo, counting every open finding under it. */
export function committedDependenciesNote(issues: readonly SonarIssue[]): string | undefined {
  const count = issues.filter((issue) => /(^|\/)node_modules\//.test(issue.file.replaceAll("\\", "/"))).length;
  return count === 0
    ? undefined
    : `node_modules/ is committed to the repo (${String(count)} Sonar findings in third-party code) - remove it from git and rely on package-lock.json`;
}
