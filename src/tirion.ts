import { readFile } from "node:fs/promises";
import { LocalSandbox, type SubagentProfile, type SubagentRunResult, type SubagentSessionRecord } from "@future-agi/omega-core";
import { defaultSleep, type SleepFn } from "./retry.js";

/** Exit codes from the Tirion headless help: 75 provider unreachable (retry), 1 failed, 143 timed out. */
export const EXIT_PROVIDER_UNREACHABLE = 75;
export const EXIT_FAILED = 1;
export const EXIT_TIMED_OUT = 143;

/** The exit classification Tirion writes when a run was refused a permission it could not ask for. */
export const PERMISSION_FAIL = "permission_fail";
const FAIL_ON_ASK = "fail_on_ask";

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
  | {
      readonly ok: false;
      readonly reason: string;
      readonly exitCode: number | undefined;
      readonly attempts: number;
      /** Tirion's exit classification from its result file, when it wrote one. */
      readonly classification?: string;
      /** True when the run stopped on a refused permission (permission_fail with fail_on_ask): any edit it left stands. */
      readonly partial?: true;
    };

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

/** What Tirion's result file says about a failed run. A missing or unreadable file says neither. */
export async function readFailure(resultFile: string): Promise<{ readonly classification: string | undefined; readonly partial: boolean }> {
  let record: unknown;
  try {
    record = JSON.parse(await readFile(resultFile, "utf8"));
  } catch {
    return { classification: undefined, partial: false };
  }
  if (typeof record !== "object" || record === null) {
    return { classification: undefined, partial: false };
  }
  const classification = "exit_classification" in record && typeof record.exit_classification === "string" ? record.exit_classification : undefined;
  const incomplete = "incomplete" in record ? record.incomplete : undefined;
  const stopped = typeof incomplete === "object" && incomplete !== null && "reason" in incomplete && incomplete.reason === FAIL_ON_ASK;
  return { classification, partial: classification === PERMISSION_FAIL && stopped };
}

/** A run that stopped on a refused permission keeps its edit when the working tree changed: the diff gate and the checks decide. */
export function keepsPartialEdit(outcome: TirionOutcome, hasChange: boolean): boolean {
  return !outcome.ok && outcome.partial === true && hasChange;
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
      const failure = await readFailure(options.resultFile);
      const tag = failure.classification === PERMISSION_FAIL ? ` (${PERMISSION_FAIL})` : "";
      return {
        ok: false,
        reason: `Tirion ${result.status} with exit ${String(result.exitCode)} after ${String(attempts)} attempt(s)${tag}`,
        exitCode: result.exitCode,
        attempts,
        ...(failure.classification === undefined ? {} : { classification: failure.classification }),
        ...(failure.partial ? { partial: true as const } : {}),
      };
    }
    await sleep(backoff * attempts);
  }
}
