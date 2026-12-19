import { execFile } from "node:child_process";

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a program with an argument array. No shell is involved, so arguments are never re-parsed. */
export type RunFn = (program: string, args: readonly string[], cwd: string) => Promise<CommandResult>;

export const runProcess: RunFn = (program, args, cwd) =>
  new Promise((resolve, reject) => {
    execFile(program, [...args], { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error === null) {
        resolve({ code: 0, stdout, stderr });
        return;
      }
      if (typeof error.code === "number") {
        resolve({ code: error.code, stdout, stderr });
        return;
      }
      reject(new Error(`${program} could not run: ${error.message}`));
    });
  });

/** Runs a command and throws with its stderr when it exits non-zero. */
export async function runOrThrow(run: RunFn, program: string, args: readonly string[], cwd: string): Promise<string> {
  const result = await run(program, args, cwd);
  if (result.code !== 0) {
    throw new Error(`${program} ${args.join(" ")} exited ${String(result.code)}: ${result.stderr.trim()}`);
  }
  return result.stdout;
}
