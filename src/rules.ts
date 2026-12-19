/** Deterministic guard rules, loaded from config/safe-rules.json. The model never overrides them. */
export interface SafeRules {
  readonly allowedRules: readonly string[];
  readonly allowedIssueTypes: readonly string[];
  readonly allowedSeverities: readonly string[];
  readonly deniedPathPatterns: readonly RegExp[];
  /** Rules the crew never attempts, whatever the allowlist says. Optional in the document; defaults to none. */
  readonly deniedRulePatterns: readonly RegExp[];
  readonly maxFilesPerDiff: number;
  readonly maxDiffLines: number;
}

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string")) {
    throw new Error(`safe-rules: ${field} must be an array of strings`);
  }
  return [...value];
}

function positiveInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`safe-rules: ${field} must be a positive integer`);
  }
  return value;
}

function compilePattern(pattern: string): RegExp {
  try {
    return new RegExp(pattern);
  } catch {
    throw new Error(`safe-rules: invalid denied path pattern ${pattern}`);
  }
}

/** Validates an already-parsed rules document. Throws with the offending field named. */
export function parseSafeRules(raw: unknown): SafeRules {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("safe-rules: the document must be an object");
  }
  const doc = raw as Record<string, unknown>;
  return {
    allowedRules: stringArray(doc["allowedRules"], "allowedRules"),
    allowedIssueTypes: stringArray(doc["allowedIssueTypes"], "allowedIssueTypes"),
    allowedSeverities: stringArray(doc["allowedSeverities"], "allowedSeverities"),
    deniedPathPatterns: stringArray(doc["deniedPathPatterns"], "deniedPathPatterns").map(compilePattern),
    deniedRulePatterns: doc["deniedRulePatterns"] === undefined ? [] : stringArray(doc["deniedRulePatterns"], "deniedRulePatterns").map(compilePattern),
    maxFilesPerDiff: positiveInt(doc["maxFilesPerDiff"], "maxFilesPerDiff"),
    maxDiffLines: positiveInt(doc["maxDiffLines"], "maxDiffLines"),
  };
}

/** Parses the JSON text of config/safe-rules.json. */
export function loadSafeRules(json: string): SafeRules {
  return parseSafeRules(JSON.parse(json) as unknown);
}
