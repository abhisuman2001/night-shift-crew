import { STEP_ORDER, type StepName } from "./workflow/issue-workflow.js";

/** A test-only crash point: the process exits right after this step's checkpoint is written. */
export interface CrashPoint {
  readonly issueKey: string;
  readonly step: StepName;
}

/** Parses NIGHTSHIFT_CRASH_AT=<issueKey>:<stepName>. Unset or empty means no crash point. */
export function parseCrashPoint(value: string | undefined): CrashPoint | undefined {
  if (value === undefined || value === "") {
    return undefined;
  }
  const parts = value.split(":");
  const [issueKey, step] = parts;
  if (parts.length !== 2 || !issueKey || !step || !(STEP_ORDER as readonly string[]).includes(step)) {
    throw new Error(`NIGHTSHIFT_CRASH_AT must be <issueKey>:<step> with a known step, got "${value}"`);
  }
  return { issueKey, step: step as StepName };
}
