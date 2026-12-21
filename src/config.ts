/** Settings read from the environment (see .env.example). Secrets are optional here and checked by requireLiveSecrets. */
export interface CrewConfig {
  readonly sonarUrl: string;
  readonly sonarToken: string | undefined;
  readonly sonarProjectKey: string | undefined;
  readonly githubToken: string | undefined;
  readonly targetRepo: string | undefined;
  readonly maxFixesPerNight: number;
  readonly maxDiffLines: number;
  readonly shiftHours: number;
  /** Minimum minutes between two issue starts. */
  readonly paceMinutes: number;
  readonly maxSpendUsd: number;
  readonly discordWebhookUrl: string | undefined;
  readonly crewModel: string;
  readonly tirionModel: string;
}

export type Env = Readonly<Record<string, string | undefined>>;

function optional(env: Env, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function positiveNumber(env: Env, key: string, fallback: number): number {
  const raw = optional(env, key);
  if (raw === undefined) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${key} must be a positive number, got "${raw}"`);
  }
  return value;
}

export function loadConfig(env: Env): CrewConfig {
  return {
    sonarUrl: optional(env, "SONAR_URL") ?? "https://sonarcloud.io",
    sonarToken: optional(env, "SONAR_TOKEN"),
    sonarProjectKey: optional(env, "SONAR_PROJECT_KEY"),
    githubToken: optional(env, "GITHUB_TOKEN"),
    targetRepo: optional(env, "TARGET_REPO"),
    maxFixesPerNight: positiveNumber(env, "MAX_FIXES_PER_NIGHT", 12),
    maxDiffLines: positiveNumber(env, "MAX_DIFF_LINES", 200),
    shiftHours: positiveNumber(env, "SHIFT_HOURS", 7),
    paceMinutes: positiveNumber(env, "PACE_MINUTES", 25),
    maxSpendUsd: positiveNumber(env, "MAX_SPEND_USD", 3),
    discordWebhookUrl: optional(env, "DISCORD_WEBHOOK_URL"),
    crewModel: optional(env, "CREW_MODEL") ?? "anthropic:claude-haiku-5-5",
    tirionModel: optional(env, "TIRION_MODEL") ?? "claude-sonnet-5-5",
  };
}

/** Names the Sonar settings that are missing. The read-only scout needs only these, not GitHub or the target repo. */
export function missingSonarSettings(config: CrewConfig): string[] {
  const missing: string[] = [];
  if (config.sonarToken === undefined) {
    missing.push("SONAR_TOKEN");
  }
  if (config.sonarProjectKey === undefined) {
    missing.push("SONAR_PROJECT_KEY");
  }
  return missing;
}

/** Names the live-run secrets that are missing. An empty list means the live run can start. */
export function missingLiveSettings(config: CrewConfig): string[] {
  const missing: string[] = [];
  if (config.sonarToken === undefined) {
    missing.push("SONAR_TOKEN");
  }
  if (config.sonarProjectKey === undefined) {
    missing.push("SONAR_PROJECT_KEY");
  }
  if (config.targetRepo === undefined) {
    missing.push("TARGET_REPO");
  }
  return missing;
}
