import type { SafeRules } from "./rules.js";
import { committedDependenciesNote, needsYouSecurity, scoutCandidates, type SonarIssue } from "./scout.js";

export type Risk = "low" | "medium" | "high";

export interface ScoutReport {
  readonly picks: readonly SonarIssue[];
  readonly skipped: ReadonlyMap<string, number>;
  readonly needsYou: readonly string[];
}

/** Severity stands in for risk until a model rating exists. It is a label for the reader, not a guard. */
export function riskOf(severity: string): Risk {
  if (severity === "BLOCKER" || severity === "CRITICAL") {
    return "high";
  }
  return severity === "MAJOR" ? "medium" : "low";
}

/** The deterministic Scout pass plus the "Needs you" lines. Read-only: it writes nothing. */
export function buildScoutReport(issues: readonly SonarIssue[], rules: SafeRules, cap: number, attempted: ReadonlySet<string>): ScoutReport {
  const { selected, skipped } = scoutCandidates(issues, rules, cap, attempted);
  const reasons = new Map<string, number>();
  for (const skip of skipped) {
    reasons.set(skip.reason, (reasons.get(skip.reason) ?? 0) + 1);
  }
  const needsYou = needsYouSecurity(issues).map(
    (issue) => `${issue.key} ${issue.rule} ${issue.file}:${String(issue.line ?? 1)} (${issue.severity} ${issue.type}): security issue, reported only`,
  );
  const dependencies = committedDependenciesNote(issues);
  if (dependencies !== undefined) {
    needsYou.push(dependencies);
  }
  return { picks: selected, skipped: reasons, needsYou };
}

export function formatScoutReport(report: ScoutReport): string {
  const lines: string[] = [];
  lines.push(`Scout would pick ${String(report.picks.length)} issue(s) tonight:`);
  for (const issue of report.picks) {
    lines.push(
      `  ${issue.key}  ${issue.rule}  ${issue.file}:${String(issue.line ?? 1)}  ${issue.message}  risk=${riskOf(issue.severity)}`,
    );
  }
  if (report.picks.length === 0) {
    lines.push("  (none)");
  }
  const skippedTotal = [...report.skipped.values()].reduce((sum, count) => sum + count, 0);
  lines.push(`Skipped ${String(skippedTotal)}:`);
  for (const [reason, count] of report.skipped) {
    lines.push(`  ${String(count)} x ${reason}`);
  }
  lines.push("Needs you:");
  if (report.needsYou.length === 0) {
    lines.push("  (none)");
  }
  for (const line of report.needsYou) {
    lines.push(`  - ${line}`);
  }
  return lines.join("\n");
}
