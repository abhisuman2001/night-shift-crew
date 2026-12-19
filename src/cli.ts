import { basename, join } from "node:path";
import { CheckpointStore } from "./checkpoint-store.js";
import { type CrewConfig, loadConfig, missingLiveSettings, missingSonarSettings } from "./config.js";
import { createFixtureWorld, fixtureIssues, fixturePorts } from "./fixture.js";
import { parseCrashPoint } from "./crash-point.js";
import { createLiveWorld, createSonarReader } from "./live.js";
import { attemptedKeys, LEDGER_PATH, readLedger, recordAttempt } from "./ledger.js";
import { RunLogger } from "./logger.js";
import { loadSafeRules } from "./rules.js";
import { buildScoutReport, formatScoutReport } from "./scout-report.js";
import { readFileSync } from "node:fs";
import { writeReport } from "./reporter.js";
import { runShift, type ShiftSummary } from "./shift.js";

interface Args {
  readonly fixture: boolean;
  readonly dryRun: boolean;
  /** Read-only: prints what Scout would pick tonight and the Needs-you list. Writes nothing. */
  readonly scout: boolean;
  /** Fixture issues to run (--issues N, default 1). */
  readonly issues: number;
  /** Caps the live run at N issues, below MAX_FIXES_PER_NIGHT when smaller. */
  readonly max: number | undefined;
  /** Keeps the fixture's git and GitHub state in runs/<date>/fixture-world.json, so a restart finds it. */
  readonly persistFixture: boolean;
}

function positiveFlag(argv: readonly string[], flag: string): number | undefined {
  const at = argv.indexOf(flag);
  if (at === -1) {
    return undefined;
  }
  const value = Number(argv[at + 1]);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${flag} needs a positive integer`);
  }
  return value;
}

function parseArgs(argv: readonly string[]): Args {
  return {
    fixture: argv.includes("--fixture"),
    dryRun: argv.includes("--dry-run"),
    scout: argv.includes("--scout"),
    issues: positiveFlag(argv, "--issues") ?? 1,
    max: positiveFlag(argv, "--max"),
    persistFixture: argv.includes("--persist-fixture"),
  };
}

/** Runs one scout pass against live Sonar and prints it. Opens no clone and touches no git or gh. */
async function runScout(args: Args, config: CrewConfig): Promise<number> {
  const missing = missingSonarSettings(config);
  if (missing.length > 0) {
    console.error(`Missing settings: ${missing.join(", ")}.`);
    return 2;
  }
  const reader = createSonarReader(config);
  const rules = loadSafeRules(readFileSync(join("config", "safe-rules.json"), "utf8"));
  const issues = await reader.sonar.searchOpenIssues(reader.projectKey);
  const cap = Math.min(config.maxFixesPerNight, args.max ?? config.maxFixesPerNight);
  const attempted = attemptedKeys(await readLedger(LEDGER_PATH));
  console.log(formatScoutReport(buildScoutReport(issues, rules, cap, attempted)));
  return 0;
}

interface LiveInput {
  readonly args: Args;
  readonly config: CrewConfig;
  readonly runDir: string;
  readonly logger: RunLogger;
  readonly store: CheckpointStore;
}

/** A real shift: clone, Sonar read, Scout, then each issue through its own checkpointed workflow. */
async function runLive(input: LiveInput): Promise<number> {
  const { args, config, runDir, logger, store } = input;
  const missing = missingLiveSettings(config);
  if (missing.length > 0) {
    console.error(`Missing settings: ${missing.join(", ")}. Use --fixture for the offline run.`);
    return 2;
  }
  const world = createLiveWorld({ config, runDir, dryRun: args.dryRun, log: logger });
  await world.prepare();
  const issues = await world.sonar.searchOpenIssues(world.projectKey);
  const cap = Math.min(config.maxFixesPerNight, args.max ?? config.maxFixesPerNight);
  await logger.event("sonar.open", { phase: "before", count: issues.length });
  const attempted = attemptedKeys(await readLedger(LEDGER_PATH));
  for (const line of buildScoutReport(issues, world.rules, cap, attempted).needsYou) {
    await logger.event("needs_you", { text: line });
  }
  const summary: ShiftSummary = await runShift({
    issues,
    rules: world.rules,
    cap,
    attempted,
    deadlineMs: Date.now() + config.shiftHours * 3_600_000,
    now: () => Date.now(),
    store,
    makePorts: world.makePorts,
    log: logger,
  });
  // A crashed issue stays out of the ledger so the next start resumes it; every other outcome is final.
  for (const outcome of summary.outcomes) {
    if (outcome.status !== "crashed") {
      await recordAttempt(LEDGER_PATH, outcome.key, {
        status: outcome.status,
        terminal: outcome.terminal,
        at: new Date().toISOString(),
      });
    }
  }
  const after = await world.sonar.searchOpenIssues(world.projectKey);
  await logger.event("sonar.open", { phase: "after", count: after.length });
  await writeReport(runDir, basename(runDir));
  console.log(JSON.stringify(summary, null, 2));
  return summary.outcomes.every((outcome) => outcome.status === "succeeded" || outcome.status === "already-finished") ? 0 : 1;
}

/**
 * Entry point. --fixture runs one shift against the in-memory world and needs no credentials. --scout prints
 * tonight's picks read-only. A live run needs the Sonar, GitHub and repo settings (see .env.example).
 */
async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig(process.env);
  if (args.scout) {
    return runScout(args, config);
  }
  const runDir = join("runs", new Date().toISOString().slice(0, 10));
  const logger = new RunLogger(runDir);
  await logger.init();
  await logger.event("process.started", { mode: args.fixture ? "fixture" : "live", dryRun: args.dryRun });
  // Test hook: NIGHTSHIFT_CRASH_AT=<issueKey>:<step> exits with 137 right after that step's checkpoint is written.
  const crash = parseCrashPoint(process.env["NIGHTSHIFT_CRASH_AT"]);
  const store = new CheckpointStore(join(runDir, "checkpoints"), async (key, checkpoint) => {
    await logger.event("checkpoint.saved", { issue: key, completed: checkpoint.completedNodeIds.join(",") });
    if (crash !== undefined && key === crash.issueKey && checkpoint.completedNodeIds.includes(crash.step)) {
      await logger.event("crash.injected", { issue: key, step: crash.step });
      process.exit(137);
    }
  });
  if (!args.fixture) {
    return runLive({ args, config, runDir, logger, store });
  }
  const world = createFixtureWorld({
    issues: fixtureIssues(args.issues),
    statePath: args.persistFixture ? join(runDir, "fixture-world.json") : undefined,
  });
  const stepDelayMs = Number(process.env["NIGHTSHIFT_FIXTURE_STEP_DELAY_MS"] ?? 0);
  if (!Number.isFinite(stepDelayMs) || stepDelayMs < 0) {
    throw new Error("NIGHTSHIFT_FIXTURE_STEP_DELAY_MS needs a non-negative number");
  }
  const summary = await runShift({
    issues: world.issues,
    rules: world.rules,
    cap: config.maxFixesPerNight,
    attempted: new Set(),
    deadlineMs: Date.now() + config.shiftHours * 3_600_000,
    now: () => Date.now(),
    store,
    makePorts: fixturePorts(world, { dryRun: args.dryRun, log: logger, stepDelayMs }),
    log: logger,
  });
  console.log(JSON.stringify(summary, null, 2));
  return summary.outcomes.every((outcome) => outcome.status === "succeeded" || outcome.status === "already-finished") ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  },
);
