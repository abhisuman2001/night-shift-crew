import { basename, join } from "node:path";
import { CheckpointStore } from "./checkpoint-store.js";
import { type CrewConfig, loadConfig, missingLiveSettings, missingSonarSettings } from "./config.js";
import { createFixtureWorld, fixtureIssues, fixturePorts } from "./fixture.js";
import { parseCrashPoint } from "./crash-point.js";
import { agentProvider, FAKE_AGENT_MODEL } from "./agents/model.js";
import { createScoutReviewer, fixtureScoutReply } from "./agents/scout-agent.js";
import { createLiveWorld, createSonarReader } from "./live.js";
import { attemptedKeys, LEDGER_PATH, readLedger, recordAttempt, retryableKeys } from "./ledger.js";
import { PERMISSION_FAIL } from "./tirion.js";
import { RunLogger } from "./logger.js";
import { loadSafeRules } from "./rules.js";
import { buildScoutReport, formatScoutReport } from "./scout-report.js";
import { readFileSync } from "node:fs";
import { writeReport } from "./reporter.js";
import { runShift, type ShiftOptions, type ShiftSummary } from "./shift.js";
import { loadShiftWindow, type ShiftWindow } from "./shift-window.js";
import { awaitMainAnalysis } from "./analysis-wait.js";
import { tirionSpendUsd } from "./spend.js";
import { pointTo, resolveShiftRun } from "./shift-session.js";
import { isTransientNetworkError, NETWORK_REASON } from "./clients/network.js";

/** The ledger reason for a failed issue: permission_fail or network when the error says so, otherwise none. */
function failureReason(error: string | undefined): string | undefined {
  if (error === undefined) {
    return undefined;
  }
  if (error.includes(PERMISSION_FAIL)) {
    return PERMISSION_FAIL;
  }
  return isTransientNetworkError(error) ? NETWORK_REASON : undefined;
}

interface Args {
  readonly fixture: boolean;
  readonly dryRun: boolean;
  /** Read-only: prints what Scout would pick tonight and the Needs-you list. Writes nothing. */
  readonly scout: boolean;
  /** Fixture issues to run (--issues N, default 1). */
  readonly issues: number;
  /** Caps the live run at N issues, below MAX_FIXES_PER_NIGHT when smaller. */
  readonly max: number | undefined;
  /** Keeps the fixture's git and GitHub state in runs/<shift>/fixture-world.json, so a restart finds it. */
  readonly persistFixture: boolean;
  /** Starts a new shift. Refused while the pointed shift has not logged shift.ended. */
  readonly newShift: boolean;
}

/** Watch re-scan interval when nothing is startable. */
const WATCH_MS = 30 * 60_000;
/** Heartbeat interval, so the log shows the crew is alive. */
const HEARTBEAT_MS = 10 * 60_000;
/** How long to wait for main-branch analysis after a merge before carrying on. */
const ANALYSIS_TIMEOUT_MS = 20 * 60_000;
const ANALYSIS_POLL_MS = 30_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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
    newShift: argv.includes("--new-shift"),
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
  readonly window: ShiftWindow;
}

/** Ledger entries written since the shift started: the starts an earlier run already counted against tonight's cap. */
async function startsSince(sinceMs: number): Promise<number> {
  const ledger = await readLedger(LEDGER_PATH);
  return Object.values(ledger).filter((entry) => Date.parse(entry.at) >= sinceMs).length;
}

/** Tonight's spend so far: the costs the ledger recorded since the shift started. */
async function spentSince(sinceMs: number): Promise<number> {
  const ledger = await readLedger(LEDGER_PATH);
  return Object.values(ledger).reduce((sum, entry) => sum + (Date.parse(entry.at) >= sinceMs ? (entry.costUsd ?? 0) : 0), 0);
}

/** A real shift: clone, then the deadline loop of scans, paced starts and checkpointed issue runs until the deadline. */
async function runLive(input: LiveInput): Promise<number> {
  const { args, config, runDir, logger, store, window } = input;
  const missing = missingLiveSettings(config);
  if (missing.length > 0) {
    console.error(`Missing settings: ${missing.join(", ")}. Use --fixture for the offline run.`);
    return 2;
  }
  const world = createLiveWorld({ config, runDir, dryRun: args.dryRun, log: logger });
  await world.prepare();
  const cap = Math.min(config.maxFixesPerNight, args.max ?? config.maxFixesPerNight);
  const first = await world.sonar.searchOpenIssues(world.projectKey);
  await logger.event("sonar.open", { phase: "before", count: first.length });
  for (const line of buildScoutReport(first, world.rules, cap, attemptedKeys(await readLedger(LEDGER_PATH))).needsYou) {
    await logger.event("needs_you", { text: line });
  }
  const summary: ShiftSummary = await runShift({
    scan: () => world.sonar.searchOpenIssues(world.projectKey),
    attempted: async () => attemptedKeys(await readLedger(LEDGER_PATH)),
    retryable: async () => retryableKeys(await readLedger(LEDGER_PATH)),
    recordOutcome: async (outcome) => {
      // A crashed issue stays out of the ledger so the next start resumes it; every other outcome is final.
      if (outcome.status !== "crashed") {
        await recordAttempt(LEDGER_PATH, outcome.key, {
          status: outcome.status,
          terminal: outcome.terminal,
          at: new Date().toISOString(),
          costUsd: outcome.costUsd,
          reason: failureReason(outcome.error),
        });
      }
    },
    rules: world.rules,
    cap,
    startedBefore: await startsSince(window.startedAt),
    spendCapUsd: config.maxSpendUsd,
    spentBeforeUsd: await spentSince(window.startedAt),
    spendOf: (key) => tirionSpendUsd(join(runDir, "tirion", `${key}.json`)),
    paceMs: config.paceMinutes * 60_000,
    watchMs: WATCH_MS,
    heartbeatMs: HEARTBEAT_MS,
    deadlineMs: window.deadlineMs,
    awaitAnalysis: (sinceMs) =>
      awaitMainAnalysis(world.sonar, world.projectKey, sinceMs, {
        timeoutMs: ANALYSIS_TIMEOUT_MS,
        pollMs: ANALYSIS_POLL_MS,
        now: () => Date.now(),
        sleep,
      }),
    now: () => Date.now(),
    sleep,
    store,
    makePorts: world.makePorts,
    log: logger,
    reviewCandidates: createScoutReviewer(agentProvider(config.crewModel, fixtureScoutReply)),
  });
  const after = await world.sonar.searchOpenIssues(world.projectKey);
  await logger.event("sonar.open", { phase: "after", count: after.length });
  await finishShift(logger, runDir, summary);
  console.log(JSON.stringify(summary, null, 2));
  return 0;
}

