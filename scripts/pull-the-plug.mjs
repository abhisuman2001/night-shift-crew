// M4 pull-the-plug test. Runs the fixture shift (3 issues) as a child process with a fresh runs/ folder.
import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ISSUE_COUNT = 3;

/** Runs one fixture shift as a child process. Resolves with its exit code, signal and combined output. */
function runShift(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--fixture", "--issues", String(ISSUE_COUNT)], {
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
  const first = await runShift(process.env);
  process.stdout.write(first.output);
  console.log(`child exit: code=${String(first.code)} signal=${String(first.signal)}`);
  return first.code === 0 ? 0 : 1;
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
