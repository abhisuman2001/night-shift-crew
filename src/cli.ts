import { join } from "node:path";
import { CheckpointStore } from "./checkpoint-store.js";
import { loadConfig, missingLiveSettings } from "./config.js";
import { createFixtureWorld, fixtureIssues, fixturePorts } from "./fixture.js";
import { parseCrashPoint } from "./crash-point.js";
import { RunLogger } from "./logger.js";
import { runShift } from "./shift.js";

interface Args {
  readonly fixture: boolean;
  readonly dryRun: boolean;
  /** Fixture issues to run (--issues N, default 1). */
  readonly issues: number;
  /** Keeps the fixture's git and GitHub state in runs/<date>/fixture-world.json, so a restart finds it. */
  readonly persistFixture: boolean;
}

function parseArgs(argv: readonly string[]): Args {
  const at = argv.indexOf("--issues");
  const issues = at === -1 ? 1 : Number(argv[at + 1]);
  if (!Number.isInteger(issues) || issues < 1) {
    throw new Error("--issues needs a positive integer");
  }
  return { fixture: argv.includes("--fixture"), dryRun: argv.includes("--dry-run"), issues, persistFixture: argv.includes("--persist-fixture") };
}

/**
 * Entry point. --fixture runs one shift against the in-memory world and prints the summary; it needs no
 * credentials. A live run needs the Sonar, GitHub and repo settings, and is not wired in this build.
 */
async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig(process.env);
  const runDir = join("runs", new Date().toISOString().slice(0, 10));
  const logger = new RunLogger(runDir);
  await logger.init();
  await logger.event("process.started", { mode: args.fixture ? "fixture" : "live", dryRun: args.dryRun });
  // Test hook: NIGHTSHIFT_CRASH_AT=<issueKey>:<step> exits with 137 right after that step's checkpoint is written.
  const crash = parseCrashPoint(process.env["NIGHTSHIFT_CRASH_AT"]);
  const store = new CheckpointStore(
    join(runDir, "checkpoints"),
    crash === undefined
      ? undefined
      : async (key, checkpoint) => {
          if (key === crash.issueKey && checkpoint.completedNodeIds.includes(crash.step)) {
            await logger.event("crash.injected", { issue: key, step: crash.step });
            process.exit(137);
          }
        },
  );
  if (!args.fixture) {
    const missing = missingLiveSettings(config);
    const detail = missing.length > 0 ? `Missing settings: ${missing.join(", ")}.` : "Live wiring is not in this build.";
    console.error(`${detail} Use --fixture for the offline run.`);
    return 2;
  }
  const world = createFixtureWorld({
    issues: fixtureIssues(args.issues),
    statePath: args.persistFixture ? join(runDir, "fixture-world.json") : undefined,
  });
  const summary = await runShift({
    issues: world.issues,
    rules: world.rules,
    cap: config.maxFixesPerNight,
    attempted: new Set(),
    deadlineMs: Date.now() + config.shiftHours * 3_600_000,
    now: () => Date.now(),
    store,
    makePorts: fixturePorts(world, { dryRun: args.dryRun, log: logger }),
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
