import type { CheckpointStore } from "./checkpoint-store.js";
import type { LogFields } from "./logger.js";
import type { SafeRules } from "./rules.js";
import { type ScoutSkip, scoutCandidates, type SonarIssue } from "./scout.js";
import { type IssuePorts, runIssueWorkflow } from "./workflow/issue-workflow.js";

export interface ShiftLog {
  event(kind: string, fields: LogFields): Promise<void>;
}

export interface ShiftOptions {
  readonly issues: readonly SonarIssue[];
  readonly rules: SafeRules;
  readonly cap: number;
  readonly attempted: ReadonlySet<string>;
  /** No new issue starts at or after this epoch time in milliseconds. */
  readonly deadlineMs: number;
  readonly now: () => number;
  readonly store: CheckpointStore;
  readonly makePorts: (issue: SonarIssue) => IssuePorts;
  readonly log: ShiftLog;
}

export interface IssueOutcome {
  readonly key: string;
  /** succeeded, failed, already-finished, or crashed when the run threw before it could report. */
  readonly status: string;
  readonly terminal: string | undefined;
  readonly error: string | undefined;
  readonly resumed: boolean;
}

export interface ShiftSummary {
  readonly selected: readonly string[];
  readonly skipped: readonly ScoutSkip[];
  readonly outcomes: readonly IssueOutcome[];
  readonly stoppedAtDeadline: boolean;
}

/**
 * One shift: Scout picks the issues (allowlist, denylist, cap, ledger), then each one runs through its own
 * checkpointed workflow in order. A run that throws is recorded as crashed and the shift moves on.
 */
export async function runShift(options: ShiftOptions): Promise<ShiftSummary> {
  const scout = scoutCandidates(options.issues, options.rules, options.cap, options.attempted);
  await options.log.event("shift.selected", { count: scout.selected.length, skipped: scout.skipped.length });
  const outcomes: IssueOutcome[] = [];
  let stoppedAtDeadline = false;
  for (const issue of scout.selected) {
    if (options.now() >= options.deadlineMs) {
      stoppedAtDeadline = true;
      break;
    }
    await options.log.event("issue.started", { issue: issue.key });
    const outcome = await runOne(options, issue);
    await options.log.event("issue.finished", {
      issue: issue.key,
      status: outcome.status,
      terminal: outcome.terminal ?? null,
      resumed: outcome.resumed,
    });
    outcomes.push(outcome);
  }
  return { selected: scout.selected.map((issue) => issue.key), skipped: scout.skipped, outcomes, stoppedAtDeadline };
}

async function runOne(options: ShiftOptions, issue: SonarIssue): Promise<IssueOutcome> {
  try {
    const result = await runIssueWorkflow({
      issueKey: issue.key,
      ports: options.makePorts(issue),
      store: options.store,
      onResume: (step) => options.log.event("issue.resumed", { issue: issue.key, step }),
    });
    return { key: issue.key, status: result.status, terminal: result.terminal, error: result.error, resumed: result.resumed };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { key: issue.key, status: "crashed", terminal: undefined, error: message, resumed: false };
  }
}
