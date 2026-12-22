import { backoffMs, defaultSleep, type SleepFn } from "../retry.js";
import type { CommandResult, RunFn } from "./exec.js";

/** The ledger reason for an issue whose step failed on the network. The next pass may retry it. */
export const NETWORK_REASON = "network";

/** Failures that tend to clear on their own: a TLS handshake timeout, a reset or timed-out connection, a 502, 503 or 504. */
const TRANSIENT = /TLS handshake timeout|ECONNRESET|ETIMEDOUT|\b50[234]\b/i;

export function isTransientNetworkError(text: string): boolean {
  return TRANSIENT.test(text);
}

export interface NetworkRetryOptions {
  /** Retries after the first attempt, so 3 means up to 4 attempts in all. */
  readonly retries?: number;
  /** Backoff base in milliseconds; the wait doubles each attempt, with jitter. */
  readonly baseMs?: number;
  readonly sleep?: SleepFn;
  readonly random?: () => number;
}

/**
 * Wraps a command runner so a transient network failure is retried with backoff.
 * A failure that is not transient, or one that outlasts the retries, is returned or thrown as it came.
 * Only git and gh are wrapped in the live wiring; checks never are.
 */
export function withNetworkRetry(run: RunFn, options: NetworkRetryOptions = {}): RunFn {
  const retries = options.retries ?? 3;
  const baseMs = options.baseMs ?? 2000;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  return async (program, args, cwd) => {
    for (let attempt = 1; ; attempt += 1) {
      let result: CommandResult;
      try {
        result = await run(program, args, cwd);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!isTransientNetworkError(message) || attempt > retries) {
          throw error;
        }
        await sleep(backoffMs(attempt, baseMs, random));
        continue;
      }
      if (result.code === 0 || !isTransientNetworkError(result.stderr) || attempt > retries) {
        return result;
      }
      await sleep(backoffMs(attempt, baseMs, random));
    }
  };
}
