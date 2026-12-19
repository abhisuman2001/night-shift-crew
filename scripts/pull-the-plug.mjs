// M4 pull-the-plug test. Runs the fixture shift (3 issues) as a child process with a fresh runs/ folder.
import { spawn } from "node:child_process";
import { readdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ISSUE_COUNT = 3;
const CRASH_ISSUE = "FIX-2";
const STEPS = ["branch", "fix", "checks", "push", "open_pr", "gate", "merge_or_close"];
const ISSUE_KEYS = Array.from({ length: ISSUE_COUNT }, (_, index) => `FIX-${String(index + 1)}`);

/** Runs one fixture shift as a child process. Resolves with its exit code, signal and combined output. */
function runShift(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--fixture", "--issues", String(ISSUE_COUNT), "--persist-fixture"], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, output }));
  });
}

/** Reads run.jsonl and the persisted fixture state from the run folder the children wrote. */
async function readEvidence() {
  const [date] = await readdir(join(root, "runs"));
  const dir = join(root, "runs", date);
  const lines = (await readFile(join(dir, "run.jsonl"), "utf8")).split("\n").filter((line) => line.trim() !== "");
  const events = lines.map((line) => JSON.parse(line));
  const world = JSON.parse(await readFile(join(dir, "fixture-world.json"), "utf8"));
  return { events, world };
}

/** The restarted run must log a resume from the crash step of the crash issue. */
function checkResume(events, crashStep) {
  const resumed = events.filter((event) => event.kind === "issue.resumed" && event.issue === CRASH_ISSUE);
  if (resumed.length !== 1) {
    return [`expected one resume of ${CRASH_ISSUE}, found ${String(resumed.length)}`];
  }
  if (resumed[0].step !== crashStep) {
    return [`resumed from step ${String(resumed[0].step)} of ${CRASH_ISSUE}, expected ${crashStep}`];
  }
  return [];
}

/** Each issue has exactly one terminal state, recorded as a terminal string on one issue.finished event. */
function checkTerminals(events) {
  const failures = [];
  for (const key of ISSUE_KEYS) {
    const terminals = events.filter((event) => event.kind === "issue.finished" && event.issue === key && typeof event.terminal === "string");
    if (terminals.length !== 1) {
      failures.push(`${key} has ${String(terminals.length)} terminal states, expected 1`);
    }
  }
  return failures;
}

/** A step that finished before the crash must not start again after it. The in-flight step never finished, so it is not checked. */
function checkNoRerun(events) {
  const crashAt = events.findIndex((event) => event.kind === "crash.injected");
  if (crashAt === -1) {
    return ["no crash.injected event in run.jsonl"];
  }
  const finishedBefore = new Set(events.slice(0, crashAt).filter((event) => event.kind === "step.finished").map((event) => `${event.issue}/${event.step}`));
  const reran = events
    .slice(crashAt + 1)
    .filter((event) => event.kind === "step.started" && finishedBefore.has(`${event.issue}/${event.step}`))
    .map((event) => `${event.issue}/${event.step}`);
  return reran.length > 0 ? [`steps finished before the crash ran again: ${reran.join(", ")}`] : [];
}

/** At most one PR and one commit per branch, read from the persisted fake GitHub and git state. */
function checkGithub(world) {
  const failures = [];
  const prsPerBranch = new Map();
  for (const head of Object.values(world.prHeads)) {
    prsPerBranch.set(head, (prsPerBranch.get(head) ?? 0) + 1);
  }
  const commitsPerBranch = new Map();
  for (const commit of world.commits) {
    const branch = commit.slice(0, commit.indexOf(":"));
    commitsPerBranch.set(branch, (commitsPerBranch.get(branch) ?? 0) + 1);
  }
  for (const [head, count] of prsPerBranch) {
    if (count > 1) {
      failures.push(`${String(count)} PRs for ${head}`);
    }
  }
  for (const [branch, count] of commitsPerBranch) {
    if (count > 1) {
      failures.push(`${String(count)} commits on ${branch}`);
    }
  }
  return failures;
}

async function main() {
  await rm(join(root, "runs"), { recursive: true, force: true });
  const base = { ...process.env };
  delete base.NIGHTSHIFT_CRASH_AT;
  const crashStep = STEPS[Math.floor(Math.random() * STEPS.length)];
  console.log(`crash point: ${CRASH_ISSUE}:${crashStep}`);
  const crashed = await runShift({ ...base, NIGHTSHIFT_CRASH_AT: `${CRASH_ISSUE}:${crashStep}` });
  console.log(`first run: code=${String(crashed.code)} signal=${String(crashed.signal)}`);
  if (crashed.code !== 137) {
    process.stdout.write(crashed.output);
    console.log(`FAIL: first run exited ${String(crashed.code)}, expected 137 from the crash hook`);
    return 1;
  }
  const restarted = await runShift(base);
  process.stdout.write(restarted.output);
  console.log(`restart: code=${String(restarted.code)} signal=${String(restarted.signal)}`);
  const { events, world } = await readEvidence();
  const failures = [
    ...(restarted.code === 0 ? [] : [`restart exited ${String(restarted.code)}`]),
    ...checkResume(events, crashStep),
    ...checkTerminals(events),
    ...checkNoRerun(events),
    ...checkGithub(world),
  ];
  if (failures.length > 0) {
    console.log(`FAIL: ${failures.join("; ")}`);
    return 1;
  }
  console.log(`PASS: resumed ${CRASH_ISSUE} from ${crashStep}; ${String(ISSUE_KEYS.length)} issues with one terminal each; no finished step re-ran; one PR and one commit per branch`);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(error);
    process.exitCode = 1;
  },
);
