// M4 pull-the-plug test. Runs the fixture shift (3 issues) as a child process with a fresh runs/ folder.
// Default mode: crash via NIGHTSHIFT_CRASH_AT at a random step of FIX-2 (exit 137 after that checkpoint).
// --hard mode: SIGKILL the child after a random delay instead, for the demo video.
import { spawn } from "node:child_process";
import { readdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ISSUE_COUNT = 3;
const CRASH_ISSUE = "FIX-2";
const STEPS = ["branch", "fix", "checks", "push", "open_pr", "gate", "merge_or_close"];
const ISSUE_KEYS = Array.from({ length: ISSUE_COUNT }, (_, index) => `FIX-${String(index + 1)}`);
const HARD = process.argv.includes("--hard");
// The hard kill lands 0-150 ms after the first FIX-2 step starts, so it always hits the issue under test.
const HARD_KILL_MIN_MS = 0;
const HARD_KILL_MAX_MS = 150;

/** True once the child has logged the first step of the crash issue in runs/<date>/run.jsonl. */
async function crashIssueStarted() {
  try {
    const [date] = await readdir(join(root, "runs"));
    const log = await readFile(join(root, "runs", date, "run.jsonl"), "utf8");
    return log.includes(`"kind":"step.started","issue":"${CRASH_ISSUE}"`);
  } catch {
    return false;
  }
}

/** Runs one fixture shift as a child process. With killAfterMs, sends SIGKILL that many ms after the crash issue starts. */
function runShift(env, killAfterMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--fixture", "--issues", String(ISSUE_COUNT), "--persist-fixture"], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let killed = false;
    let done = false;
    let timer;
    const poll =
      killAfterMs === undefined
        ? undefined
        : setInterval(() => {
            void crashIssueStarted().then((exists) => {
              if (exists && !done && timer === undefined) {
                clearInterval(poll);
                timer = setTimeout(() => {
                  killed = true;
                  child.kill("SIGKILL");
                }, killAfterMs);
              }
            });
          }, 25);
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", (error) => {
      done = true;
      clearInterval(poll);
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      done = true;
      clearInterval(poll);
      clearTimeout(timer);
      resolve({ code, signal, output, killed });
    });
  });
}

/** The run folder the children wrote into: runs/<date>. */
async function readRunDir() {
  const [date] = await readdir(join(root, "runs"));
  return join(root, "runs", date);
}

async function readEvents(dir) {
  const lines = (await readFile(join(dir, "run.jsonl"), "utf8")).split("\n").filter((line) => line.trim() !== "");
  return lines.map((line) => JSON.parse(line));
}

async function readWorld(dir) {
  return JSON.parse(await readFile(join(dir, "fixture-world.json"), "utf8"));
}

/** Completed step names per issue, from the checkpoint files Omega resumes from. A step counts only once its checkpoint is written. */
async function readCheckpoints(dir) {
  const completed = {};
  for (const key of ISSUE_KEYS) {
    try {
      const checkpoint = JSON.parse(await readFile(join(dir, "checkpoints", `${key}.json`), "utf8"));
      completed[key] = checkpoint.completedNodeIds ?? [];
    } catch {
      completed[key] = [];
    }
  }
  return completed;
}

/** The restarted run must log a resume from the expected step of the crash issue. */
function checkResume(events, expectedStep, finishedBeforeKill) {
  const resumed = events.filter((event) => event.kind === "issue.resumed" && event.issue === CRASH_ISSUE);
  if (finishedBeforeKill) {
    return resumed.length === 0 ? [] : [`${CRASH_ISSUE} finished before the kill but was resumed`];
  }
  if (resumed.length !== 1) {
    return [`expected one resume of ${CRASH_ISSUE}, found ${String(resumed.length)}`];
  }
  if (resumed[0].step !== expectedStep) {
    return [`resumed from step ${String(resumed[0].step)} of ${CRASH_ISSUE}, expected ${expectedStep}`];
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

/** A step checkpointed before the kill must not start again after the restart. A step logged as finished but not checkpointed is the in-flight one Omega reruns, so it is not checked. */
function checkNoRerun(events, completed) {
  const restartAt = events.findIndex((event, index) => event.kind === "process.started" && index > 0);
  if (restartAt === -1) {
    return ["no restart (second process.started) in run.jsonl"];
  }
  const finishedBefore = new Set(Object.entries(completed).flatMap(([key, steps]) => steps.map((step) => `${key}/${step}`)));
  const reran = events
    .slice(restartAt + 1)
    .filter((event) => event.kind === "step.started" && finishedBefore.has(`${event.issue}/${event.step}`))
    .map((event) => `${event.issue}/${event.step}`);
  return reran.length > 0 ? [`steps finished before the kill ran again: ${reran.join(", ")}`] : [];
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
  let crashStep = null;
  if (HARD) {
    const delay = HARD_KILL_MIN_MS + Math.floor(Math.random() * (HARD_KILL_MAX_MS - HARD_KILL_MIN_MS));
    console.log(`kill mode: SIGKILL after ${String(delay)} ms`);
    const killed = await runShift(base, delay);
    if (!killed.killed) {
      process.stdout.write(killed.output);
      console.log(`FAIL: shift finished before the ${String(delay)} ms kill, so nothing was pulled`);
      return 1;
    }
    console.log("first run: killed with SIGKILL");
  } else {
    crashStep = STEPS[Math.floor(Math.random() * STEPS.length)];
    console.log(`crash point: ${CRASH_ISSUE}:${crashStep}`);
    const crashed = await runShift({ ...base, NIGHTSHIFT_CRASH_AT: `${CRASH_ISSUE}:${crashStep}` });
    console.log(`first run: code=${String(crashed.code)} signal=${String(crashed.signal)}`);
    if (crashed.code !== 137) {
      process.stdout.write(crashed.output);
      console.log(`FAIL: first run exited ${String(crashed.code)}, expected 137 from the crash hook`);
      return 1;
    }
  }
  const dir = await readRunDir();
  const firstEvents = await readEvents(dir);
  const finishedBeforeKill = firstEvents.some((event) => event.kind === "issue.finished" && event.issue === CRASH_ISSUE);
  const completed = await readCheckpoints(dir);
  const expectedStep = HARD ? (completed[CRASH_ISSUE].at(-1) ?? null) : crashStep;
  if (HARD && !finishedBeforeKill && expectedStep === null) {
    console.log(`FAIL: killed before any ${CRASH_ISSUE} step finished, so there is no step to resume from`);
    return 1;
  }
  const restarted = await runShift(base);
  process.stdout.write(restarted.output);
  console.log(`restart: code=${String(restarted.code)} signal=${String(restarted.signal)}`);
  const events = await readEvents(dir);
  const world = await readWorld(dir);
  const failures = [
    ...(restarted.code === 0 ? [] : [`restart exited ${String(restarted.code)}`]),
    ...checkResume(events, expectedStep, finishedBeforeKill),
    ...checkTerminals(events),
    ...checkNoRerun(events, completed),
    ...checkGithub(world),
  ];
  if (failures.length > 0) {
    console.log(`FAIL: ${failures.join("; ")}`);
    return 1;
  }
  const resumePoint = finishedBeforeKill ? `${CRASH_ISSUE} had already finished` : `resumed ${CRASH_ISSUE} from ${String(expectedStep)}`;
  console.log(`PASS (${HARD ? "hard" : "hook"}): ${resumePoint}; ${String(ISSUE_KEYS.length)} issues with one terminal each; no finished step re-ran; one PR and one commit per branch`);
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
