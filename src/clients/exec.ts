import { spawn, spawnSync } from "node:child_process";
import { win32 } from "node:path";

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ProcessOptions {
  /** Milliseconds before the process tree is killed. Defaults to timeoutFor(program). */
  readonly timeoutMs?: number;
}

export type RunFn = (program: string, args: readonly string[], cwd: string) => Promise<CommandResult>;

/** git and gh talk to the network, so they get 120 s. Every other command (the checks) gets 600 s. */
export const GIT_GH_TIMEOUT_MS = 120_000;
export const CHECK_TIMEOUT_MS = 600_000;

export function timeoutFor(program: string): number {
  const name = program.toLowerCase().replace(/\.exe$/, "");
  return name === "git" || name === "gh" ? GIT_GH_TIMEOUT_MS : CHECK_TIMEOUT_MS;
}

/** Nothing may open a prompt: git and gh fail at once instead of waiting for a person. */
export const NON_INTERACTIVE_ENV: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "echo",
  GH_PROMPT_DISABLED: "1",
};

/** git asks the gh CLI for credentials, so a push never needs Git Credential Manager's GUI. Passed via env, so no config file is written. */
export const GIT_CREDENTIAL_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "credential.helper",
  GIT_CONFIG_VALUE_0: "",
  GIT_CONFIG_KEY_1: "credential.helper",
  GIT_CONFIG_VALUE_1: "!gh auth git-credential",
};

const POSIX = process.platform !== "win32";

/** Absolute path to a Windows system tool under SystemRoot (C:\Windows when unset), so no bare name is looked up on PATH. */
export function windowsTool(relative: string, env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot;
  return win32.join(root === undefined || root === "" ? "C:\\Windows" : root, relative);
}

/** Windows: lists every descendant of a pid by walking Win32_Process parent links. Empty when the query fails. */
function windowsDescendants(pid: number): number[] {
  const script = "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }";
  const listing = spawnSync(windowsTool("System32\\WindowsPowerShell\\v1.0\\powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  });
  const output = (listing as { readonly stdout: string | null }).stdout;
  const children = new Map<number, number[]>();
  for (const line of (output ?? "").split(/\r?\n/)) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (child !== undefined && parent !== undefined && Number.isInteger(child) && Number.isInteger(parent) && child > 0) {
      children.set(parent, [...(children.get(parent) ?? []), child]);
    }
  }
  const found: number[] = [];
  const queue = [pid];
  let next = queue.pop();
  while (next !== undefined) {
    for (const child of children.get(next) ?? []) {
      found.push(child);
      queue.push(child);
    }
    next = queue.pop();
  }
  return found;
}

/** Kills a process and everything it started: its process group on POSIX; on Windows every descendant found before the parent dies. */
function killTree(pid: number | undefined): void {
  if (pid === undefined) {
    return;
  }
  if (POSIX) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // The process already exited.
      }
    }
    return;
  }
  const descendants = windowsDescendants(pid);
  spawn(windowsTool("System32\\taskkill.exe"), ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => undefined);
  for (const target of [pid, ...descendants]) {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // Already gone, or the tree was already removed by taskkill.
    }
  }
}

/**
 * Runs a program with an argument array. No shell is involved, so arguments are never re-parsed.
 * A program that outlives its timeout has its whole process tree killed and the call rejects with the reason.
 */
export const runProcess = (program: string, args: readonly string[], cwd: string, options: ProcessOptions = {}): Promise<CommandResult> =>
  new Promise((resolve, reject) => {
    const timeoutMs = options.timeoutMs ?? timeoutFor(program);
    const child = spawn(program, [...args], {
      cwd,
      windowsHide: true,
      detached: POSIX,
      env: { ...process.env, ...NON_INTERACTIVE_ENV, ...GIT_CREDENTIAL_ENV },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (action: () => void): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        action();
      }
    };
    const timer = setTimeout(() => {
      finish(() => {
        killTree(child.pid);
        reject(new Error(`${program} ${args.join(" ")} timed out after ${String(Math.round(timeoutMs / 1000))}s; its process tree was killed`));
      });
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      finish(() => {
        reject(new Error(`${program} could not run: ${error.message}`));
      });
    });
    child.on("close", (code, signal) => {
      finish(() => {
        if (code === null) {
          reject(new Error(`${program} was stopped by signal ${String(signal)}`));
          return;
        }
        resolve({ code, stdout, stderr });
      });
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
