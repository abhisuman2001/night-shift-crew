import { LocalSandbox, type SubagentProfile, type SubagentRunResult, type SubagentSessionRecord } from "@future-agi/omega-core";
import { defaultSleep, type SleepFn } from "./retry.js";

/** Exit codes from the Tirion headless help: 75 provider unreachable (retry), 1 failed, 143 timed out. */
export const EXIT_PROVIDER_UNREACHABLE = 75;
export const EXIT_FAILED = 1;
export const EXIT_TIMED_OUT = 143;

/** The part of the supervisor this module uses. Tests supply a fake of this shape. */
export interface SupervisedRunner {
  start(input: { readonly task: string; readonly profile: SubagentProfile; readonly sandbox: LocalSandbox }): Promise<SubagentSessionRecord>;
  wait(id: string): Promise<SubagentSessionRecord>;
}

export interface TirionRunOptions {
  readonly runner: SupervisedRunner;
  readonly task: string;
  /** The clone Tirion works in, never the user's checkout. */
  readonly cwd: string;
  readonly timeoutSeconds: number;
  readonly resultFile: string;
  readonly maxModelRequests: number;
  readonly sleep?: SleepFn;
  readonly backoffMs?: number;
}

export type TirionOutcome =
  | { readonly ok: true; readonly result: SubagentRunResult; readonly attempts: number }
  | { readonly ok: false; readonly reason: string; readonly exitCode: number | undefined; readonly attempts: number };

/** Builds the Tirion argument list. The task is passed in --prompt; no network is allowed. */
export function tirionArgs(options: Omit<TirionRunOptions, "runner" | "sleep" | "backoffMs" | "task"> & { readonly task: string }): string[] {
  return [
    "--prompt",
    options.task,
    "--cd",
    options.cwd,
    "--access",
    "workspace",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--timeout",
    String(options.timeoutSeconds),
    "--max-model-requests",
    String(options.maxModelRequests),
    "--result-file",
    options.resultFile,
  ];
}

/** How many attempts a run's exit code earns: 75 retries twice, 1 and 143 retry once, everything else never. */
export function attemptsFor(exitCode: number | undefined): number {
  if (exitCode === EXIT_PROVIDER_UNREACHABLE) {
    return 3;
  }
  if (exitCode === EXIT_FAILED || exitCode === EXIT_TIMED_OUT) {
    return 2;
  }
  return 1;
}

/**
 * Runs Tirion once under the supervisor and retries by exit code. A supervisor refusal or a missing result
 * is a failure with no retry. The caller decides what a failed Fixer means for the issue.
 */
export async function runTirion(options: TirionRunOptions): Promise<TirionOutcome> {
  const sleep = options.sleep ?? defaultSleep;
  const backoff = options.backoffMs ?? 2000;
  const profile: SubagentProfile = {
    id: "tirion-fixer",
    name: "Tirion fixer",
    runtime: "code-agent",
    command: "tirion",
    args: tirionArgs(options),
    cwd: options.cwd,
    timeoutMs: (options.timeoutSeconds + 30) * 1000,
  };
  const sandbox = new LocalSandbox({ mode: "local", root: options.cwd, inheritEnv: false });
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const started = await options.runner.start({ task: options.task, profile, sandbox });
    const finished = await options.runner.wait(started.id);
    const result = finished.result;
    if (result === undefined) {
      return { ok: false, reason: finished.error ?? "no result from the supervisor", exitCode: undefined, attempts };
    }
    if (result.status === "succeeded") {
      return { ok: true, result, attempts };
    }
    const allowed = attemptsFor(result.exitCode);
    if (attempts >= allowed) {
      return {
        ok: false,
        reason: `Tirion ${result.status} with exit ${String(result.exitCode)} after ${String(attempts)} attempt(s)`,
        exitCode: result.exitCode,
        attempts,
      };
    }
    await sleep(backoff * attempts);
  }
}
