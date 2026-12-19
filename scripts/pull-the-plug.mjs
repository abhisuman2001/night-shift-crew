// M4 pull-the-plug test. Runs the fixture shift (3 issues) as a child process with a fresh runs/ folder.
import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ISSUE_COUNT = 3;
const CRASH_ISSUE = "FIX-2";
const STEPS = ["branch", "fix", "checks", "push", "open_pr", "gate", "merge_or_close"];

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
    return 1;
  }
  const restarted = await runShift(base);
  process.stdout.write(restarted.output);
  console.log(`restart: code=${String(restarted.code)} signal=${String(restarted.signal)}`);
  return restarted.code === 0 ? 0 : 1;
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