/** The last lines of a shift: the deadline has passed. Logs shift.ended, then writes the morning report from the run log. */
async function finishShift(logger: RunLogger, runDir: string, summary: ShiftSummary): Promise<void> {
  const fixed = summary.outcomes.filter((outcome) => outcome.status === "succeeded").length;
  await logger.event("shift.ended", {
    fixed,
    failed: summary.outcomes.length - fixed,
    stoppedAtDeadline: summary.stoppedAtDeadline,
  });
  await writeReport(runDir, basename(runDir));
}

/**
 * Entry point. --fixture runs the loop against the in-memory world and needs no credentials. --scout prints
 * tonight's picks read-only. A live run needs the Sonar, GitHub and repo settings (see .env.example).
 */
async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig(process.env);
  if (args.scout) {
    return runScout(args, config);
  }
  const nowMs = Date.now();
  // The pointed shift resumes until it logs shift.ended; otherwise this start opens a new folder named by its start minute.
  const run = await resolveShiftRun({ fixture: args.fixture, nowMs, forceNew: args.newShift });
  const runDir = run.runDir;
  const logger = new RunLogger(runDir);
  await logger.init();
  await logger.event("process.started", { mode: args.fixture ? "fixture" : "live", dryRun: args.dryRun, shift: run.id });
  const window = await loadShiftWindow(join(runDir, "shift.json"), nowMs, config.shiftHours);
  if (!run.resumed) {
    await pointTo(run.id, args.fixture);
  }
  if (window.resumed) {
    await logger.event("resumed", {
      message: "resumed",
      shift: run.id,
      startedAt: new Date(window.startedAt).toISOString(),
      deadline: new Date(window.deadlineMs).toISOString(),
    });
  } else {
    await logger.event("shift.started", { deadline: new Date(window.deadlineMs).toISOString(), shiftHours: config.shiftHours });
  }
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
    return runLive({ args, config, runDir, logger, store, window });
  }
  const world = createFixtureWorld({
    issues: fixtureIssues(args.issues),
    statePath: args.persistFixture ? join(runDir, "fixture-world.json") : undefined,
  });
  const stepDelayMs = Number(process.env["NIGHTSHIFT_FIXTURE_STEP_DELAY_MS"] ?? 0);
  if (!Number.isFinite(stepDelayMs) || stepDelayMs < 0) {
    throw new Error("NIGHTSHIFT_FIXTURE_STEP_DELAY_MS needs a non-negative number");
  }
  const attempted = new Set<string>();
  const summary = await runShift({
    scan: () => Promise.resolve(world.issues),
    attempted: () => Promise.resolve(attempted),
    recordOutcome: (outcome) => {
      if (outcome.status !== "crashed") {
        attempted.add(outcome.key);
      }
      return Promise.resolve();
    },
    rules: world.rules,
    cap: config.maxFixesPerNight,
    startedBefore: 0,
    spendCapUsd: config.maxSpendUsd,
    spentBeforeUsd: 0,
    spendOf: () => Promise.resolve(undefined),
    // The fixture is offline: pacing exists to spread live API spend, so it waits for nothing and ends when idle.
    paceMs: 0,
    stopWhenIdle: true,
    watchMs: WATCH_MS,
    heartbeatMs: HEARTBEAT_MS,
    deadlineMs: window.deadlineMs,
    awaitAnalysis: () => Promise.resolve(true),
    now: () => Date.now(),
    sleep,
    store,
    makePorts: fixturePorts(world, { dryRun: args.dryRun, log: logger, stepDelayMs }),
    log: logger,
    // Fixture runs never reach a model API: the Scout is the scripted fake.
    reviewCandidates: createScoutReviewer(agentProvider(FAKE_AGENT_MODEL, fixtureScoutReply)),
  } satisfies ShiftOptions);
  await finishShift(logger, runDir, summary);
  console.log(JSON.stringify(summary, null, 2));
  return 0;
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
